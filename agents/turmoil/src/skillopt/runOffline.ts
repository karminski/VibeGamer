import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SkillArtifactStore } from "../memory/skillArtifact.js";
import { evaluateSelectionGate, scoreCandidate } from "./gate.js";
import {
  harvestSession,
  shouldTriggerOptimize,
  splitMinibatches,
  type HarvestBatch,
} from "./harvest.js";
import { mergeReflectResults, reflectMinibatch } from "./reflect.js";

export interface SkillOptOfflineConfig {
  triggerGames: number;
  minFailures: number;
  batchSize: number;
  minibatchSize: number;
  editBudget: number;
  maxChars: number;
  hiddenRegressionMax: number;
  failureOnly: boolean;
  /** Force run even if trigger thresholds not met. */
  force?: boolean;
  dryRun?: boolean;
}

export interface SkillOptOfflineResult {
  skipped: boolean;
  reason: string;
  harvest: HarvestBatch;
  trigger: ReturnType<typeof shouldTriggerOptimize>;
  promoted: boolean;
  version: number | null;
  gateReason?: string;
  bestPath?: string;
  reportPath: string;
}

/**
 * One offline SkillOpt step on a memory session directory.
 * Safe without game UI: harvest + dry reflect + selection gate.
 */
export function runSkillOptOffline(
  sessionDir: string,
  cfg: SkillOptOfflineConfig,
): SkillOptOfflineResult {
  const store = new SkillArtifactStore(sessionDir);
  const harvest = harvestSession(sessionDir, {
    failureOnly: cfg.failureOnly,
    batchSize: cfg.batchSize,
  });
  const manifest = store.loadManifest();
  const trigger = shouldTriggerOptimize({
    harvest,
    lastOptimizeGameIndex: manifest.lastOptimizeGameIndex,
    triggerGames: cfg.triggerGames,
    minFailures: cfg.minFailures,
  });

  const reportDir = path.join(sessionDir, "skills", "offline-runs");
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(reportDir, `${stamp}.json`);

  if (!cfg.force && !trigger.shouldOptimize) {
    const result: SkillOptOfflineResult = {
      skipped: true,
      reason: trigger.reason,
      harvest,
      trigger,
      promoted: false,
      version: null,
      reportPath,
    };
    fs.writeFileSync(reportPath, JSON.stringify(result, null, 2), "utf8");
    return result;
  }

  const current = store.readBest() ?? "";
  const rejectedText = store.rejectedDigestText();
  const failBatches = splitMinibatches(harvest.failures, cfg.minibatchSize);
  const succBatches = cfg.failureOnly
    ? []
    : splitMinibatches(harvest.successes, cfg.minibatchSize);

  const reflects = [];
  const n = Math.max(failBatches.length, 1);
  for (let i = 0; i < n; i++) {
    const failures = failBatches[i] ?? [];
    const successes = succBatches[i] ?? [];
    if (failures.length === 0 && successes.length === 0 && i > 0) break;
    reflects.push(
      reflectMinibatch({
        currentSkill: current,
        failures: failures.length > 0 ? failures : harvest.failures.slice(0, cfg.minibatchSize),
        successes,
        validated: harvest.validatedHypotheses,
        activeTips: harvest.activeTips,
        rejectedBufferText: rejectedText,
        editBudget: cfg.editBudget,
        maxChars: cfg.maxChars,
        dryRun: cfg.dryRun ?? true,
      }),
    );
  }

  const merged = mergeReflectResults(reflects, cfg.editBudget, cfg.maxChars);
  const antiCount = (merged.content.match(/## Anti-patterns/g) || []).length > 0
    ? harvest.failures.length
    : 0;

  const baselineMeta = store.bestMeta();
  const baseline = {
    selectionScore: baselineMeta?.selectionScore ?? null,
    hiddenScore: baselineMeta?.hiddenScore ?? harvest.hiddenMeanProfit,
  };
  const candidateScores = scoreCandidate({
    harvestSelectionProxy: harvest.selectionProxy,
    harvestHiddenMean: harvest.hiddenMeanProfit,
    editCount: merged.edits.length,
    antiPatternCount: antiCount,
  });

  // Bootstrap: no best yet → candidate uses harvest proxy as-is.
  if (baseline.selectionScore == null && candidateScores.selectionScore == null) {
    candidateScores.selectionScore = 0;
  }

  const gate = evaluateSelectionGate(baseline, candidateScores, {
    hiddenRegressionMax: cfg.hiddenRegressionMax,
    allowBootstrap: baselineMeta == null,
  });

  const parentVersion = baselineMeta?.version ?? null;
  const digest = crypto
    .createHash("sha256")
    .update(merged.edits.map((e) => e.target).join("|"), "utf8")
    .digest("hex");

  const candidate = store.writeCandidate({
    content: merged.content,
    parentVersion,
    edits: merged.edits,
    selectionScore: candidateScores.selectionScore,
    hiddenScore: candidateScores.hiddenScore,
    rejectedEditDigest: digest,
    note: gate.accept ? "gate_accept" : `gate_reject:${gate.reason}`,
  });

  let promoted = false;
  if (gate.accept) {
    store.promote(candidate.version);
    promoted = true;
  } else {
    store.pushRejected({
      digest,
      summary: merged.edits.map((e) => e.target).join(", ") || "empty_edits",
      selectionScore: baseline.selectionScore,
      candidateScore: candidateScores.selectionScore,
      reason: gate.reason,
    });
  }

  store.markOptimized(harvest.lastGameIndex);

  const result: SkillOptOfflineResult = {
    skipped: false,
    reason: trigger.reason,
    harvest: {
      ...harvest,
      // Shrink report payload
      validatedHypotheses: [],
      activeTips: [],
    },
    trigger,
    promoted,
    version: candidate.version,
    gateReason: gate.reason,
    bestPath: promoted ? store.bestPath : undefined,
    reportPath,
  };

  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        ...result,
        edits: merged.edits,
        protectedLessons: merged.protectedLessons,
        charCount: merged.content.length,
        gate,
        dryRun: cfg.dryRun ?? true,
      },
      null,
      2,
    ),
    "utf8",
  );
  return result;
}
