// scripts/v4/run-heldout-generalization.ts
// Paired A vs. B Held-Out Generalization Benchmark evaluating Axiom-HOPE v4 + shadow-enforcer.ts
// strictly on UNSEEN tasks excluded from the 14-task micro-benchmark training set:
//   - Arm A (A_control): Baseline compact HOPE prompt from the 99-trial sweep snapshot (no shadow rules)
//   - Arm B (B_shadow_enforcer): Direct shadow-enforcer.ts pipeline (filterFactGatedShadowRules +
//     selectFactGatedHardeningRules + buildClosedSchemaLockRule + verifyPromotedShadowRule)
// Zero mutation of frozen vaults, sweep caches, or baseline out/v4/ summaries.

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
  buildClosedSchemaLockRule,
  filterFactGatedShadowRules,
  loadVerifiedShadowRules,
  selectFactGatedHardeningRules,
  selectPromotedSweepRules,
  verifyPromotedShadowRule,
  type PromotedShadowRuleSpec,
  type ShadowCartridgeId,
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
  type AssembledPromptResult,
  type PolicyProviderOverride,
} from './run-policy-abac-pilot.js';
import { extractVerifierErrors } from './run-shadow-micro-benchmark.js';
import {
  assembleTsApiPromptWithOptionalCompaction,
  buildTsApiUserPrompt,
  generateTsHandlerViaLlm,
  rankTsApiRulesByPromptTfIdf,
  type TsApiProviderOverride,
} from './run-ts-api-pilot.js';

dotenv.config();

export const EXCLUDED_TRAINING_TASK_IDS: readonly string[] = [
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
  'ABAC-004',
  'ABAC-005',
  'ABAC-017',
  'ABAC-018',
];

export const HELDOUT_MODELS: ReadonlyArray<{
  readonly modelId: 'gemma-4-31b-it' | 'qwen/qwen3.8-27b';
  readonly modelSlug: string;
  readonly provider: 'gemini' | 'groq';
}> = [
  { modelId: 'gemma-4-31b-it', modelSlug: 'gemma-4-31b-it', provider: 'gemini' },
  { modelId: 'qwen/qwen3.8-27b', modelSlug: 'qwen-qwen3-8-27b', provider: 'groq' },
];

export type HeldoutArmId = 'A_control' | 'B_shadow_enforcer';

export interface HeldoutTrialRecord {
  readonly cartridgeId: ShadowCartridgeId;
  readonly modelId: string;
  readonly arm: HeldoutArmId;
  readonly shadowRulesActive: boolean;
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
  readonly outputLines: number;
  readonly outputTokens: number;
  readonly source: 'sweep-cache' | 'heldout-cache' | 'live-api';
  readonly latencyMs: number;
  readonly timestamp: string;
}

export interface HeldoutArmSummary {
  readonly arm: HeldoutArmId;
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

export interface HeldoutComparisonRow {
  readonly cartridgeId: ShadowCartridgeId;
  readonly cartridgeLabel: string;
  readonly modelId: string;
  readonly provider: string;
  readonly taskIds: readonly string[];
  readonly armA: HeldoutArmSummary;
  readonly armB: HeldoutArmSummary;
  readonly deltaFullTaskPp: number;
  readonly deltaMeanFactPp: number;
  readonly tokenOverheadAfterCompaction: number;
}

export interface HeldoutGeneralizationSummary {
  readonly schemaVersion: '4.0.0-heldout-generalization';
  readonly runTimestamp: string;
  readonly generatedAt: string;
  readonly sweepSummarySha256: string;
  readonly verifiedSlowClockReceiptCount: number;
  readonly excludedTrainingTaskIds: readonly string[];
  readonly selectedTsApiTaskIds: readonly string[];
  readonly selectedPolicyAbacTaskIds: readonly string[];
  readonly topPromotedRuleIds: readonly string[];
  readonly appliedShadowRuleIds: readonly string[];
  readonly rows: readonly HeldoutComparisonRow[];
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
    readonly armALexicalPreserved: number;
    readonly armALexicalRequired: number;
    readonly armALexicalLockPct: number;
    readonly armBLexicalPreserved: number;
    readonly armBLexicalRequired: number;
    readonly armBLexicalLockPct: number;
  };
  readonly trials: readonly HeldoutTrialRecord[];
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

interface CachedTrialBase {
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

interface CachedTsTrialEntry extends CachedTrialBase {
  readonly tsSource: string;
}

interface CachedPolicyTrialEntry extends CachedTrialBase {
  readonly policyText: string;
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
 * Selects unseen held-out tasks by excluding all 14 training task IDs
 * and asserting zero overlap with `EXCLUDED_TRAINING_TASK_IDS`.
 */
export function selectHeldOutTasks<T extends { readonly id: string }>(
  tasks: readonly T[],
  limit: number,
  excludedIds: readonly string[] = EXCLUDED_TRAINING_TASK_IDS
): T[] {
  const excludedSet = new Set(excludedIds);
  const selected = tasks.filter((t) => !excludedSet.has(t.id)).slice(0, limit);
  const overlap = selected.filter((t) => excludedSet.has(t.id)).map((t) => t.id);
  if (overlap.length > 0) {
    throw new Error(
      `Held-out task selection leaked training task IDs: ${overlap.join(', ')}`
    );
  }
  return selected;
}

function loadCartridgeSweepSnapshots(params: {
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
 * Resolves per-task retrieval graph, lessons map, and verified hardening shadow rules
 * by delegating directly to `shadow-enforcer.ts`.
 */
function resolveHeldoutArmContext(params: {
  readonly arm: HeldoutArmId;
  readonly cartridgeId: ShadowCartridgeId;
  readonly task: TsApiSecurityTask | PolicyAbacTask;
  readonly controlGraph: Record<string, readonly string[]>;
  readonly controlLessons: ReadonlyMap<string, string>;
  readonly shadowLessonSpecs: readonly ShadowLessonSpec[];
  readonly shadowEdgeSpecs: readonly ShadowEdgeSpec[];
}): {
  readonly graph: Record<string, readonly string[]>;
  readonly lessons: Map<string, string>;
  readonly hardeningBlock: string;
  readonly activeShadowRuleIds: readonly string[];
} {
  const {
    arm,
    cartridgeId,
    task,
    controlGraph,
    controlLessons,
    shadowLessonSpecs,
    shadowEdgeSpecs,
  } = params;

  const graph: Record<string, readonly string[]> = { ...controlGraph };
  const lessons = new Map(controlLessons);

  if (arm === 'A_control') {
    return {
      graph,
      lessons,
      hardeningBlock: '',
      activeShadowRuleIds: [],
    };
  }

  const activeIds: string[] = [];

  const gatedEdges = filterFactGatedShadowRules({
    rules: shadowEdgeSpecs,
    boundFacts: task.boundFacts,
    factGated: true,
  });
  for (const edge of gatedEdges) {
    if (edge.replaceExisting) {
      graph[edge.srcFact] = [edge.dstFact];
    } else {
      const existing = new Set(graph[edge.srcFact] ?? []);
      existing.add(edge.dstFact);
      graph[edge.srcFact] = Array.from(existing);
    }
    activeIds.push(edge.candidateId);
  }

  const gatedLessons = filterFactGatedShadowRules({
    rules: shadowLessonSpecs,
    boundFacts: task.boundFacts,
    factGated: true,
  });
  for (const spec of gatedLessons) {
    lessons.set(spec.targetFact, spec.donorStatement);
    activeIds.push(spec.candidateId);
  }

  const hardeningSpecs: PromotedShadowRuleSpec[] = [];
  if (cartridgeId === 'policy-abac-v4') {
    const abacTask = task as PolicyAbacTask;
    hardeningSpecs.push(
      buildClosedSchemaLockRule({
        taskId: abacTask.id,
        boundFacts: abacTask.boundFacts,
        testVectors: abacTask.testVectors,
      })
    );
  }
  hardeningSpecs.push(
    ...selectFactGatedHardeningRules({
      cartridgeId,
      boundFacts: task.boundFacts,
      factGated: true,
    })
  );

  for (const spec of hardeningSpecs) {
    const check = verifyPromotedShadowRule(spec);
    if (!check.valid) {
      throw new Error(
        `SHA-256 verification failed for ${spec.candidateId} on ${task.id}: ${check.reason}`
      );
    }
    activeIds.push(spec.candidateId);
  }

  const header =
    cartridgeId === 'ts-api-security-v4'
      ? 'TSAPI HARDENING SHADOW RULES:'
      : 'ABAC HARDENING SHADOW RULES:';
  const hardeningBlock =
    hardeningSpecs.length > 0
      ? `\n\n${header}\n${hardeningSpecs
          .map((s) => `- [${s.candidateId}] ${s.statement}`)
          .join('\n')}`
      : '';

  return {
    graph,
    lessons,
    hardeningBlock,
    activeShadowRuleIds: activeIds,
  };
}

function lookupHeldoutCachedTrial<T>(params: {
  readonly cKey: string;
  readonly arm: HeldoutArmId;
  readonly taskId: string;
  readonly heldoutReplayCache: Readonly<Record<string, T>>;
  readonly sweepReplayCache: Readonly<Record<string, T>>;
  readonly checkpoint: { readonly trials: Record<string, T> } | null;
}): {
  readonly hit: T;
  readonly source: 'sweep-cache' | 'heldout-cache';
} | null {
  const { cKey, arm, taskId, heldoutReplayCache, sweepReplayCache, checkpoint } = params;
  if (heldoutReplayCache[cKey]) {
    return { hit: heldoutReplayCache[cKey], source: 'heldout-cache' };
  }
  if (sweepReplayCache[cKey]) {
    return { hit: sweepReplayCache[cKey], source: 'sweep-cache' };
  }
  if (arm === 'A_control' && checkpoint?.trials[`${taskId}::C_ID_hope`]) {
    return { hit: checkpoint.trials[`${taskId}::C_ID_hope`], source: 'sweep-cache' };
  }
  return null;
}

function summarizeArmTrials(
  arm: HeldoutArmId,
  shadowRulesActive: boolean,
  armTrials: readonly HeldoutTrialRecord[],
  comp: ReturnType<typeof finalizeCompactionStats>
): HeldoutArmSummary {
  const passCount = armTrials.filter((t) => t.fullTaskPass).length;
  const meanFact =
    armTrials.length > 0
      ? armTrials.reduce((s, t) => s + t.factPassRate, 0) / armTrials.length
      : 0;
  const activeRuleUnion = Array.from(
    new Set(armTrials.flatMap((t) => t.activeShadowRuleIds))
  );

  return {
    arm,
    shadowRulesActive,
    activeShadowRuleIds: activeRuleUnion,
    taskCount: armTrials.length,
    fullTaskPassCount: passCount,
    fullTaskPassRate: armTrials.length > 0 ? passCount / armTrials.length : 0,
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

function buildTrialRecord(params: {
  readonly cartridgeId: ShadowCartridgeId;
  readonly modelId: string;
  readonly arm: HeldoutArmId;
  readonly shadowRulesActive: boolean;
  readonly activeShadowRuleIds: readonly string[];
  readonly task: TsApiSecurityTask | PolicyAbacTask;
  readonly assembled: AssembledPromptResult;
  readonly injectedPrerequisites: readonly string[];
  readonly addedShadowTokens: number;
  readonly result: {
    readonly committed: boolean;
    readonly fullTaskPass: boolean;
    readonly passedFactsCount: number;
    readonly boundFactsCount: number;
    readonly factPassRate: number;
    readonly passedFacts: readonly string[];
    readonly failedFacts: readonly string[];
    readonly verifierErrors: Readonly<Record<string, string>>;
    readonly artifactText: string;
    readonly source: 'sweep-cache' | 'heldout-cache' | 'live-api';
    readonly latencyMs: number;
    readonly timestamp: string;
  };
}): HeldoutTrialRecord {
  const {
    cartridgeId,
    modelId,
    arm,
    shadowRulesActive,
    activeShadowRuleIds,
    task,
    assembled,
    injectedPrerequisites,
    addedShadowTokens,
    result,
  } = params;

  return {
    cartridgeId,
    modelId,
    arm,
    shadowRulesActive,
    activeShadowRuleIds,
    taskId: task.id,
    boundFacts: [...task.boundFacts],
    retrievedRuleIds: [...assembled.includedRuleIds],
    injectedPrerequisites: [...injectedPrerequisites],
    promptBeforeTokens: assembled.beforeTokens,
    promptAfterTokens: assembled.afterTokens + addedShadowTokens,
    preservedRequiredTokens: assembled.preservedTokenCount,
    totalRequiredTokens: assembled.totalRequiredTokens,
    committed: result.committed,
    fullTaskPass: result.fullTaskPass,
    passedFactsCount: result.passedFactsCount,
    boundFactsCount: result.boundFactsCount,
    factPassRate: result.factPassRate,
    passedFacts: [...result.passedFacts],
    failedFacts: [...result.failedFacts],
    verifierErrors: result.verifierErrors,
    artifactSha256: computeArtifactSha256(result.artifactText),
    outputLines: result.artifactText ? result.artifactText.split(/\r?\n/).length : 0,
    outputTokens: estimateTokens(result.artifactText),
    source: result.source,
    latencyMs: result.latencyMs,
    timestamp: result.timestamp,
  };
}

export async function runHeldoutGeneralization(options: {
  readonly rootDir?: string;
  readonly timestampSlug?: string;
  readonly delayMs?: number;
  readonly tsapiOnly?: boolean;
  readonly outDir?: string;
  readonly stateDir?: string;
} = {}): Promise<{
  readonly outDir: string;
  readonly summaryPath: string;
  readonly markdownPath: string;
  readonly summary: HeldoutGeneralizationSummary;
}> {
  const rootDir = options.rootDir ?? process.cwd();
  const delayMs = options.delayMs ?? 3000;
  const tsapiOnly = options.tsapiOnly ?? false;

  const nowTag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16) + 'Z';
  const timestampSlug = options.timestampSlug ?? nowTag;

  const outDir = options.outDir
    ? path.resolve(rootDir, options.outDir)
    : path.join(rootDir, 'out', 'v4', 'sweeps', `heldout-gen-${timestampSlug}`);
  fs.mkdirSync(outDir, { recursive: true });

  const sweepsStateRoot = path.join(rootDir, '.axiom-state', 'runs-v4', 'sweeps');
  const heldoutStateDir = options.stateDir
    ? path.resolve(rootDir, options.stateDir)
    : path.join(sweepsStateRoot, `heldout-gen-${timestampSlug}`);
  fs.mkdirSync(heldoutStateDir, { recursive: true });

  const sweepRefDir = path.join(rootDir, 'out', 'v4', 'sweeps', '2026-11-26T14-45Z');
  const sweepSummaryPath = path.join(sweepRefDir, 'sweep-summary.json');
  const sweepStateRefDir = path.join(sweepsStateRoot, '2026-11-26T14-45Z');

  const verifiedSlowClock = loadVerifiedShadowRules({ rootDir } as Record<string, unknown>);
  const promotedSelection = selectPromotedSweepRules(sweepSummaryPath);
  if (!promotedSelection.available) {
    throw new Error('selectPromotedSweepRules() could not load 99-trial sweep-summary.json.');
  }
  const sweepSummarySha256 = computeArtifactSha256(fs.readFileSync(sweepSummaryPath, 'utf8'));
  const promotedRuleIds = new Set<string>(
    promotedSelection.allPromotedRules.map((r) => r.candidateId)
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

  const policyCanonical: readonly CanonicalRule[] = policyCartridge.loadCanonicalRules().rules;
  const tsCanonical: readonly CanonicalRule[] = tsCartridge.loadCanonicalRules().rules;

  const tsTasks = selectHeldOutTasks(tsCartridge.loadTasks(), 10);
  const policyTasks = selectHeldOutTasks(policyCartridge.loadTasks(), 8);

  console.log(
    `[heldout-gen] Excluded training tasks (${EXCLUDED_TRAINING_TASK_IDS.length}): ${EXCLUDED_TRAINING_TASK_IDS.join(', ')}`
  );
  console.log(
    `[heldout-gen] Selected TSAPI held-out tasks (${tsTasks.length}): ${tsTasks.map((t) => t.id).join(', ')}`
  );
  console.log(
    `[heldout-gen] Selected ABAC held-out tasks (${policyTasks.length}): ${policyTasks.map((t) => t.id).join(', ')}`
  );

  const tsRanked = new Map<string, string[]>(
    tsTasks.map((t) => [t.id, rankTsApiRulesByPromptTfIdf(t, tsCanonical)])
  );
  const policyRanked = new Map<string, string[]>(
    policyTasks.map((t) => [t.id, rankRulesByPromptTfIdf(t.prompt, policyCanonical)])
  );

  const allTrials: HeldoutTrialRecord[] = [];
  const rows: HeldoutComparisonRow[] = [];

  const runCartridgePair = async <
    TTask extends TsApiSecurityTask | PolicyAbacTask,
    TCache extends CachedTrialBase,
  >(config: {
    readonly cartridgeId: ShadowCartridgeId;
    readonly cartridgeLabel: string;
    readonly prefix: 'ts-api' | 'policy-abac';
    readonly tasks: readonly TTask[];
    readonly baseLessonsById: ReadonlyMap<string, string>;
    readonly canonicalRules: readonly CanonicalRule[];
    readonly rankedMap: ReadonlyMap<string, string[]>;
    readonly assemblePrompt: (params: {
      readonly retrievedRuleIds: readonly string[];
      readonly lessonsById: ReadonlyMap<string, string>;
      readonly canonicalRules: readonly CanonicalRule[];
    }) => AssembledPromptResult;
    readonly extractArtifactText: (entry: TCache) => string;
    readonly evaluateLocally: (
      task: TTask,
      artifactText: string
    ) => Promise<{
      readonly committed: boolean;
      readonly boundFacts: readonly string[];
      readonly passedFacts: readonly string[];
      readonly failedFacts: readonly string[];
      readonly stderr?: string;
    }>;
    readonly runLiveGeneration: (
      task: TTask,
      sysPrompt: string,
      modelId: 'gemma-4-31b-it' | 'qwen/qwen3.8-27b',
      provider: 'gemini' | 'groq'
    ) => Promise<{ readonly artifactText: string; readonly latencyMs: number }>;
    readonly toCacheEntry: (
      artifactText: string,
      base: CachedTrialBase
    ) => TCache;
  }): Promise<void> => {
    for (const m of HELDOUT_MODELS) {
      const snapshots = loadCartridgeSweepSnapshots({
        sweepRefDir,
        prefix: config.prefix,
        modelSlug: m.modelSlug,
        baseLessonsById: config.baseLessonsById,
        promotedRuleIds,
      });

      const sweepReplayCache =
        readJsonSafe<Record<string, TCache>>(
          path.join(
            sweepStateRefDir,
            `${config.prefix}-${m.modelSlug}-compact`,
            'hope-replay-cache.json'
          )
        ) ?? {};
      const checkpoint = readJsonSafe<{
        readonly trials: Record<string, TCache>;
      }>(
        path.join(
          sweepStateRefDir,
          `${config.prefix}-${m.modelSlug}-compact`,
          'checkpoint.json'
        )
      );
      const heldoutCachePath = path.join(
        heldoutStateDir,
        `${config.prefix}-${m.modelSlug}-replay-cache.json`
      );
      const heldoutReplayCache =
        readJsonSafe<Record<string, TCache>>(heldoutCachePath) ?? {};

      const evaluateArm = async (arm: HeldoutArmId): Promise<HeldoutArmSummary> => {
        const compAcc = createCompactionAccumulator();
        const armTrials: HeldoutTrialRecord[] = [];
        const armShadowActive = arm === 'B_shadow_enforcer';

        for (const task of config.tasks) {
          const ctx = resolveHeldoutArmContext({
            arm,
            cartridgeId: config.cartridgeId,
            task,
            controlGraph: snapshots.controlGraph,
            controlLessons: snapshots.controlLessons,
            shadowLessonSpecs: snapshots.shadowLessonSpecs,
            shadowEdgeSpecs: snapshots.shadowEdgeSpecs,
          });

          const rankedIds = config.rankedMap.get(task.id)!;
          const retrieval = retrieveWithPrerequisites(rankedIds, 4, ctx.graph);
          const assembled = config.assemblePrompt({
            retrievedRuleIds: retrieval.selected,
            lessonsById: ctx.lessons,
            canonicalRules: config.canonicalRules,
          });

          const addedShadowTokens = ctx.hardeningBlock
            ? estimateTokens(ctx.hardeningBlock)
            : 0;
          recordCompactionStat(compAcc, {
            ...assembled,
            afterTokens: assembled.afterTokens + addedShadowTokens,
          });

          const sysPrompt = `${assembled.systemPrompt}${ctx.hardeningBlock}`;
          const cKey = promptCacheKey(task.id, sysPrompt);

          const cached = lookupHeldoutCachedTrial({
            cKey,
            arm,
            taskId: task.id,
            heldoutReplayCache,
            sweepReplayCache,
            checkpoint,
          });

          let record: HeldoutTrialRecord;
          if (cached) {
            const { hit, source: hitSource } = cached;
            const artifactText = config.extractArtifactText(hit);
            let verifierErrors: Record<string, string> = hit.verifierErrors
              ? { ...hit.verifierErrors }
              : {};
            if (hit.failedFacts.length > 0 && Object.keys(verifierErrors).length === 0) {
              const localEval = await config.evaluateLocally(task, artifactText);
              verifierErrors = extractVerifierErrors(
                localEval.failedFacts,
                localEval.stderr,
                task.testVectors
              );
            }

            record = buildTrialRecord({
              cartridgeId: config.cartridgeId,
              modelId: m.modelId,
              arm,
              shadowRulesActive: armShadowActive,
              activeShadowRuleIds: ctx.activeShadowRuleIds,
              task,
              assembled,
              injectedPrerequisites: retrieval.injectedPrerequisites,
              addedShadowTokens,
              result: {
                committed: hit.committed,
                fullTaskPass: hit.fullTaskPass,
                passedFactsCount: hit.passedFactsCount,
                boundFactsCount: hit.boundFactsCount,
                factPassRate: hit.factPassRate,
                passedFacts: hit.passedFacts,
                failedFacts: hit.failedFacts,
                verifierErrors,
                artifactText,
                source: hitSource,
                latencyMs: hit.latencyMs ?? 0,
                timestamp: hit.timestamp,
              },
            });
          } else {
            const gen = await config.runLiveGeneration(
              task,
              sysPrompt,
              m.modelId,
              m.provider
            );
            const evaluation = await config.evaluateLocally(task, gen.artifactText);
            const boundCount = evaluation.boundFacts.length;
            const passedCount = evaluation.passedFacts.length;
            const fullTaskPass =
              evaluation.committed && evaluation.failedFacts.length === 0;
            const factPassRate = boundCount > 0 ? passedCount / boundCount : 1;
            const verifierErrors = extractVerifierErrors(
              evaluation.failedFacts,
              evaluation.stderr,
              task.testVectors
            );
            const nowIso = new Date().toISOString();

            heldoutReplayCache[cKey] = config.toCacheEntry(gen.artifactText, {
              committed: evaluation.committed,
              fullTaskPass,
              passedFactsCount: passedCount,
              boundFactsCount: boundCount,
              factPassRate,
              passedFacts: [...evaluation.passedFacts],
              failedFacts: [...evaluation.failedFacts],
              verifierErrors,
              latencyMs: gen.latencyMs,
              timestamp: nowIso,
            });
            fs.writeFileSync(
              heldoutCachePath,
              `${JSON.stringify(heldoutReplayCache, null, 2)}\n`,
              'utf8'
            );

            record = buildTrialRecord({
              cartridgeId: config.cartridgeId,
              modelId: m.modelId,
              arm,
              shadowRulesActive: armShadowActive,
              activeShadowRuleIds: ctx.activeShadowRuleIds,
              task,
              assembled,
              injectedPrerequisites: retrieval.injectedPrerequisites,
              addedShadowTokens,
              result: {
                committed: evaluation.committed,
                fullTaskPass,
                passedFactsCount: passedCount,
                boundFactsCount: boundCount,
                factPassRate,
                passedFacts: evaluation.passedFacts,
                failedFacts: evaluation.failedFacts,
                verifierErrors,
                artifactText: gen.artifactText,
                source: 'live-api',
                latencyMs: gen.latencyMs,
                timestamp: nowIso,
              },
            });

            if (delayMs > 0) await sleep(delayMs);
          }

          armTrials.push(record);
          allTrials.push(record);
          console.log(
            `[heldout-gen][${config.prefix}][${m.modelId}][${arm}] ${task.id} -> ${record.fullTaskPass ? 'PASS' : 'FAIL'} (${record.passedFactsCount}/${record.boundFactsCount}) [${record.source}]`
          );
        }

        return summarizeArmTrials(
          arm,
          armShadowActive,
          armTrials,
          finalizeCompactionStats(compAcc)
        );
      };

      const armA = await evaluateArm('A_control');
      const armB = await evaluateArm('B_shadow_enforcer');

      rows.push({
        cartridgeId: config.cartridgeId,
        cartridgeLabel: config.cartridgeLabel,
        modelId: m.modelId,
        provider: m.provider === 'gemini' ? 'Google AI Studio' : 'Groq',
        taskIds: config.tasks.map((t) => t.id),
        armA,
        armB,
        deltaFullTaskPp: round2((armB.fullTaskPassRate - armA.fullTaskPassRate) * 100),
        deltaMeanFactPp: round2((armB.meanFactPassRate - armA.meanFactPassRate) * 100),
        tokenOverheadAfterCompaction: armB.afterTokens - armA.afterTokens,
      });
    }
  };

  await runCartridgePair<TsApiSecurityTask, CachedTsTrialEntry>({
    cartridgeId: 'ts-api-security-v4',
    cartridgeLabel: 'TypeScript API Security',
    prefix: 'ts-api',
    tasks: tsTasks,
    baseLessonsById: tsBaseLessons,
    canonicalRules: tsCanonical,
    rankedMap: tsRanked,
    assemblePrompt: ({ retrievedRuleIds, lessonsById, canonicalRules }) =>
      assembleTsApiPromptWithOptionalCompaction({
        retrievedRuleIds,
        lessonsById,
        canonicalRules,
        cartridge: tsCartridge,
        enforceCanonicalLock: true,
        compact: true,
      }),
    extractArtifactText: (entry) => entry.tsSource,
    evaluateLocally: (task, tsSource) => tsCartridge.evaluate(task, tsSource),
    runLiveGeneration: async (task, sysPrompt, modelId, provider) => {
      const userPrompt = buildTsApiUserPrompt(task);
      const gen = await generateTsHandlerViaLlm(
        modelId,
        sysPrompt,
        userPrompt,
        0,
        provider as TsApiProviderOverride
      );
      return { artifactText: gen.tsSource, latencyMs: gen.latencyMs };
    },
    toCacheEntry: (tsSource, base) => ({ tsSource, ...base }),
  });

  if (!tsapiOnly) {
    await runCartridgePair<PolicyAbacTask, CachedPolicyTrialEntry>({
      cartridgeId: 'policy-abac-v4',
      cartridgeLabel: 'Policy-as-Code ABAC',
      prefix: 'policy-abac',
      tasks: policyTasks,
      baseLessonsById: policyBaseLessons,
      canonicalRules: policyCanonical,
      rankedMap: policyRanked,
      assemblePrompt: ({ retrievedRuleIds, lessonsById, canonicalRules }) =>
        assemblePolicyPromptWithOptionalCompaction({
          retrievedRuleIds,
          lessonsById,
          canonicalRules,
          cartridge: policyCartridge,
          enforceCanonicalLock: true,
          compact: true,
        }),
      extractArtifactText: (entry) => entry.policyText,
      evaluateLocally: async (task, policyText) =>
        policyCartridge.evaluate(task, policyText),
      runLiveGeneration: async (task, sysPrompt, modelId, provider) => {
        const userPrompt = `Task ${task.id} (${task.domain}): ${task.title}\n${task.prompt}`;
        const gen = await generatePolicyViaLlm(
          modelId,
          sysPrompt,
          userPrompt,
          0,
          provider as PolicyProviderOverride
        );
        return { artifactText: gen.policyText, latencyMs: gen.latencyMs };
      },
      toCacheEntry: (policyText, base) => ({ policyText, ...base }),
    });
  }

  const totalTasksPerArm = rows.reduce((s, r) => s + r.armA.taskCount, 0);
  const armAPassCount = rows.reduce((s, r) => s + r.armA.fullTaskPassCount, 0);
  const armBPassCount = rows.reduce((s, r) => s + r.armB.fullTaskPassCount, 0);

  const armAPassRate = totalTasksPerArm > 0 ? armAPassCount / totalTasksPerArm : 0;
  const armBPassRate = totalTasksPerArm > 0 ? armBPassCount / totalTasksPerArm : 0;

  const armAMeanFactRate =
    totalTasksPerArm > 0
      ? rows.reduce((s, r) => s + r.armA.meanFactPassRate * r.armA.taskCount, 0) /
        totalTasksPerArm
      : 0;
  const armBMeanFactRate =
    totalTasksPerArm > 0
      ? rows.reduce((s, r) => s + r.armB.meanFactPassRate * r.armB.taskCount, 0) /
        totalTasksPerArm
      : 0;

  const armALexicalPreserved = rows.reduce((s, r) => s + r.armA.preservedTokenCount, 0);
  const armALexicalRequired = rows.reduce((s, r) => s + r.armA.totalRequiredTokens, 0);
  const armBLexicalPreserved = rows.reduce((s, r) => s + r.armB.preservedTokenCount, 0);
  const armBLexicalRequired = rows.reduce((s, r) => s + r.armB.totalRequiredTokens, 0);

  const appliedShadowRuleIds = Array.from(
    new Set(rows.flatMap((r) => r.armB.activeShadowRuleIds))
  );

  const summary: HeldoutGeneralizationSummary = {
    schemaVersion: '4.0.0-heldout-generalization',
    runTimestamp: timestampSlug,
    generatedAt: new Date().toISOString(),
    sweepSummarySha256,
    verifiedSlowClockReceiptCount: verifiedSlowClock.verifiedPromotedCount,
    excludedTrainingTaskIds: [...EXCLUDED_TRAINING_TASK_IDS],
    selectedTsApiTaskIds: tsTasks.map((t) => t.id),
    selectedPolicyAbacTaskIds: policyTasks.map((t) => t.id),
    topPromotedRuleIds: [...promotedSelection.topPromotedRuleIds],
    appliedShadowRuleIds,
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
      armALexicalPreserved,
      armALexicalRequired,
      armALexicalLockPct:
        armALexicalRequired > 0
          ? round2((armALexicalPreserved / armALexicalRequired) * 100)
          : 100,
      armBLexicalPreserved,
      armBLexicalRequired,
      armBLexicalLockPct:
        armBLexicalRequired > 0
          ? round2((armBLexicalPreserved / armBLexicalRequired) * 100)
          : 100,
    },
    trials: allTrials,
  };

  const summaryPath = path.join(outDir, 'heldout-summary.json');
  const markdownPath = path.join(outDir, 'heldout-summary.md');

  const pct = (r: number) => `${(r * 100).toFixed(1)}%`;
  const pp = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} pp`;
  const tokDelta = (v: number) => `${v >= 0 ? '+' : ''}${v}`;

  const mdLines: string[] = [
    `# Axiom-HOPE v4 Held-Out Generalization Benchmark (\`heldout-gen-${timestampSlug}\`)`,
    '',
    `- **Excluded Training Tasks (${EXCLUDED_TRAINING_TASK_IDS.length}):** \`${EXCLUDED_TRAINING_TASK_IDS.join('`, `')}\``,
    `- **Selected Held-Out TSAPI Tasks (${tsTasks.length}):** \`${tsTasks.map((t) => t.id).join('`, `')}\``,
    `- **Selected Held-Out ABAC Tasks (${policyTasks.length}):** \`${policyTasks.map((t) => t.id).join('`, `')}\``,
    `- **Sweep Summary SHA-256:** \`${sweepSummarySha256}\``,
    `- **Applied Shadow Enforcer Rules:** \`${appliedShadowRuleIds.join('`, `')}\``,
    `- **Overall Held-Out Lift (A -> B):** \`${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)})\` → **\`${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)})\`** (**${pp(summary.overall.deltaFullTaskPp)}** full-task, **${pp(summary.overall.deltaMeanFactPp)}** mean-fact)`,
    `- **Arm B Lexical Lock:** **\`${armBLexicalPreserved}/${armBLexicalRequired} (${summary.overall.armBLexicalLockPct.toFixed(1)}%)\`**`,
    '',
    '## Paired A vs. B Lift Table',
    '',
    '| Cartridge | Model | Tasks | Arm A Control | Arm B Shadow Enforcer | Full-Task Delta | Mean Fact A -> B (Delta) | B Tok Overhead | B Lexical Lock |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of rows) {
    mdLines.push(
      `| ${r.cartridgeLabel} | \`${r.modelId}\` | ${r.armA.taskCount} | ${r.armA.fullTaskPassCount}/${r.armA.taskCount} (${pct(r.armA.fullTaskPassRate)}) | ${r.armB.fullTaskPassCount}/${r.armB.taskCount} (${pct(r.armB.fullTaskPassRate)}) | ${pp(r.deltaFullTaskPp)} | ${pct(r.armA.meanFactPassRate)} -> ${pct(r.armB.meanFactPassRate)} (${pp(r.deltaMeanFactPp)}) | \`${tokDelta(r.tokenOverheadAfterCompaction)}\` | \`${r.armB.preservedTokenCount}/${r.armB.totalRequiredTokens}\` (${r.armB.lexicalLockPct.toFixed(1)}%) |`
    );
  }

  mdLines.push(
    `| **Overall Pooled (${totalTasksPerArm} tasks/arm)** | — | ${totalTasksPerArm} | ${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)}) | ${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)}) | ${pp(summary.overall.deltaFullTaskPp)} | ${pct(armAMeanFactRate)} -> ${pct(armBMeanFactRate)} (${pp(summary.overall.deltaMeanFactPp)}) | — | \`${armBLexicalPreserved}/${armBLexicalRequired}\` (${summary.overall.armBLexicalLockPct.toFixed(1)}%) |`,
    '',
    '## Arm B Verifier Failure Reasons',
    '',
    '| Task ID | Cartridge | Model | Missed Facts | Exact Verifier Error |',
    '| :--- | :--- | :--- | :--- | :--- |'
  );

  const failingArmBTrials = allTrials.filter(
    (t) => t.arm === 'B_shadow_enforcer' && (!t.fullTaskPass || t.failedFacts.length > 0)
  );
  if (failingArmBTrials.length === 0) {
    mdLines.push('| None | — | — | — | All Arm B held-out trials passed |');
  } else {
    for (const t of failingArmBTrials) {
      const errorEntries = Object.entries(t.verifierErrors)
        .map(([fid, msg]) => `${fid}: ${msg.replace(/\|/g, '/').replace(/\r?\n/g, ' ')}`)
        .join(' ; ');
      mdLines.push(
        `| ${t.taskId} | ${t.cartridgeId} | \`${t.modelId}\` | ${t.failedFacts.join(', ') || 'commit-fail'} | ${errorEntries || 'No detail'} |`
      );
    }
  }
  mdLines.push(
    '',
    '## Arm B Output Line & Token Stats',
    '',
    '| Task ID | Cartridge | Model | Status | Output Lines | Output Tokens | Source |',
    '| :--- | :--- | :--- | :---: | :---: | :---: | :---: |'
  );
  for (const t of allTrials.filter((tr) => tr.arm === 'B_shadow_enforcer')) {
    mdLines.push(
      `| ${t.taskId} | ${t.cartridgeId} | \`${t.modelId}\` | ${t.fullTaskPass ? 'PASS' : 'FAIL'} (${t.passedFactsCount}/${t.boundFactsCount}) | ${t.outputLines} | ${t.outputTokens} | ${t.source} |`
    );
  }
  mdLines.push('');

  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  fs.writeFileSync(markdownPath, mdLines.join('\n'), 'utf8');

  console.log(`\n${mdLines.join('\n')}`);
  console.log(`[heldout-gen] Wrote ${summaryPath}`);
  console.log(`[heldout-gen] Wrote ${markdownPath}`);

  return { outDir, summaryPath, markdownPath, summary };
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith('run-heldout-generalization.ts');

if (isEntrypoint) {
  const delayIdx = process.argv.indexOf('--delay-ms');
  const tsIdx = process.argv.indexOf('--timestamp');
  const outDirIdx = process.argv.indexOf('--out-dir');
  const stateDirIdx = process.argv.indexOf('--state-dir');
  const delayMs =
    delayIdx >= 0 && process.argv[delayIdx + 1]
      ? Number(process.argv[delayIdx + 1])
      : 3000;
  const timestampSlug =
    tsIdx >= 0 && process.argv[tsIdx + 1] ? process.argv[tsIdx + 1] : undefined;
  const outDir =
    outDirIdx >= 0 && process.argv[outDirIdx + 1] ? process.argv[outDirIdx + 1] : undefined;
  const stateDir =
    stateDirIdx >= 0 && process.argv[stateDirIdx + 1]
      ? process.argv[stateDirIdx + 1]
      : undefined;
  const tsapiOnly = process.argv.includes('--tsapi-only');

  runHeldoutGeneralization({
    delayMs,
    tsapiOnly,
    ...(timestampSlug ? { timestampSlug } : {}),
    ...(outDir ? { outDir } : {}),
    ...(stateDir ? { stateDir } : {}),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
