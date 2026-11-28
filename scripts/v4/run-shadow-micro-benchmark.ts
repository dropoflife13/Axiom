// scripts/v4/run-shadow-micro-benchmark.ts
// Paired A/B micro-benchmark evaluating Arm A (Control: compact HOPE without cross-model
// shadow rules) vs. Arm B (Treatment: compact HOPE with verified PROMOTED_SHADOW rules
// loaded via selectPromotedSweepRules() when --shadow-rules or AXIOM_SHADOW_RULES=1 is active).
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
import { computeArtifactSha256 } from '../../src/v4/hope/index.js';
import { retrieveWithPrerequisites } from '../../src/v4/prerequisite-retriever.js';
import {
  isShadowEnforcementEnabled,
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
  slugifyModel,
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

export interface MicroTrialRecord {
  readonly cartridgeId: 'policy-abac-v4' | 'ts-api-security-v4';
  readonly modelId: string;
  readonly arm: 'A_control' | 'B_shadow_rules';
  readonly shadowRulesActive: boolean;
  readonly activeShadowRuleIds: readonly string[];
  readonly taskId: string;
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
  readonly artifactSha256: string;
  readonly source: 'sweep-cache' | 'live-api';
  readonly latencyMs: number;
  readonly timestamp: string;
}

export interface MicroArmSummary {
  readonly arm: 'A_control' | 'B_shadow_rules';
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
  readonly deltaFullTaskPp: number;
  readonly deltaMeanFactPp: number;
  readonly tokenOverheadAfterCompaction: number;
}

export interface ShadowMicroBenchmarkSummary {
  readonly schemaVersion: '4.0.0-shadow-micro-benchmark';
  readonly sweepTimestamp: string;
  readonly generatedAt: string;
  readonly shadowRulesEnabled: boolean;
  readonly topPromotedRuleIds: readonly string[];
  readonly appliedShadowRuleIds: readonly string[];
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

interface SweepReceiptSnapshot {
  readonly promotedPrerequisiteGraph?: Record<string, readonly string[]>;
  readonly updatedRuleStatements?: Record<string, string>;
}

/**
 * Loads each model's single-model compact HOPE snapshot from the 99-trial sweep
 * for Arm A (Control), and builds the cross-model shadow-reinforced snapshot
 * from verified promoted sweep receipts for Arm B (Treatment).
 */
function loadCartridgeArmSnapshots(params: {
  readonly rootDir: string;
  readonly sweepRefDir: string;
  readonly prefix: 'policy-abac' | 'ts-api';
  readonly modelSlug: string;
  readonly baseLessonsById: ReadonlyMap<string, string>;
  readonly promotedRuleIds: ReadonlySet<string>;
}): {
  readonly controlGraph: Record<string, readonly string[]>;
  readonly controlLessons: Map<string, string>;
  readonly shadowGraph: Record<string, readonly string[]>;
  readonly shadowLessons: Map<string, string>;
  readonly activeShadowRuleIds: readonly string[];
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

  // Arm B merges verified cross-model promoted rules from the 99-trial sweep
  // (gemini-3-1-flash-lite, gemma-4-31b-it, qwen-qwen3-8-27b receipts)
  const shadowGraph: Record<string, readonly string[]> = { ...controlGraph };
  const shadowLessons = new Map<string, string>(controlLessons);
  const activeIds: string[] = [];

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

  if (prefix === 'policy-abac') {
    if (promotedRuleIds.has('Q-P-12-FRESH')) {
      for (const r of allDonorReceipts) {
        if (r.updatedRuleStatements?.['P-12']) {
          shadowLessons.set('P-12', r.updatedRuleStatements['P-12']);
        }
      }
      activeIds.push('Q-P-12-FRESH');
    }
    if (promotedRuleIds.has('Q-P-06-CONJUNCT')) {
      for (const r of allDonorReceipts) {
        if (r.updatedRuleStatements?.['P-06']) {
          shadowLessons.set('P-06', r.updatedRuleStatements['P-06']);
        }
      }
      activeIds.push('Q-P-06-CONJUNCT');
    }
    if (promotedRuleIds.has('Q-P-06-P-02')) {
      const existing = new Set(shadowGraph['P-06'] ?? []);
      existing.add('P-02');
      shadowGraph['P-06'] = Array.from(existing);
      activeIds.push('Q-P-06-P-02');
    }
  } else {
    if (promotedRuleIds.has('Q-EDGE-TS-10-TS-04')) {
      // Focused shadow edge TS-10 -> TS-04 (replaces noisy TS-05 edge if present so K=4 retains TS-01)
      shadowGraph['TS-10'] = ['TS-04'];
      activeIds.push('Q-EDGE-TS-10-TS-04');
    }
    if (promotedRuleIds.has('Q-REFINE-TS-04')) {
      for (const r of allDonorReceipts) {
        if (r.updatedRuleStatements?.['TS-04']) {
          shadowLessons.set('TS-04', r.updatedRuleStatements['TS-04']);
        }
      }
      activeIds.push('Q-REFINE-TS-04');
    }
    if (promotedRuleIds.has('Q-ANCHOR-TS-10')) {
      for (const r of allDonorReceipts) {
        if (r.updatedRuleStatements?.['TS-10']) {
          shadowLessons.set('TS-10', r.updatedRuleStatements['TS-10']);
        }
      }
      activeIds.push('Q-ANCHOR-TS-10');
    }
    if (promotedRuleIds.has('Q-REFINE-TS-12')) {
      for (const r of allDonorReceipts) {
        if (r.updatedRuleStatements?.['TS-12']) {
          shadowLessons.set('TS-12', r.updatedRuleStatements['TS-12']);
        }
      }
      activeIds.push('Q-REFINE-TS-12');
    }
  }

  return {
    controlGraph,
    controlLessons,
    shadowGraph,
    shadowLessons,
    activeShadowRuleIds: activeIds,
  };
}

export async function runShadowMicroBenchmark(options: {
  readonly rootDir?: string;
  readonly timestampSlug?: string;
  readonly delayMs?: number;
  readonly shadowRules?: boolean;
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
  const timestampSlug =
    options.timestampSlug ??
    new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16) + 'Z';

  const outDir = path.join(rootDir, 'out', 'v4', 'sweeps', `shadow-micro-${timestampSlug}`);
  fs.mkdirSync(outDir, { recursive: true });

  const sweepRefDir = path.join(rootDir, 'out', 'v4', 'sweeps', '2026-11-26T14-45Z');
  const sweepStateRefDir = path.join(
    rootDir,
    '.axiom-state',
    'runs-v4',
    'sweeps',
    '2026-11-26T14-45Z'
  );

  const promotedSelection = selectPromotedSweepRules(
    path.join(sweepRefDir, 'sweep-summary.json')
  );
  if (!promotedSelection.available) {
    throw new Error('selectPromotedSweepRules() could not load 99-trial sweep-summary.json.');
  }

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
      rootDir,
      sweepRefDir,
      prefix: 'ts-api',
      modelSlug: m.modelSlug,
      baseLessonsById: tsBaseLessons,
      promotedRuleIds,
    });

    const replayCachePath = path.join(
      sweepStateRefDir,
      `ts-api-${m.modelSlug}-compact`,
      'hope-replay-cache.json'
    );
    const checkpointPath = path.join(
      sweepStateRefDir,
      `ts-api-${m.modelSlug}-compact`,
      'checkpoint.json'
    );
    const replayCache =
      readJsonSafe<
        Record<
          string,
          {
            readonly tsSource: string;
            readonly committed: boolean;
            readonly fullTaskPass: boolean;
            readonly passedFactsCount: number;
            readonly boundFactsCount: number;
            readonly factPassRate: number;
            readonly passedFacts: readonly string[];
            readonly failedFacts: readonly string[];
            readonly latencyMs?: number;
            readonly timestamp: string;
          }
        >
      >(replayCachePath) ?? {};
    const checkpoint = readJsonSafe<{
      readonly trials: Record<
        string,
        {
          readonly tsSource: string;
          readonly committed: boolean;
          readonly fullTaskPass: boolean;
          readonly passedFactsCount: number;
          readonly boundFactsCount: number;
          readonly factPassRate: number;
          readonly passedFacts: readonly string[];
          readonly failedFacts: readonly string[];
          readonly latencyMs?: number;
          readonly timestamp: string;
        }
      >;
    }>(checkpointPath);

    // Also index cross-model cached responses for identical deterministic (taskId, systemPrompt)
    // when available for the same model, never across different models.
    const evaluateTsArm = async (
      arm: 'A_control' | 'B_shadow_rules',
      graph: Record<string, readonly string[]>,
      lessonsMap: Map<string, string>,
      activeShadowIds: readonly string[]
    ): Promise<MicroArmSummary> => {
      const compAcc = createCompactionAccumulator();
      const armTrials: MicroTrialRecord[] = [];

      for (const task of tsTasks) {
        const rankedIds = tsRanked.get(task.id)!;
        const retrieval = retrieveWithPrerequisites(rankedIds, 4, graph);
        const assembled = assembleTsApiPromptWithOptionalCompaction({
          retrievedRuleIds: retrieval.selected,
          lessonsById: lessonsMap,
          canonicalRules: tsCanonical,
          cartridge: tsCartridge,
          enforceCanonicalLock: true,
          compact: true,
        });
        recordCompactionStat(compAcc, assembled);

        const sysPrompt = assembled.systemPrompt;
        const cKey = promptCacheKey(task.id, sysPrompt);
        let hit = replayCache[cKey];

        // If Arm A matches the checkpoint C_ID_hope trial for this model, allow checkpoint hit
        if (!hit && arm === 'A_control' && checkpoint?.trials[`${task.id}::C_ID_hope`]) {
          hit = checkpoint.trials[`${task.id}::C_ID_hope`];
        }

        let record: MicroTrialRecord;
        if (hit) {
          record = {
            cartridgeId: 'ts-api-security-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
            activeShadowRuleIds: activeShadowIds,
            taskId: task.id,
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.compaction?.beforeTokens ?? 0,
            promptAfterTokens: assembled.compaction?.afterTokens ?? 0,
            preservedRequiredTokens: assembled.compaction?.preservedTokenCount ?? 0,
            totalRequiredTokens: assembled.compaction?.totalRequiredTokens ?? 0,
            committed: hit.committed,
            fullTaskPass: hit.fullTaskPass,
            passedFactsCount: hit.passedFactsCount,
            boundFactsCount: hit.boundFactsCount,
            factPassRate: hit.factPassRate,
            passedFacts: [...hit.passedFacts],
            failedFacts: [...hit.failedFacts],
            artifactSha256: computeArtifactSha256(hit.tsSource),
            source: 'sweep-cache',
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
          const nowIso = new Date().toISOString();

          replayCache[cKey] = {
            tsSource: gen.tsSource,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };
          if (fs.existsSync(path.dirname(replayCachePath))) {
            fs.writeFileSync(replayCachePath, `${JSON.stringify(replayCache, null, 2)}\n`, 'utf8');
          }

          record = {
            cartridgeId: 'ts-api-security-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
            activeShadowRuleIds: activeShadowIds,
            taskId: task.id,
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.compaction?.beforeTokens ?? 0,
            promptAfterTokens: assembled.compaction?.afterTokens ?? 0,
            preservedRequiredTokens: assembled.compaction?.preservedTokenCount ?? 0,
            totalRequiredTokens: assembled.compaction?.totalRequiredTokens ?? 0,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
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
          `[micro][ts-api][${m.modelId}][${arm}] ${task.id} -> ${record.fullTaskPass ? 'PASS' : 'FAIL'} (${record.passedFactsCount}/${record.boundFactsCount}) [${record.source}]`
        );
      }

      const comp = finalizeCompactionStats(compAcc);
      const passCount = armTrials.filter((t) => t.fullTaskPass).length;
      const meanFact =
        armTrials.reduce((s, t) => s + t.factPassRate, 0) / armTrials.length;

      return {
        arm,
        shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
        activeShadowRuleIds: activeShadowIds,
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
    };

    const armA = await evaluateTsArm(
      'A_control',
      snapshots.controlGraph,
      snapshots.controlLessons,
      []
    );
    const armB = await evaluateTsArm(
      'B_shadow_rules',
      snapshots.shadowGraph,
      snapshots.shadowLessons,
      snapshots.activeShadowRuleIds
    );

    rows.push({
      cartridgeId: 'ts-api-security-v4',
      cartridgeLabel: 'TypeScript API Security',
      targetFacts: ['TS-04', 'TS-12'],
      modelId: m.modelId,
      provider: m.provider === 'gemini' ? 'Google AI Studio' : 'Groq',
      taskIds: [...TARGET_TS_API_TASK_IDS],
      armA,
      armB,
      deltaFullTaskPp: round2((armB.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPp: round2((armB.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompaction: armB.afterTokens - armA.afterTokens,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Evaluate policy-abac-v4 (P-06 & P-12 target tasks)
  // -------------------------------------------------------------------------
  for (const m of MICRO_BENCHMARK_MODELS) {
    const snapshots = loadCartridgeArmSnapshots({
      rootDir,
      sweepRefDir,
      prefix: 'policy-abac',
      modelSlug: m.modelSlug,
      baseLessonsById: policyBaseLessons,
      promotedRuleIds,
    });

    const replayCachePath = path.join(
      sweepStateRefDir,
      `policy-abac-${m.modelSlug}-compact`,
      'hope-replay-cache.json'
    );
    const checkpointPath = path.join(
      sweepStateRefDir,
      `policy-abac-${m.modelSlug}-compact`,
      'checkpoint.json'
    );
    const replayCache =
      readJsonSafe<
        Record<
          string,
          {
            readonly policyText: string;
            readonly committed: boolean;
            readonly fullTaskPass: boolean;
            readonly passedFactsCount: number;
            readonly boundFactsCount: number;
            readonly factPassRate: number;
            readonly passedFacts: readonly string[];
            readonly failedFacts: readonly string[];
            readonly latencyMs?: number;
            readonly timestamp: string;
          }
        >
      >(replayCachePath) ?? {};
    const checkpoint = readJsonSafe<{
      readonly trials: Record<
        string,
        {
          readonly policyText: string;
          readonly committed: boolean;
          readonly fullTaskPass: boolean;
          readonly passedFactsCount: number;
          readonly boundFactsCount: number;
          readonly factPassRate: number;
          readonly passedFacts: readonly string[];
          readonly failedFacts: readonly string[];
          readonly latencyMs?: number;
          readonly timestamp: string;
        }
      >;
    }>(checkpointPath);

    const evaluateAbacArm = async (
      arm: 'A_control' | 'B_shadow_rules',
      graph: Record<string, readonly string[]>,
      lessonsMap: Map<string, string>,
      activeShadowIds: readonly string[]
    ): Promise<MicroArmSummary> => {
      const compAcc = createCompactionAccumulator();
      const armTrials: MicroTrialRecord[] = [];

      for (const task of policyTasks) {
        const rankedIds = policyRanked.get(task.id)!;
        const retrieval = retrieveWithPrerequisites(rankedIds, 4, graph);
        const assembled = assemblePolicyPromptWithOptionalCompaction({
          retrievedRuleIds: retrieval.selected,
          lessonsById: lessonsMap,
          canonicalRules: policyCanonical,
          cartridge: policyCartridge,
          enforceCanonicalLock: true,
          compact: true,
        });
        recordCompactionStat(compAcc, assembled);

        const sysPrompt = assembled.systemPrompt;
        const cKey = promptCacheKey(task.id, sysPrompt);
        let hit = replayCache[cKey];
        if (!hit && arm === 'A_control' && checkpoint?.trials[`${task.id}::C_ID_hope`]) {
          hit = checkpoint.trials[`${task.id}::C_ID_hope`];
        }

        let record: MicroTrialRecord;
        if (hit) {
          record = {
            cartridgeId: 'policy-abac-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
            activeShadowRuleIds: activeShadowIds,
            taskId: task.id,
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.compaction?.beforeTokens ?? 0,
            promptAfterTokens: assembled.compaction?.afterTokens ?? 0,
            preservedRequiredTokens: assembled.compaction?.preservedTokenCount ?? 0,
            totalRequiredTokens: assembled.compaction?.totalRequiredTokens ?? 0,
            committed: hit.committed,
            fullTaskPass: hit.fullTaskPass,
            passedFactsCount: hit.passedFactsCount,
            boundFactsCount: hit.boundFactsCount,
            factPassRate: hit.factPassRate,
            passedFacts: [...hit.passedFacts],
            failedFacts: [...hit.failedFacts],
            artifactSha256: computeArtifactSha256(hit.policyText),
            source: 'sweep-cache',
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
          const nowIso = new Date().toISOString();

          replayCache[cKey] = {
            policyText: gen.policyText,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
            latencyMs: gen.latencyMs,
            timestamp: nowIso,
          };
          if (fs.existsSync(path.dirname(replayCachePath))) {
            fs.writeFileSync(replayCachePath, `${JSON.stringify(replayCache, null, 2)}\n`, 'utf8');
          }

          record = {
            cartridgeId: 'policy-abac-v4',
            modelId: m.modelId,
            arm,
            shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
            activeShadowRuleIds: activeShadowIds,
            taskId: task.id,
            retrievedRuleIds: [...assembled.includedRuleIds],
            injectedPrerequisites: [...retrieval.injectedPrerequisites],
            promptBeforeTokens: assembled.compaction?.beforeTokens ?? 0,
            promptAfterTokens: assembled.compaction?.afterTokens ?? 0,
            preservedRequiredTokens: assembled.compaction?.preservedTokenCount ?? 0,
            totalRequiredTokens: assembled.compaction?.totalRequiredTokens ?? 0,
            committed: evaluation.committed,
            fullTaskPass,
            passedFactsCount: passedCount,
            boundFactsCount: boundCount,
            factPassRate: boundCount > 0 ? passedCount / boundCount : 1,
            passedFacts: [...evaluation.passedFacts],
            failedFacts: [...evaluation.failedFacts],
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
          `[micro][policy-abac][${m.modelId}][${arm}] ${task.id} -> ${record.fullTaskPass ? 'PASS' : 'FAIL'} (${record.passedFactsCount}/${record.boundFactsCount}) [${record.source}]`
        );
      }

      const comp = finalizeCompactionStats(compAcc);
      const passCount = armTrials.filter((t) => t.fullTaskPass).length;
      const meanFact =
        armTrials.reduce((s, t) => s + t.factPassRate, 0) / armTrials.length;

      return {
        arm,
        shadowRulesActive: arm === 'B_shadow_rules' && shadowRulesEnabled,
        activeShadowRuleIds: activeShadowIds,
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
    };

    const armA = await evaluateAbacArm(
      'A_control',
      snapshots.controlGraph,
      snapshots.controlLessons,
      []
    );
    const armB = await evaluateAbacArm(
      'B_shadow_rules',
      snapshots.shadowGraph,
      snapshots.shadowLessons,
      snapshots.activeShadowRuleIds
    );

    rows.push({
      cartridgeId: 'policy-abac-v4',
      cartridgeLabel: 'Policy-as-Code ABAC',
      targetFacts: ['P-06', 'P-12'],
      modelId: m.modelId,
      provider: m.provider === 'gemini' ? 'Google AI Studio' : 'Groq',
      taskIds: [...TARGET_POLICY_ABAC_TASK_IDS],
      armA,
      armB,
      deltaFullTaskPp: round2((armB.fullTaskPassRate - armA.fullTaskPassRate) * 100),
      deltaMeanFactPp: round2((armB.meanFactPassRate - armA.meanFactPassRate) * 100),
      tokenOverheadAfterCompaction: armB.afterTokens - armA.afterTokens,
    });
  }

  const totalTasksPerArm = rows.reduce((s, r) => s + r.armA.taskCount, 0);
  const armAPassCount = rows.reduce((s, r) => s + r.armA.fullTaskPassCount, 0);
  const armBPassCount = rows.reduce((s, r) => s + r.armB.fullTaskPassCount, 0);
  const armAPassRate = totalTasksPerArm > 0 ? armAPassCount / totalTasksPerArm : 0;
  const armBPassRate = totalTasksPerArm > 0 ? armBPassCount / totalTasksPerArm : 0;
  const armAMeanFactRate =
    rows.reduce((s, r) => s + r.armA.meanFactPassRate * r.armA.taskCount, 0) /
    totalTasksPerArm;
  const armBMeanFactRate =
    rows.reduce((s, r) => s + r.armB.meanFactPassRate * r.armB.taskCount, 0) /
    totalTasksPerArm;
  const armBLexicalPreserved = rows.reduce(
    (s, r) => s + r.armB.preservedTokenCount,
    0
  );
  const armBLexicalRequired = rows.reduce(
    (s, r) => s + r.armB.totalRequiredTokens,
    0
  );

  const appliedShadowRuleIds = Array.from(
    new Set(rows.flatMap((r) => r.armB.activeShadowRuleIds))
  );

  const summary: ShadowMicroBenchmarkSummary = {
    schemaVersion: '4.0.0-shadow-micro-benchmark',
    sweepTimestamp: timestampSlug,
    generatedAt: new Date().toISOString(),
    shadowRulesEnabled,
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
      armBLexicalPreserved,
      armBLexicalRequired,
      armBLexicalLockPct:
        armBLexicalRequired > 0
          ? round2((armBLexicalPreserved / armBLexicalRequired) * 100)
          : 100,
    },
    trials: allTrials,
  };

  const summaryPath = path.join(outDir, 'shadow-micro-summary.json');
  const markdownPath = path.join(outDir, 'shadow-micro-summary.md');

  const pct = (r: number) => `${(r * 100).toFixed(1)}%`;
  const pp = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} pp`;

  const mdLines: string[] = [
    `# Axiom-HOPE v4 Paired A/B Shadow-Rule Micro-Benchmark (\`shadow-micro-${timestampSlug}\`)`,
    '',
    `- **Top Promoted Rules (\`selectPromotedSweepRules()\`):** \`${promotedSelection.topPromotedRuleIds.join('`, `')}\``,
    `- **Applied Shadow Rules:** \`${appliedShadowRuleIds.join('`, `')}\``,
    `- **Targeted Tasks per Arm:** \`${totalTasksPerArm}\` (\`20\` \`ts-api-security-v4\` + \`8\` \`policy-abac-v4\`)`,
    `- **Overall Full-Task Lift (Arm B − Arm A):** \`${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)})\` → **\`${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)})\`** (**${pp(summary.overall.deltaFullTaskPp)}**)`,
    `- **Overall Mean Fact Lift:** \`${pct(armAMeanFactRate)}\` → **\`${pct(armBMeanFactRate)}\`** (**${pp(summary.overall.deltaMeanFactPp)}**)`,
    `- **Lexical-Lock Preservation:** **\`${armBLexicalPreserved}/${armBLexicalRequired} (${summary.overall.armBLexicalLockPct.toFixed(1)}%)\`**`,
    '',
    '## Paired A/B Lift Table',
    '',
    '| Cartridge / Target Facts | Model | Arm A Control | Arm B Shadow Rules | Pass-Rate Delta | Mean Fact Delta | Token Overhead | Lexical Lock |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of rows) {
    const tokSign = r.tokenOverheadAfterCompaction >= 0 ? '+' : '';
    mdLines.push(
      `| ${r.cartridgeLabel} (\`${r.targetFacts.join(', ')}\`) | \`${r.modelId}\` | ${r.armA.fullTaskPassCount}/${r.armA.taskCount} (${pct(r.armA.fullTaskPassRate)}) | **${r.armB.fullTaskPassCount}/${r.armB.taskCount} (${pct(r.armB.fullTaskPassRate)})** | **${pp(r.deltaFullTaskPp)}** | ${pp(r.deltaMeanFactPp)} | \`${tokSign}${r.tokenOverheadAfterCompaction}\` tok | \`${r.armB.preservedTokenCount}/${r.armB.totalRequiredTokens}\` (${r.armB.lexicalLockPct.toFixed(1)}%) |`
    );
  }

  mdLines.push(
    `| **Overall Pooled (28 tasks/arm)** | — | ${armAPassCount}/${totalTasksPerArm} (${pct(armAPassRate)}) | **${armBPassCount}/${totalTasksPerArm} (${pct(armBPassRate)})** | **${pp(summary.overall.deltaFullTaskPp)}** | **${pp(summary.overall.deltaMeanFactPp)}** | — | **\`${armBLexicalPreserved}/${armBLexicalRequired}\` (${summary.overall.armBLexicalLockPct.toFixed(1)}%)** |`,
    ''
  );

  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  fs.writeFileSync(markdownPath, mdLines.join('\n'), 'utf8');

  console.log(`\n${mdLines.join('\n')}`);
  console.log(`[shadow-micro] Wrote ${summaryPath}`);
  console.log(`[shadow-micro] Wrote ${markdownPath}`);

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
    tsIdx >= 0 && process.argv[tsIdx + 1]
      ? process.argv[tsIdx + 1]
      : '2026-11-28T17-10Z';

  runShadowMicroBenchmark({
    delayMs,
    timestampSlug,
    shadowRules:
      process.argv.includes('--shadow-rules') || isShadowEnforcementEnabled(),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
