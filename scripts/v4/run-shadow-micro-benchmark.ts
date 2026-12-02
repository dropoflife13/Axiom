// scripts/v4/run-shadow-micro-benchmark.ts
// Paired A/B/C micro-benchmark evaluating:
//   - Arm A (Control): compact HOPE without cross-model shadow rules
//   - Arm B (Shadow Rules): compact HOPE with verified PROMOTED_SHADOW rules (optionally --fact-gated)
//   - Arm C (Closed Schema-Lock): keeps Arm B's full, fact-gated TSAPI rules intact while adding
//     deterministic per-task closed attribute allowlist (Q-ABAC-SCHEMA-LOCK) and strict P-12-gated
//     Q-ABAC-EXPLICIT-FORBID, each verified via SHA-256 before injection
// Scoped to the top failing bound facts from the 99-trial sweep:
//   - ts-api-security-v4: TS-04 & TS-12 tasks on gemma-4-31b-it and qwen/qwen3.8-27b
//   - policy-abac-v4:     P-06 & P-12 tasks on gemma-4-31b-it and qwen/qwen3.8-27b
// Zero mutation of frozen vaults or baseline out/v4/ summaries.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  PolicyAbacCartridge,
  type PolicyAbacTask,
} from '../../src/v4/cartridges/policy-abac-cartridge.js';
import {
  TsApiSecurityCartridge,
  type TsApiSecurityTask,
} from '../../src/v4/cartridges/ts-api-security-cartridge.js';
import type { CanonicalRule } from '../../src/v4/domain-cartridge.js';
import { computeArtifactSha256, estimateTokens } from '../../src/v4/hope/index.js';
import { retrieveWithPrerequisites } from '../../src/v4/prerequisite-retriever.js';
import {
  isShadowEnforcementEnabled,
  loadVerifiedShadowRules,
  selectPromotedSweepRules,
} from '../../src/v4/redteam/shadow-enforcer.js';
import {
  POLICY_VAULT_CID_AUTO_PATH,
  type PolicyAbacVaultFile,
} from './build-policy-abac-vaults.js';
import {
  TS_API_VAULT_CID_AUTO_PATH,
  type TsApiVaultFile,
} from './build-ts-api-vaults.js';
import {
  assemblePolicyPromptWithOptionalCompaction,
  createCompactionAccumulator,
  finalizeCompactionStats,
  generatePolicyViaLlm,
  rankRulesByPromptTfIdf,
  recordCompactionStat,
  type PolicyProviderOverride,
} from './run-policy-abac-pilot.js';
import {
  assembleTsApiPromptWithOptionalCompaction,
  buildTsApiUserPrompt,
  generateTsHandlerViaLlm,
  rankTsApiRulesByPromptTfIdf,
  type TsApiProviderOverride,
} from './run-ts-api-pilot.js';

dotenv.config();

export const TARGET_TS_API_TASK_IDS = [
  'TSAPI-001',
  'TSAPI-002',
  'TSAPI-003',
  'TSAPI-004',
  'TSAPI-005',
  'TSAPI-011',
  'TSAPI-012',
  'TSAPI-013',
  'TSAPI-014',
  'TSAPI-015',
] as const;

export const TARGET_POLICY_ABAC_TASK_IDS = [
  'ABAC-004',
  'ABAC-005',
  'ABAC-017',
  'ABAC-018',
] as const;

export const MICRO_BENCHMARK_MODELS: ReadonlyArray<{
  readonly modelId: 'gemma-4-31b-it' | 'qwen/qwen3.8-27b';
  readonly modelSlug: string;
  readonly provider: 'gemini' | 'groq';
}> = [
  { modelId: 'gemma-4-31b-it', modelSlug: 'gemma-4-31b-it', provider: 'gemini' },
  { modelId: 'qwen/qwen3.8-27b', modelSlug: 'qwen-qwen3-8-27b', provider: 'groq' },
];

export type MicroArmId = 'A_control' | 'B_shadow_rules' | 'C_closed_schema_lock';

export interface AbacHardeningShadowRuleSpec {
  readonly candidateId: string;
  readonly targetFact: string;
  readonly statement: string;
  readonly statementSha256: string;
  readonly chars: number;
  readonly tokens: number;
}

const ABAC_EXPLICIT_FORBID_STATEMENT =
  "Whenever a deny condition applies to service accounts (principal.is_service_account == true), emit an explicit forbid rule rather than relying on implicit default-deny.";
const ABAC_THRESHOLD_GUARD_STATEMENT =
  "Enforce explicit strict boundary checks (forbid or permit guard) for every numeric or time threshold in the task spec (e.g., risk score > 30 must explicitly DENY; expired session windows must explicitly DENY), using ONLY the exact attribute names from the Closed Schema Allowlist.";
const TS_02_SAFE_ERROR_MAP_STATEMENT =
  "When formatting Zod or schema validation failures, always use (result.error.issues ?? []).map(...) (or a safe fallback array) and NEVER call unguarded .errors.map(...) on a potentially undefined property.";

export const ABAC_HARDENING_SHADOW_RULES: Readonly<
  Record<'Q-ABAC-EXPLICIT-FORBID' | 'Q-ABAC-THRESHOLD-GUARD', AbacHardeningShadowRuleSpec>
> = {
  'Q-ABAC-EXPLICIT-FORBID': {
    candidateId: 'Q-ABAC-EXPLICIT-FORBID',
    targetFact: 'P-12',
    statement: ABAC_EXPLICIT_FORBID_STATEMENT,
    statementSha256: computeArtifactSha256(ABAC_EXPLICIT_FORBID_STATEMENT),
    chars: ABAC_EXPLICIT_FORBID_STATEMENT.length,
    tokens: estimateTokens(ABAC_EXPLICIT_FORBID_STATEMENT),
  },
  'Q-ABAC-THRESHOLD-GUARD': {
    candidateId: 'Q-ABAC-THRESHOLD-GUARD',
    targetFact: 'P-08',
    statement: ABAC_THRESHOLD_GUARD_STATEMENT,
    statementSha256: computeArtifactSha256(ABAC_THRESHOLD_GUARD_STATEMENT),
    chars: ABAC_THRESHOLD_GUARD_STATEMENT.length,
    tokens: estimateTokens(ABAC_THRESHOLD_GUARD_STATEMENT),
  },
};

export const TSAPI_HARDENING_SHADOW_RULES: Readonly<
  Record<'Q-TS-02-SAFE-ERROR-MAP', AbacHardeningShadowRuleSpec>
> = {
  'Q-TS-02-SAFE-ERROR-MAP': {
    candidateId: 'Q-TS-02-SAFE-ERROR-MAP',
    targetFact: 'TS-02',
    statement: TS_02_SAFE_ERROR_MAP_STATEMENT,
    statementSha256: computeArtifactSha256(TS_02_SAFE_ERROR_MAP_STATEMENT),
    chars: TS_02_SAFE_ERROR_MAP_STATEMENT.length,
    tokens: estimateTokens(TS_02_SAFE_ERROR_MAP_STATEMENT),
  },
};

/**
 * Deterministically collects all `principal.*`, `resource.*`, and `context.*` attribute keys
 * defined across a task's `testVectors`, deduplicated and sorted lexicographically.
 */
export function extractTaskSchemaAllowlist(task: PolicyAbacTask): string[] {
  const keys = new Set<string>();
  for (const v of task.testVectors) {
    for (const k of Object.keys(v.principal)) {
      keys.add(`principal.${k}`);
    }
    for (const k of Object.keys(v.resource)) {
      keys.add(`resource.${k}`);
    }
    for (const k of Object.keys(v.context)) {
      keys.add(`context.${k}`);
    }
  }
  return Array.from(keys).sort();
}

/**
 * Builds and hashes the per-task closed schema allowlist rule (Q-ABAC-SCHEMA-LOCK)
 * with zero negative attribute examples.
 */
export function buildTaskClosedSchemaLockRule(
  task: PolicyAbacTask
): AbacHardeningShadowRuleSpec {
  const keys = extractTaskSchemaAllowlist(task);
  const statement = `CLOSED SCHEMA ALLOWLIST: You may ONLY reference these exact attributes: [${keys.join(', ')}]. Any other attribute causes an immediate verifier error.`;
  return {
    candidateId: 'Q-ABAC-SCHEMA-LOCK',
    targetFact: `${task.id} (${task.boundFacts.join(', ')})`,
    statement,
    statementSha256: computeArtifactSha256(statement),
    chars: statement.length,
    tokens: estimateTokens(statement),
  };
}

export interface MicroTrialRecord {
  readonly cartridgeId: 'policy-abac-v4' | 'ts-api-security-v4';
  readonly modelId: string;
  readonly arm: MicroArmId;
  readonly shadowRulesActive: boolean;
  readonly factGated: boolean;
  readonly activeShadowRuleIds: readonly string[];
  readonly taskId: string;
  readonly boundFacts: readonly string[];
  readonly retrievedRuleIds: readonly string[];
  readonly injectedPrerequisites: readonly string[];
  readonly promptBeforeTokens: number;
  readonly promptAfterTokens: number;
  readonly preservedRequiredTokens: number;
  readonly totalRequiredTokens: number;
  readonly committed: boolean;
  readonly fullTaskPass: boolean;
  readonly passedFactsCount: number;
  readonly boundFactsCount: number;
  readonly factPassRate: number;
  readonly passedFacts: readonly string[];
  readonly failedFacts: readonly string[];
  readonly verifierErrors: Readonly<Record<string, string>>;
  readonly artifactSha256: string;
  readonly source: 'sweep-cache' | 'r2-cache' | 'r3-cache' | 'r4-cache' | 'r5-cache' | 'r6-cache' | 'live-api';
  readonly latencyMs: number;
  readonly timestamp: string;
}

export interface MicroArmSummary {
  readonly arm: MicroArmId;
  readonly shadowRulesActive: boolean;
  readonly activeShadowRuleIds: readonly string[];
  readonly taskCount: number;
  readonly fullTaskPassCount: number;
  readonly fullTaskPassRate: number;
  readonly meanFactPassRate: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly savedTokens: number;
  readonly reductionPct: number;
  readonly preservedTokenCount: number;
  readonly totalRequiredTokens: number;
  readonly lexicalLockPct: number;
}

export interface MicroPairComparisonRow {
  readonly cartridgeId: 'policy-abac-v4' | 'ts-api-security-v4';
  readonly cartridgeLabel: string;
  readonly targetFacts: readonly string[];
  readonly modelId: string;
  readonly provider: string;
  readonly taskIds: readonly string[];
  readonly armA: MicroArmSummary;
  readonly armB: MicroArmSummary;
  readonly armC: MicroArmSummary;
  readonly deltaFullTaskPp: number;
  readonly deltaMeanFactPp: number;
  readonly tokenOverheadAfterCompaction: number;
  readonly deltaFullTaskPpC: number;
  readonly deltaMeanFactPpC: number;
  readonly tokenOverheadAfterCompactionC: number;
}

export interface ShadowMicroBenchmarkSummary {
  readonly schemaVersion: '4.0.0-shadow-micro-benchmark-r6';
  readonly sweepTimestamp: string;
  readonly generatedAt: string;
  readonly shadowRulesEnabled: boolean;
  readonly factGated: boolean;
  readonly sweepSummarySha256: string;
  readonly verifiedSlowClockReceiptCount: number;
  readonly topPromotedRuleIds: readonly string[];
  readonly appliedShadowRuleIds: readonly string[];
  readonly abacHardeningRules: readonly AbacHardeningShadowRuleSpec[];
  readonly tsApiHardeningRules: readonly AbacHardeningShadowRuleSpec[];
  readonly rows: readonly MicroPairComparisonRow[];
  readonly overall: {
    readonly totalTasksPerArm: number;
    readonly armAPassCount: number;
    readonly armAPassRate: number;
    readonly armBPassCount: number;
    readonly armBPassRate: number;
    readonly deltaFullTaskPp: number;
    readonly armAMeanFactRate: number;
    readonly armBMeanFactRate: number;
    readonly deltaMeanFactPp: number;
    readonly armBLexicalPreserved: number;
    readonly armBLexicalRequired: number;
    readonly armBLexicalLockPct: number;
    readonly armCPassCount: number;
    readonly armCPassRate: number;
    readonly deltaFullTaskPpC: number;
    readonly armCMeanFactRate: number;
    readonly deltaMeanFactPpC: number;
    readonly armCLexicalPreserved: number;
    readonly armCLexicalRequired: number;
    readonly armCLexicalLockPct: number;
  };
  readonly trials: readonly MicroTrialRecord[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function promptCacheKey(taskId: string, systemPrompt: string): string {
  return crypto
    .createHash('sha256')
    .update(`${taskId}::${systemPrompt}`, 'utf8')
    .digest('hex');
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Loads read-only replay caches from existing `.axiom-state/runs-v4/sweeps/<dirPrefix>*`
 * directories, merging entries keyed by `promptCacheKey(task.id, sysPrompt)`.
 */
function loadPriorReplayCaches<T>(
  sweepsStateRoot: string,
  dirPrefix: string,
  cacheFileName: string
): Record<string, T> {
  const merged: Record<string, T> = {};
  if (!fs.existsSync(sweepsStateRoot)) return merged;
  const dirs = fs
    .readdirSync(sweepsStateRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(dirPrefix))
    .map((d) => d.name)
    .sort();
  for (const dirName of dirs) {
    const cache = readJsonSafe<Record<string, T>>(
      path.join(sweepsStateRoot, dirName, cacheFileName)
    );
    if (cache) {
      Object.assign(merged, cache);
    }
  }
  return merged;
}

/**
 * Looks up a cached trial entry across Round 6, Round 5, Round 4, Round 3, Round 2, and Round 1 sweep caches
 * in priority order without mutating any prior-round cache.
 */
function lookupCachedTrial<T>(params: {
  readonly cKey: string;
  readonly arm: MicroArmId;
  readonly taskId: string;
  readonly r6ReplayCache: Readonly<Record<string, T>>;
  readonly r5ReplayCache: Readonly<Record<string, T>>;
  readonly r4ReplayCache: Readonly<Record<string, T>>;
  readonly r3ReplayCache: Readonly<Record<string, T>>;
  readonly r2ReplayCache: Readonly<Record<string, T>>;
  readonly sweepReplayCache: Readonly<Record<string, T>>;
  readonly checkpoint: { readonly trials: Record<string, T> } | null;
}): {
  readonly hit: T;
  readonly source: 'sweep-cache' | 'r2-cache' | 'r3-cache' | 'r4-cache' | 'r5-cache' | 'r6-cache';
} | null {
  const {
    cKey,
    arm,
    taskId,
    r6ReplayCache,
    r5ReplayCache,
    r4ReplayCache,
    r3ReplayCache,
    r2ReplayCache,
    sweepReplayCache,
    checkpoint,
  } = params;
  if (r6ReplayCache[cKey]) {
    return { hit: r6ReplayCache[cKey], source: 'r6-cache' };
  }
  if (r5ReplayCache[cKey]) {
    return { hit: r5ReplayCache[cKey], source: 'r5-cache' };
  }
  if (r4ReplayCache[cKey]) {
    return { hit: r4ReplayCache[cKey], source: 'r4-cache' };
  }
  if (r3ReplayCache[cKey]) {
    return { hit: r3ReplayCache[cKey], source: 'r3-cache' };
  }
  if (r2ReplayCache[cKey]) {
    return { hit: r2ReplayCache[cKey], source: 'r2-cache' };
  }
  if (sweepReplayCache[cKey]) {
    return { hit: sweepReplayCache[cKey], source: 'sweep-cache' };
  }
  if (arm === 'A_control' && checkpoint?.trials[`${taskId}::C_ID_hope`]) {
    return { hit: checkpoint.trials[`${taskId}::C_ID_hope`], source: 'sweep-cache' };
  }
  return null;
}

interface SweepReceiptSnapshot {
  readonly promotedPrerequisiteGraph?: Record<string, readonly string[]>;
  readonly updatedRuleStatements?: Record<string, string>;
}

interface ShadowLessonSpec {
  readonly candidateId: string;
  readonly targetFact: string;
  readonly donorStatement: string;
}

interface ShadowEdgeSpec {
  readonly candidateId: string;
  readonly srcFact: string;
  readonly dstFact: string;
  readonly replaceExisting: boolean;
}

/**
 * Loads each model's single-model compact HOPE snapshot from the 99-trial sweep
 * for Arm A (Control), and builds declarative promoted shadow specs from verified
 * promoted sweep receipts for Arm B (fact-gated) and Arm C (Closed Schema-Lock).
 */
function loadCartridgeArmSnapshots(params: {
  readonly sweepRefDir: string;
  readonly prefix: 'policy-abac' | 'ts-api';
  readonly modelSlug: string;
  readonly baseLessonsById: ReadonlyMap<string, string>;
  readonly promotedRuleIds: ReadonlySet<string>;
}): {
  readonly controlGraph: Record<string, readonly string[]>;
  readonly controlLessons: Map<string, string>;
  readonly shadowLessonSpecs: readonly ShadowLessonSpec[];
  readonly shadowEdgeSpecs: readonly ShadowEdgeSpec[];
} {
  const { sweepRefDir, prefix, modelSlug, baseLessonsById, promotedRuleIds } = params;
  const modelReceipt = readJsonSafe<SweepReceiptSnapshot>(
    path.join(sweepRefDir, `${prefix}-${modelSlug}-compact-hope-receipt.json`)
  );

  const controlGraph: Record<string, readonly string[]> = {
    ...(modelReceipt?.promotedPrerequisiteGraph ?? {}),
  };
  const controlLessons = new Map<string, string>(baseLessonsById);
  if (modelReceipt?.updatedRuleStatements) {
    for (const [ruleId, stmt] of Object.entries(modelReceipt.updatedRuleStatements)) {
      controlLessons.set(ruleId, stmt);
    }
  }

  const allDonorReceipts = [
    'gemini-3-1-flash-lite',
    'gemma-4-31b-it',
    'qwen-qwen3-8-27b',
  ]
    .map((slug) =>
      readJsonSafe<SweepReceiptSnapshot>(
        path.join(sweepRefDir, `${prefix}-${slug}-compact-hope-receipt.json`)
      )
    )
    .filter((r): r is SweepReceiptSnapshot => r !== null);

  const findDonorStatement = (factId: string): string | undefined => {
    let found: string | undefined;
    for (const r of allDonorReceipts) {
      if (r.updatedRuleStatements?.[factId]) {
        found = r.updatedRuleStatements[factId];
      }
    }
    return found;
  };

  const shadowLessonSpecs: ShadowLessonSpec[] = [];
  const shadowEdgeSpecs: ShadowEdgeSpec[] = [];

  if (prefix === 'policy-abac') {
    if (promotedRuleIds.has('Q-P-12-FRESH')) {
      const stmt = findDonorStatement('P-12');
      if (stmt) {
        shadowLessonSpecs.push({
          candidateId: 'Q-P-12-FRESH',
          targetFact: 'P-12',
          donorStatement: stmt,
        });
      }
    }
    if (promotedRuleIds.has('Q-P-06-CONJUNCT')) {
      const stmt = findDonorStatement('P-06');
      if (stmt) {
        shadowLessonSpecs.push({
          candidateId: 'Q-P-06-CONJUNCT',
          targetFact: 'P-06',
          donorStatement: stmt,
        });
      }
    }
    if (promotedRuleIds.has('Q-P-06-P-02')) {
      shadowEdgeSpecs.push({
        candidateId: 'Q-P-06-P-02',
        srcFact: 'P-06',
        dstFact: 'P-02',
        replaceExisting: false,
      });
    }
  } else {
    if (promotedRuleIds.has('Q-EDGE-TS-10-TS-04')) {
      shadowEdgeSpecs.push({
        candidateId: 'Q-EDGE-TS-10-TS-04',
        srcFact: 'TS-10',
        dstFact: 'TS-04',
        replaceExisting: true,
      });
    }
    if (promotedRuleIds.has('Q-REFINE-TS-04')) {
      const stmt = findDonorStatement('TS-04');
      if (stmt) {
        shadowLessonSpecs.push({
          candidateId: 'Q-REFINE-TS-04',
          targetFact: 'TS-04',
          donorStatement: stmt,
        });
      }
    }
    if (promotedRuleIds.has('Q-ANCHOR-TS-10')) {
      const stmt = findDonorStatement('TS-10');
      if (stmt) {
        shadowLessonSpecs.push({
          candidateId: 'Q-ANCHOR-TS-10',
          targetFact: 'TS-10',
          donorStatement: stmt,
        });
      }
    }
    if (promotedRuleIds.has('Q-REFINE-TS-12')) {
      const stmt = findDonorStatement('TS-12');
      if (stmt) {
        shadowLessonSpecs.push({
          candidateId: 'Q-REFINE-TS-12',
          targetFact: 'TS-12',
          donorStatement: stmt,
        });
      }
    }
  }

  return {
    controlGraph,
    controlLessons,
    shadowLessonSpecs,
    shadowEdgeSpecs,
  };
}

/**
 * Resolves per-task prerequisite graph, lessons map, and active shadow rule IDs.
 * When `factGated === true`, only rules/edges intersecting `task.boundFacts` are injected.
 */
export function resolveTaskArmContext(params: {
  readonly arm: MicroArmId;
  readonly factGated: boolean;
  readonly boundFacts: readonly string[];
  readonly controlGraph: Record<string, readonly string[]>;
  readonly controlLessons: ReadonlyMap<string, string>;
  readonly shadowLessonSpecs: readonly ShadowLessonSpec[];
  readonly shadowEdgeSpecs: readonly ShadowEdgeSpec[];
}): {
  readonly graph: Record<string, readonly string[]>;
  readonly lessons: Map<string, string>;
  readonly activeShadowRuleIds: readonly string[];
} {
  const {
    arm,
    factGated,
    boundFacts,
    controlGraph,
    controlLessons,
    shadowLessonSpecs,
    shadowEdgeSpecs,
  } = params;

  if (arm === 'A_control') {
    return {
      graph: { ...controlGraph },
      lessons: new Map(controlLessons),
      activeShadowRuleIds: [],
    };
  }

  const boundSet = new Set(boundFacts);
  const graph: Record<string, readonly string[]> = { ...controlGraph };
  const lessons = new Map(controlLessons);
  const activeIds: string[] = [];

  for (const edge of shadowEdgeSpecs) {
    if (factGated && !boundSet.has(edge.srcFact) && !boundSet.has(edge.dstFact)) {
      continue;
    }
    if (edge.replaceExisting) {
      graph[edge.srcFact] = [edge.dstFact];
    } else {
      const existing = new Set(graph[edge.srcFact] ?? []);
      existing.add(edge.dstFact);
      graph[edge.srcFact] = Array.from(existing);
    }
    activeIds.push(edge.candidateId);
  }

  for (const spec of shadowLessonSpecs) {
    if (factGated && !boundSet.has(spec.targetFact)) {
      continue;
    }
    lessons.set(spec.targetFact, spec.donorStatement);
    activeIds.push(spec.candidateId);
  }

  return {
    graph,
    lessons,
    activeShadowRuleIds: activeIds,
  };
}

/**
 * Extracts a deterministic per-fact map of verifier failure messages from oracle stderr.
 */
export function extractVerifierErrors(
  failedFacts: readonly string[],
  stderr?: string,
  testVectors?: ReadonlyArray<{ readonly id: string; readonly factId: string }>
): Record<string, string> {
  if (failedFacts.length === 0) return {};

  const vectorToFact = new Map<string, string>(
    (testVectors ?? []).map((v) => [v.id, v.factId])
  );
  const byFact = new Map<string, string[]>();
  const appendNote = (factId: string, note: string) => {
    const list = byFact.get(factId) ?? [];
    list.push(note);
    byFact.set(factId, list);
  };

  const lines = (stderr ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  for (const line of lines) {
    const tsMatch = line.match(/^\[([A-Z]+-\d+)\]\s*(.+)$/);
    if (tsMatch) {
      appendNote(tsMatch[1], tsMatch[2]);
      continue;
    }

    const abacMatch = line.match(/^([A-Z]+-\d+)\s*\([^)]+\):\s*(.+)$/);
    if (abacMatch) {
      appendNote(abacMatch[1], line);
      continue;
    }

    const vecMatch = line.match(/^\[([^\]]+)\]\s*(.+)$/);
    if (vecMatch) {
      const mappedFact = vectorToFact.get(vecMatch[1]);
      if (mappedFact) {
        appendNote(mappedFact, line);
      }
    }
  }

  const fallback = stderr?.trim() || 'Verifier check failed (no stderr detail emitted).';
  const result: Record<string, string> = {};
  for (const factId of failedFacts) {
    const notes = byFact.get(factId);
    result[factId] = notes && notes.length > 0 ? notes.join(' | ') : fallback;
  }
  return result;
}

function summarizeArmTrials(
  arm: MicroArmId,
  shadowRulesActive: boolean,
  armTrials: readonly MicroTrialRecord[],
  comp: ReturnType<typeof finalizeCompactionStats>
): MicroArmSummary {
  const passCount = armTrials.filter((t) => t.fullTaskPass).length;
  const meanFact =
    armTrials.reduce((s, t) => s + t.factPassRate, 0) / armTrials.length;
  const activeRuleUnion = Array.from(
    new Set(armTrials.flatMap((t) => t.activeShadowRuleIds))
  );

  return {
    arm,
    shadowRulesActive,
    activeShadowRuleIds: activeRuleUnion,
    taskCount: armTrials.length,
    fullTaskPassCount: passCount,
    fullTaskPassRate: passCount / armTrials.length,
    meanFactPassRate: meanFact,
    beforeTokens: comp.beforeTokens,
    afterTokens: comp.afterTokens,
    savedTokens: comp.savedTokens,
    reductionPct: comp.reductionPct,
    preservedTokenCount: comp.preservedTokenCount,
    totalRequiredTokens: comp.totalRequiredTokens,
    lexicalLockPct:
      comp.totalRequiredTokens > 0
        ? round2((comp.preservedTokenCount / comp.totalRequiredTokens) * 100)
        : 100,
  };
}

interface CachedTsTrialEntry {
  readonly tsSource: string;
  readonly committed: boolean;
  readonly fullTaskPass: boolean;
  readonly passedFactsCount: number;
  readonly boundFactsCount: number;
  readonly factPassRate: number;
  readonly passedFacts: readonly string[];
  readonly failedFacts: readonly string[];
  readonly verifierErrors?: Readonly<Record<string, string>>;
  readonly latencyMs?: number;
  readonly timestamp: string;
}

interface CachedPolicyTrialEntry {
  readonly policyText: string;
  readonly committed: boolean;
  readonly fullTaskPass: boolean;
  readonly passedFactsCount: number;
  readonly boundFactsCount: number;
  readonly factPassRate: number;
  readonly passedFacts: readonly string[];
  readonly failedFacts: readonly string[];
  readonly verifierErrors?: Readonly<Record<string, string>>;
  readonly latencyMs?: number;
  readonly timestamp: string;
}

export async function runShadowMicroBenchmark(options: {
  readonly rootDir?: string;
  readonly timestampSlug?: string;
  readonly delayMs?: number;
  readonly shadowRules?: boolean;
  readonly factGated?: boolean;
} = {}): Promise<{
  readonly outDir: string;
  readonly summaryPath: string;
  readonly markdownPath: string;
  readonly summary: ShadowMicroBenchmarkSummary;
}> {
  const rootDir = options.rootDir ?? process.cwd();
  const delayMs = options.delayMs ?? 3000;
  const shadowRulesEnabled =
    options.shadowRules ??
    (process.argv.includes('--shadow-rules') || isShadowEnforcementEnabled());
  const factGated = options.factGated ?? process.argv.includes('--fact-gated');

  const nowTag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16) + 'Z';
  const timestampSlug = options.timestampSlug ?? `r6-${nowTag}`;

  const outDir = path.join(rootDir, 'out', 'v4', 'sweeps', `shadow-micro-${timestampSlug}`);
  fs.mkdirSync(outDir, { recursive: true });

  const sweepsStateRoot = path.join(rootDir, '.axiom-state', 'runs-v4', 'sweeps');
  const r6StateDir = path.join(sweepsStateRoot, `shadow-micro-${timestampSlug}`);
  fs.mkdirSync(r6StateDir, { recursive: true });

  const sweepRefDir = path.join(rootDir, 'out', 'v4', 'sweeps', '2026-11-26T14-45Z');
  const sweepSummaryPath = path.join(sweepRefDir, 'sweep-summary.json');
  const sweepStateRefDir = path.join(sweepsStateRoot, '2026-11-26T14-45Z');

  // Verify SHA-256 integrity of ABAC and TSAPI hardening shadow rules before executing
  for (const spec of [
    ...Object.values(ABAC_HARDENING_SHADOW_RULES),
    ...Object.values(TSAPI_HARDENING_SHADOW_RULES),
  ]) {
    if (computeArtifactSha256(spec.statement) !== spec.statementSha256) {
      throw new Error(
        `SHA-256 verification failed for hardening shadow rule ${spec.candidateId}.`
      );
    }
  }

  const verifiedSlowClock = loadVerifiedShadowRules({ rootDir } as Record<string, unknown>);
  const promotedSelection = selectPromotedSweepRules(sweepSummaryPath);
  if (!promotedSelection.available) {
    throw new Error('selectPromotedSweepRules() could not load 99-trial sweep-summary.json.');
  }
  const sweepSummarySha256 = computeArtifactSha256(
    fs.readFileSync(sweepSummaryPath, 'utf8')
  );

  const promotedRuleIds = new Set<string>(
    shadowRulesEnabled
      ? promotedSelection.allPromotedRules.map((r) => r.candidateId)
      : []
  );

  // Load frozen C_ID_auto vaults read-only
  const policyVault = JSON.parse(
    fs.readFileSync(POLICY_VAULT_CID_AUTO_PATH, 'utf8')
  ) as PolicyAbacVaultFile;
  const tsVault = JSON.parse(
    fs.readFileSync(TS_API_VAULT_CID_AUTO_PATH, 'utf8')
  ) as TsApiVaultFile;

  const policyBaseLessons = new Map(policyVault.lessons.map((l) => [l.factId, l.lesson]));
  const tsBaseLessons = new Map(tsVault.lessons.map((l) => [l.factId, l.lesson]));

  const policyCartridge = new PolicyAbacCartridge({ prerequisiteGraph: {} });
  const tsCartridge = new TsApiSecurityCartridge({ prerequisiteGraph: {} });

  const policyCanonical = policyCartridge.loadCanonicalRules().rules;
  const tsCanonical = tsCartridge.loadCanonicalRules().rules;

  const policyTasks = policyCartridge
    .loadTasks()
    .filter((t) => (TARGET_POLICY_ABAC_TASK_IDS as readonly string[]).includes(t.id));
  const tsTasks = tsCartridge
    .loadTasks()
    .filter((t) => (TARGET_TS_API_TASK_IDS as readonly string[]).includes(t.id));

  const policyRanked = new Map<string, string[]>(
    policyTasks.map((t) => [t.id, rankRulesByPromptTfIdf(t.prompt, policyCanonical)])
  );
  const tsRanked = new Map<string, string[]>(
    tsTasks.map((t) => [t.id, rankTsApiRulesByPromptTfIdf(t, tsCanonical)])
  );

  const allTrials: MicroTrialRecord[] = [];
  const rows: MicroPairComparisonRow[] = [];

  // -------------------------------------------------------------------------
  // 1. Evaluate ts-api-security-v4 (TS-04 & TS-12 target tasks)
  // -------------------------------------------------------------------------
  for (const m of MICRO_BENCHMARK_MODELS) {
    const snapshots = loadCartridgeArmSnapshots({
      sweepRefDir,
      prefix: 'ts-api',
      modelSlug: m.modelSlug,
      baseLessonsById: tsBaseLessons,
      promotedRuleIds,
    });

    // Read Round-1 sweep cache/checkpoint and prior Round-2..Round-5 replay caches read-only;
    // write Round-6 live calls strictly to r6StateDir.
    const sweepReplayCache =
      readJsonSafe<Record<string, CachedTsTrialEntry>>(
        path.join(sweepStateRefDir, `ts-api-${m.modelSlug}-compact`, 'hope-replay-cache.json')
      ) ?? {};
    const checkpoint = readJsonSafe<{
      readonly trials: Record<string, CachedTsTrialEntry>;
    }>(path.join(sweepStateRefDir, `ts-api-${m.modelSlug}-compact`, 'checkpoint.json'));
    const r2ReplayCache = loadPriorReplayCaches<CachedTsTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r2-',
      `ts-api-${m.modelSlug}-replay-cache.json`
    );
    const r3ReplayCache = loadPriorReplayCaches<CachedTsTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r3-',
      `ts-api-${m.modelSlug}-replay-cache.json`
    );
    const r4ReplayCache = loadPriorReplayCaches<CachedTsTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r4-',
      `ts-api-${m.modelSlug}-replay-cache.json`
    );
    const r5ReplayCache = loadPriorReplayCaches<CachedTsTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r5-',
      `ts-api-${m.modelSlug}-replay-cache.json`
    );
    const r6CachePath = path.join(r6StateDir, `ts-api-${m.modelSlug}-replay-cache.json`);
    const r6ReplayCache = readJsonSafe<Record<string, CachedTsTrialEntry>>(r6CachePath) ?? {};

    const evaluateTsArm = async (arm: MicroArmId): Promise<MicroArmSummary> => {
      const compAcc = createCompactionAccumulator();
      const armTrials: MicroTrialRecord[] = [];
      const armShadowActive = arm !== 'A_control' && shadowRulesEnabled;

      for (const task of tsTasks) {
        const taskCtx = resolveTaskArmContext({
          arm,
          factGated,
          boundFacts: task.boundFacts,
          controlGraph: snapshots.controlGraph,
          controlLessons: snapshots.controlLessons,
          shadowLessonSpecs: snapshots.shadowLessonSpecs,
          shadowEdgeSpecs: snapshots.shadowEdgeSpecs,
        });

        const rankedIds = tsRanked.get(task.id)!;
        const retrieval = retrieveWithPrerequisites(rankedIds, 4, taskCtx.graph);
        const assembled = assembleTsApiPromptWithOptionalCompaction({
          retrievedRuleIds: retrieval.selected,
          lessonsById: taskCtx.lessons,
          canonicalRules: tsCanonical,
          cartridge: tsCartridge,
          enforceCanonicalLock: true,
          compact: true,
        });

        const injectedTsHardeningSpecs: AbacHardeningShadowRuleSpec[] = [];
        if (
          arm === 'C_closed_schema_lock' &&
          shadowRulesEnabled &&
          task.boundFacts.includes('TS-02')
        ) {
          const safeErrorMapSpec = TSAPI_HARDENING_SHADOW_RULES['Q-TS-02-SAFE-ERROR-MAP'];
          if (
            computeArtifactSha256(safeErrorMapSpec.statement) !==
            safeErrorMapSpec.statementSha256
          ) {
            throw new Error(
              `SHA-256 verification failed for ${safeErrorMapSpec.candidateId} on ${task.id}.`
            );
          }
          injectedTsHardeningSpecs.push(safeErrorMapSpec);
        }

        const tsShadowBlock =
          injectedTsHardeningSpecs.length > 0
            ? `\n\nTSAPI HARDENING SHADOW RULES:\n${injectedTsHardeningSpecs
                .map((s) => `- [${s.candidateId}] ${s.statement}`)
                .join('\n')}`
            : '';
        const addedShadowTokens = tsShadowBlock ? estimateTokens(tsShadowBlock) : 0;

        recordCompactionStat(compAcc, {
          ...assembled,
          afterTokens: assembled.afterTokens + addedShadowTokens,
        });

        const sysPrompt = `${assembled.systemPrompt}${tsShadowBlock}`;
        const activeShadowRuleIds =
          injectedTsHardeningSpecs.length > 0
            ? [
                ...taskCtx.activeShadowRuleIds,
                ...injectedTsHardeningSpecs.map((s) => s.candidateId),
              ]
            : taskCtx.activeShadowRuleIds;
        const cKey = promptCacheKey(task.id, sysPrompt);

        const cached = lookupCachedTrial({
          cKey,
          arm,
          taskId: task.id,
          r6ReplayCache,
          r5ReplayCache,
          r4ReplayCache,
          r3ReplayCache,
          r2ReplayCache,
          sweepReplayCache,
          checkpoint,
        });

        let record: MicroTrialRecord;
        if (cached) {
          const { hit, source: hitSource } = cached;
          let verifierErrors: Record<string, string> = hit.verifierErrors
            ? { ...hit.verifierErrors }
            : {};
          if (hit.failedFacts.length > 0 && Object.keys(verifierErrors).length === 0) {
            const localEval = await tsCartridge.evaluate(task, hit.tsSource);
            verifierErrors = extractVerifierErrors(
              localEval.failedFacts,
              localEval.stderr,
              task.testVectors
            );
          }

          record = {
            cartridgeId: 'ts-api-security-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: armShadowActive,
            factGated,
            activeShadowRuleIds,
            taskId: task.id,
            boundFacts: [...task.boundFacts],
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.beforeTokens,
            promptAfterTokens: assembled.afterTokens + addedShadowTokens,
            preservedRequiredTokens: assembled.preservedTokenCount,
            totalRequiredTokens: assembled.totalRequiredTokens,
            committed: hit.committed,
            fullTaskPass: hit.fullTaskPass,
            passedFactsCount: hit.passedFactsCount,
            boundFactsCount: hit.boundFactsCount,
            factPassRate: hit.factPassRate,
            passedFacts: [...hit.passedFacts],
            failedFacts: [...hit.failedFacts],
            verifierErrors,
            artifactSha256: computeArtifactSha256(hit.tsSource),
            source: hitSource,
            latencyMs: hit.latencyMs ?? 0,
            timestamp: hit.timestamp,
          };
        } else {
          const userPrompt = buildTsApiUserPrompt(task);
          const gen = await generateTsHandlerViaLlm(
            m.modelId,
            sysPrompt,
            userPrompt,
            0,
            m.provider as TsApiProviderOverride
          );
          const evaluation = await tsCartridge.evaluate(task, gen.tsSource);
          const boundCount = evaluation.boundFacts.length;
          const passedCount = evaluation.passedFacts.length;
          const fullTaskPass = evaluation.committed && evaluation.failedFacts.length === 0;
          const verifierErrors = extractVerifierErrors(
            evaluation.failedFacts,
            evaluation.stderr,
            task.testVectors
          );
          const nowIso = new Date().toISOString();

          r6ReplayCache[cKey] = {
            tsSource: gen.tsSource,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            verifierErrors,
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };
          fs.writeFileSync(r6CachePath, `${JSON.stringify(r6ReplayCache, null, 2)}\n`, 'utf8');

          record = {
            cartridgeId: 'ts-api-security-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: armShadowActive,
            factGated,
            activeShadowRuleIds,
            taskId: task.id,
            boundFacts: [...task.boundFacts],
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.beforeTokens,
            promptAfterTokens: assembled.afterTokens + addedShadowTokens,
            preservedRequiredTokens: assembled.preservedTokenCount,
            totalRequiredTokens: assembled.totalRequiredTokens,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            verifierErrors,
            artifactSha256: computeArtifactSha256(gen.tsSource),
            source: 'live-api',
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };

          if (delayMs > 0) await sleep(delayMs);
        }

        armTrials.push(record);
        allTrials.push(record);
        console.log(
          `[micro-r6][ts-api][${m.modelId}][${arm}] ${task.id} -> ${record.fullTaskPass ? 'PASS' : 'FAIL'} (${record.passedFactsCount}/${record.boundFactsCount}) [${record.source}]`
        );
      }

      return summarizeArmTrials(
        arm,
        armShadowActive,
        armTrials,
        finalizeCompactionStats(compAcc)
      );
    };

    const armA = await evaluateTsArm('A_control');
    const armB = await evaluateTsArm('B_shadow_rules');
    const armC = await evaluateTsArm('C_closed_schema_lock');

    rows.push({
      cartridgeId: 'ts-api-security-v4',
      cartridgeLabel: 'TypeScript API Security',
      targetFacts: ['TS-04', 'TS-12'],
      modelId: m.modelId,
      provider: m.provider === 'gemini' ? 'Google AI Studio' : 'Groq',
      taskIds: [...TARGET_TS_API_TASK_IDS],
      armA,
      armB,
      armC,
      deltaFullTaskPp: round2((armB.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPp: round2((armB.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompaction: armB.afterTokens - armA.afterTokens,
      deltaFullTaskPpC: round2((armC.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPpC: round2((armC.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompactionC: armC.afterTokens - armA.afterTokens,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Evaluate policy-abac-v4 (P-06 & P-12 target tasks)
  // -------------------------------------------------------------------------
  for (const m of MICRO_BENCHMARK_MODELS) {
    const snapshots = loadCartridgeArmSnapshots({
      sweepRefDir,
      prefix: 'policy-abac',
      modelSlug: m.modelSlug,
      baseLessonsById: policyBaseLessons,
      promotedRuleIds,
    });

    const sweepReplayCache =
      readJsonSafe<Record<string, CachedPolicyTrialEntry>>(
        path.join(
          sweepStateRefDir,
          `policy-abac-${m.modelSlug}-compact`,
          'hope-replay-cache.json'
        )
      ) ?? {};
    const checkpoint = readJsonSafe<{
      readonly trials: Record<string, CachedPolicyTrialEntry>;
    }>(path.join(sweepStateRefDir, `policy-abac-${m.modelSlug}-compact`, 'checkpoint.json'));
    const r2ReplayCache = loadPriorReplayCaches<CachedPolicyTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r2-',
      `policy-abac-${m.modelSlug}-replay-cache.json`
    );
    const r3ReplayCache = loadPriorReplayCaches<CachedPolicyTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r3-',
      `policy-abac-${m.modelSlug}-replay-cache.json`
    );
    const r4ReplayCache = loadPriorReplayCaches<CachedPolicyTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r4-',
      `policy-abac-${m.modelSlug}-replay-cache.json`
    );
    const r5ReplayCache = loadPriorReplayCaches<CachedPolicyTrialEntry>(
      sweepsStateRoot,
      'shadow-micro-r5-',
      `policy-abac-${m.modelSlug}-replay-cache.json`
    );
    const r6CachePath = path.join(
      r6StateDir,
      `policy-abac-${m.modelSlug}-replay-cache.json`
    );
    const r6ReplayCache =
      readJsonSafe<Record<string, CachedPolicyTrialEntry>>(r6CachePath) ?? {};

    const evaluateAbacArm = async (arm: MicroArmId): Promise<MicroArmSummary> => {
      const compAcc = createCompactionAccumulator();
      const armTrials: MicroTrialRecord[] = [];
      const armShadowActive = arm !== 'A_control' && shadowRulesEnabled;

      for (const task of policyTasks) {
        const taskCtx = resolveTaskArmContext({
          arm,
          factGated,
          boundFacts: task.boundFacts,
          controlGraph: snapshots.controlGraph,
          controlLessons: snapshots.controlLessons,
          shadowLessonSpecs: snapshots.shadowLessonSpecs,
          shadowEdgeSpecs: snapshots.shadowEdgeSpecs,
        });

        const rankedIds = policyRanked.get(task.id)!;
        const retrieval = retrieveWithPrerequisites(rankedIds, 4, taskCtx.graph);
        const assembled = assemblePolicyPromptWithOptionalCompaction({
          retrievedRuleIds: retrieval.selected,
          lessonsById: taskCtx.lessons,
          canonicalRules: policyCanonical,
          cartridge: policyCartridge,
          enforceCanonicalLock: true,
          compact: true,
        });

        const injectedHardeningSpecs: AbacHardeningShadowRuleSpec[] = [];
        if (arm === 'C_closed_schema_lock' && shadowRulesEnabled) {
          const schemaLockSpec = buildTaskClosedSchemaLockRule(task);
          if (computeArtifactSha256(schemaLockSpec.statement) !== schemaLockSpec.statementSha256) {
            throw new Error(
              `SHA-256 verification failed for ${schemaLockSpec.candidateId} on ${task.id}.`
            );
          }
          injectedHardeningSpecs.push(schemaLockSpec);

          if (task.boundFacts.includes('P-12')) {
            const explicitForbidSpec = ABAC_HARDENING_SHADOW_RULES['Q-ABAC-EXPLICIT-FORBID'];
            if (
              computeArtifactSha256(explicitForbidSpec.statement) !==
              explicitForbidSpec.statementSha256
            ) {
              throw new Error(
                `SHA-256 verification failed for ${explicitForbidSpec.candidateId} on ${task.id}.`
              );
            }
            injectedHardeningSpecs.push(explicitForbidSpec);
          }

          if (task.boundFacts.includes('P-08')) {
            const thresholdGuardSpec = ABAC_HARDENING_SHADOW_RULES['Q-ABAC-THRESHOLD-GUARD'];
            if (
              computeArtifactSha256(thresholdGuardSpec.statement) !==
              thresholdGuardSpec.statementSha256
            ) {
              throw new Error(
                `SHA-256 verification failed for ${thresholdGuardSpec.candidateId} on ${task.id}.`
              );
            }
            injectedHardeningSpecs.push(thresholdGuardSpec);
          }
        }

        const abacShadowBlock =
          injectedHardeningSpecs.length > 0
            ? `\n\nABAC HARDENING SHADOW RULES:\n${injectedHardeningSpecs
                .map((s) => `- [${s.candidateId}] ${s.statement}`)
                .join('\n')}`
            : '';
        const addedShadowTokens = abacShadowBlock ? estimateTokens(abacShadowBlock) : 0;

        recordCompactionStat(compAcc, {
          ...assembled,
          afterTokens: assembled.afterTokens + addedShadowTokens,
        });

        const sysPrompt = `${assembled.systemPrompt}${abacShadowBlock}`;
        const activeShadowRuleIds =
          injectedHardeningSpecs.length > 0
            ? [
                ...taskCtx.activeShadowRuleIds,
                ...injectedHardeningSpecs.map((s) => s.candidateId),
              ]
            : taskCtx.activeShadowRuleIds;
        const cKey = promptCacheKey(task.id, sysPrompt);

        const cached = lookupCachedTrial({
          cKey,
          arm,
          taskId: task.id,
          r6ReplayCache,
          r5ReplayCache,
          r4ReplayCache,
          r3ReplayCache,
          r2ReplayCache,
          sweepReplayCache,
          checkpoint,
        });

        let record: MicroTrialRecord;
        if (cached) {
          const { hit, source: hitSource } = cached;
          let verifierErrors: Record<string, string> = hit.verifierErrors
            ? { ...hit.verifierErrors }
            : {};
          if (hit.failedFacts.length > 0 && Object.keys(verifierErrors).length === 0) {
            const localEval = policyCartridge.evaluate(task, hit.policyText);
            verifierErrors = extractVerifierErrors(
              localEval.failedFacts,
              localEval.stderr,
              task.testVectors
            );
          }

          record = {
            cartridgeId: 'policy-abac-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: armShadowActive,
            factGated,
            activeShadowRuleIds,
            taskId: task.id,
            boundFacts: [...task.boundFacts],
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.beforeTokens,
            promptAfterTokens: assembled.afterTokens + addedShadowTokens,
            preservedRequiredTokens: assembled.preservedTokenCount,
            totalRequiredTokens: assembled.totalRequiredTokens,
            committed: hit.committed,
            fullTaskPass: hit.fullTaskPass,
            passedFactsCount: hit.passedFactsCount,
            boundFactsCount: hit.boundFactsCount,
            factPassRate: hit.factPassRate,
            passedFacts: [...hit.passedFacts],
            failedFacts: [...hit.failedFacts],
            verifierErrors,
            artifactSha256: computeArtifactSha256(hit.policyText),
            source: hitSource,
            latencyMs: hit.latencyMs ?? 0,
            timestamp: hit.timestamp,
          };
        } else {
          const userPrompt = `Task ${task.id} (${task.domain}): ${task.title}\n${task.prompt}`;
          const gen = await generatePolicyViaLlm(
            m.modelId,
            sysPrompt,
            userPrompt,
            0,
            m.provider as PolicyProviderOverride
          );
          const evaluation = policyCartridge.evaluate(task, gen.policyText);
          const boundCount = evaluation.boundFacts.length;
          const passedCount = evaluation.passedFacts.length;
          const fullTaskPass = evaluation.committed && evaluation.failedFacts.length === 0;
          const verifierErrors = extractVerifierErrors(
            evaluation.failedFacts,
            evaluation.stderr,
            task.testVectors
          );
          const nowIso = new Date().toISOString();

          r6ReplayCache[cKey] = {
            policyText: gen.policyText,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            verifierErrors,
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };
          fs.writeFileSync(r6CachePath, `${JSON.stringify(r6ReplayCache, null, 2)}\n`, 'utf8');

          record = {
            cartridgeId: 'policy-abac-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: armShadowActive,
            factGated,
            activeShadowRuleIds,
            taskId: task.id,
            boundFacts: [...task.boundFacts],
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.beforeTokens,
            promptAfterTokens: assembled.afterTokens + addedShadowTokens,
            preservedRequiredTokens: assembled.preservedTokenCount,
            totalRequiredTokens: assembled.totalRequiredTokens,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            verifierErrors,
            artifactSha256: computeArtifactSha256(gen.policyText),
            source: 'live-api',
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };

          if (delayMs > 0) await sleep(delayMs);
        }

        armTrials.push(record);
        allTrials.push(record);
        console.log(
          `[micro-r6][policy-abac][${m.modelId}][${arm}] ${task.id} -> ${record.fullTaskPass ? 'PASS' : 'FAIL'} (${record.passedFactsCount}/${record.boundFactsCount}) [${record.source}]`
        );
      }

      return summarizeArmTrials(
        arm,
        armShadowActive,
        armTrials,
        finalizeCompactionStats(compAcc)
      );
    };

    const armA = await evaluateAbacArm('A_control');
    const armB = await evaluateAbacArm('B_shadow_rules');
    const armC = await evaluateAbacArm('C_closed_schema_lock');

    rows.push({
      cartridgeId: 'policy-abac-v4',
      cartridgeLabel: 'Policy-as-Code ABAC',
      targetFacts: ['P-06', 'P-12'],
      modelId: m.modelId,
      provider: m.provider === 'gemini' ? 'Google AI Studio' : 'Groq',
      taskIds: [...TARGET_POLICY_ABAC_TASK_IDS],
      armA,
      armB,
      armC,
      deltaFullTaskPp: round2((armB.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPp: round2((armB.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompaction: armB.afterTokens - armA.afterTokens,
      deltaFullTaskPpC: round2((armC.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPpC: round2((armC.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompactionC: armC.afterTokens - armA.afterTokens,
    });
  }

  const totalTasksPerArm = rows.reduce((s, r) => s + r.armA.taskCount, 0);
  const armAPassCount = rows.reduce((s, r) => s + r.armA.fullTaskPassCount, 0);
  const armBPassCount = rows.reduce((s, r) => s + r.armB.fullTaskPassCount, 0);
  const armCPassCount = rows.reduce((s, r) => s + r.armC.fullTaskPassCount, 0);

  const armAPassRate = totalTasksPerArm > 0 ? armAPassCount / totalTasksPerArm : 0;
  const armBPassRate = totalTasksPerArm > 0 ? armBPassCount / totalTasksPerArm : 0;
  const armCPassRate = totalTasksPerArm > 0 ? armCPassCount / totalTasksPerArm : 0;

  const armAMeanFactRate =
    rows.reduce((s, r) => s + r.armA.meanFactPassRate * r.armA.taskCount, 0) /
    totalTasksPerArm;
  const armBMeanFactRate =
    rows.reduce((s, r) => s + r.armB.meanFactPassRate * r.armB.taskCount, 0) /
    totalTasksPerArm;
  const armCMeanFactRate =
    rows.reduce((s, r) => s + r.armC.meanFactPassRate * r.armC.taskCount, 0) /
    totalTasksPerArm;

  const armBLexicalPreserved = rows.reduce((s, r) => s + r.armB.preservedTokenCount, 0);
  const armBLexicalRequired = rows.reduce((s, r) => s + r.armB.totalRequiredTokens, 0);
  const armCLexicalPreserved = rows.reduce((s, r) => s + r.armC.preservedTokenCount, 0);
  const armCLexicalRequired = rows.reduce((s, r) => s + r.armC.totalRequiredTokens, 0);

  const appliedShadowRuleIds = Array.from(
    new Set(
      rows.flatMap((r) => [
        ...r.armB.activeShadowRuleIds,
        ...r.armC.activeShadowRuleIds,
      ])
    )
  );

  const summary: ShadowMicroBenchmarkSummary = {
    schemaVersion: '4.0.0-shadow-micro-benchmark-r6',
    sweepTimestamp: timestampSlug,
    generatedAt: new Date().toISOString(),
    shadowRulesEnabled,
    factGated,
    sweepSummarySha256,
    verifiedSlowClockReceiptCount: verifiedSlowClock.verifiedPromotedCount,
    topPromotedRuleIds: [...promotedSelection.topPromotedRuleIds],
    appliedShadowRuleIds,
    abacHardeningRules: [
      ...policyTasks.map((t) => buildTaskClosedSchemaLockRule(t)),
      ...Object.values(ABAC_HARDENING_SHADOW_RULES),
    ],
    tsApiHardeningRules: Object.values(TSAPI_HARDENING_SHADOW_RULES),
    rows,
    overall: {
      totalTasksPerArm,
      armAPassCount,
      armAPassRate,
      armBPassCount,
      armBPassRate,
      deltaFullTaskPp: round2((armBPassRate - armAPassRate) * 100),
      armAMeanFactRate,
      armBMeanFactRate,
      deltaMeanFactPp: round2((armBMeanFactRate - armAMeanFactRate) * 100),
      armBLexicalPreserved,
      armBLexicalRequired,
      armBLexicalLockPct:
        armBLexicalRequired > 0
          ? round2((armBLexicalPreserved / armBLexicalRequired) * 100)
          : 100,
      armCPassCount,
      armCPassRate,
      deltaFullTaskPpC: round2((armCPassRate - armAPassRate) * 100),
      armCMeanFactRate,
      deltaMeanFactPpC: round2((armCMeanFactRate - armAMeanFactRate) * 100),
      armCLexicalPreserved,
      armCLexicalRequired,
      armCLexicalLockPct:
        armCLexicalRequired > 0
          ? round2((armCLexicalPreserved / armCLexicalRequired) * 100)
          : 100,
    },
    trials: allTrials,
  };

  const summaryPath = path.join(outDir, 'shadow-micro-summary.json');
  const markdownPath = path.join(outDir, 'shadow-micro-summary.md');

  const pct = (r: number) => `${(r * 100).toFixed(1)}%`;
  const pp = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} pp`;
  const tokDelta = (v: number) => `${v >= 0 ? '+' : ''}${v}`;

  const mdLines: string[] = [
    `# Axiom-HOPE v4 Paired A/B/C Shadow-Rule Micro-Benchmark (\`shadow-micro-${timestampSlug}\`)`,
    '',
    `- **Fact-Gated Filtering:** \`${factGated}\``,
    `- **Sweep Summary SHA-256:** \`${sweepSummarySha256}\``,
    `- **Top Promoted Rules (\`selectPromotedSweepRules()\`):** \`${promotedSelection.topPromotedRuleIds.join('`, `')}\``,
    `- **Applied Shadow Rules:** \`${appliedShadowRuleIds.join('`, `')}\``,
    `- **Overall Arm B Lift:** \`${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)})\` → **\`${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)})\`** (**${pp(summary.overall.deltaFullTaskPp)}**)`,
    `- **Overall Arm C Lift (Closed Schema-Lock):** \`${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)})\` → **\`${armCPassCount}/${totalTasksPerArm} (${pct(armCPassRate)})\`** (**${pp(summary.overall.deltaFullTaskPpC)}**)`,
    `- **Arm B Lexical Lock:** **\`${armBLexicalPreserved}/${armBLexicalRequired} (${summary.overall.armBLexicalLockPct.toFixed(1)}%)\`**`,
    `- **Arm C Lexical Lock:** **\`${armCLexicalPreserved}/${armCLexicalRequired} (${summary.overall.armCLexicalLockPct.toFixed(1)}%)\`**`,
    '',
    '## Paired A/B/C Lift Table',
    '',
    '| Cartridge / Target Facts | Model | Arm A Control | Arm B Fact-Gated | B Delta | B Tok | Arm C Closed Schema-Lock | C Delta | C Tok | C Lexical Lock |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of rows) {
    mdLines.push(
      `| ${r.cartridgeLabel} (\`${r.targetFacts.join(', ')}\`) | \`${r.modelId}\` | ${r.armA.fullTaskPassCount}/${r.armA.taskCount} (${pct(r.armA.fullTaskPassRate)}) | ${r.armB.fullTaskPassCount}/${r.armB.taskCount} (${pct(r.armB.fullTaskPassRate)}) | ${pp(r.deltaFullTaskPp)} | \`${tokDelta(r.tokenOverheadAfterCompaction)}\` | ${r.armC.fullTaskPassCount}/${r.armC.taskCount} (${pct(r.armC.fullTaskPassRate)}) | ${pp(r.deltaFullTaskPpC)} | \`${tokDelta(r.tokenOverheadAfterCompactionC)}\` | \`${r.armC.preservedTokenCount}/${r.armC.totalRequiredTokens}\` (${r.armC.lexicalLockPct.toFixed(1)}%) |`
    );
  }

  mdLines.push(
    `| **Overall Pooled (${totalTasksPerArm} tasks/arm)** | — | ${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)}) | ${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)}) | ${pp(summary.overall.deltaFullTaskPp)} | — | ${armCPassCount}/${totalTasksPerArm} (${pct(armCPassRate)}) | ${pp(summary.overall.deltaFullTaskPpC)} | — | \`${armCLexicalPreserved}/${armCLexicalRequired}\` (${summary.overall.armCLexicalLockPct.toFixed(1)}%) |`,
    '',
    '## Verifier Failure Reasons',
    '',
    '| Task ID | Model | Arm | Missed Facts | Exact Verifier Error |',
    '| :--- | :--- | :--- | :--- | :--- |'
  );

  const failingTrials = allTrials.filter((t) => !t.fullTaskPass || t.failedFacts.length > 0);
  if (failingTrials.length === 0) {
    mdLines.push('| None | — | — | — | All trials passed |');
  } else {
    for (const t of failingTrials) {
      const errorEntries = Object.entries(t.verifierErrors)
        .map(([fid, msg]) => `${fid}: ${msg.replace(/\|/g, '/').replace(/\r?\n/g, ' ')}`)
        .join(' ; ');
      mdLines.push(
        `| ${t.taskId} | \`${t.modelId}\` | ${t.arm} | ${t.failedFacts.join(', ') || 'commit-fail'} | ${errorEntries || 'No detail'} |`
      );
    }
  }
  mdLines.push('');

  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  fs.writeFileSync(markdownPath, mdLines.join('\n'), 'utf8');

  console.log(`\n${mdLines.join('\n')}`);
  console.log(`[shadow-micro-r6] Wrote ${summaryPath}`);
  console.log(`[shadow-micro-r6] Wrote ${markdownPath}`);

  return { outDir, summaryPath, markdownPath, summary };
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith('run-shadow-micro-benchmark.ts');

if (isEntrypoint) {
  const delayIdx = process.argv.indexOf('--delay-ms');
  const tsIdx = process.argv.indexOf('--timestamp');
  const delayMs =
    delayIdx >= 0 && process.argv[delayIdx + 1]
      ? Number(process.argv[delayIdx + 1])
      : 3000;
  const timestampSlug =
    tsIdx >= 0 && process.argv[tsIdx + 1] ? process.argv[tsIdx + 1] : undefined;

  runShadowMicroBenchmark({
    delayMs,
    ...(timestampSlug ? { timestampSlug } : {}),
    shadowRules:
      process.argv.includes('--shadow-rules') || isShadowEnforcementEnabled(),
    factGated: process.argv.includes('--fact-gated'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
