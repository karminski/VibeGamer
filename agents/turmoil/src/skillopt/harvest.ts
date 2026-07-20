import fs from "node:fs";
import path from "node:path";
import type { GameLogRow } from "../memory/gameLog.js";
import type { Hypothesis } from "../memory/hypothesisStore.js";
import type { Tip } from "../memory/tipStore.js";

export type HarvestKind =
  | "rejected"
  | "inconclusive"
  | "abandoned"
  | "tip_negative"
  | "success";

export interface HarvestTrajectory {
  kind: HarvestKind;
  gameIndex?: number;
  seed?: string;
  hypothesisId?: string;
  tipId?: string;
  summary: string;
  profit?: number | null;
}

export interface HarvestBatch {
  sessionDir: string;
  gameCount: number;
  lastGameIndex: number;
  failures: HarvestTrajectory[];
  successes: HarvestTrajectory[];
  validatedHypotheses: Hypothesis[];
  activeTips: Tip[];
  /** Mean validation delta for validated hyps (selection proxy). */
  selectionProxy: number | null;
  hiddenMeanProfit: number | null;
}

export interface HarvestOptions {
  /** Prefer failures only (SkillOpt failure_only). */
  failureOnly?: boolean;
  /** Cap trajectories kept after ranking. */
  batchSize?: number;
}

/**
 * Mine cross-game failure/success patterns from a memory session (offline).
 */
export function harvestSession(
  sessionDir: string,
  options: HarvestOptions = {},
): HarvestBatch {
  const failureOnly = options.failureOnly ?? true;
  const batchSize = Math.max(1, options.batchSize ?? 40);

  const games = readJsonl<GameLogRow>(path.join(sessionDir, "games.jsonl"));
  const hypotheses = readHypotheses(sessionDir);
  const tips = readTips(sessionDir);
  const hiddenMean = readHiddenMean(sessionDir);

  const failures: HarvestTrajectory[] = [];
  const successes: HarvestTrajectory[] = [];

  for (const h of hypotheses) {
    if (h.status === "rejected") {
      failures.push({
        kind: "rejected",
        seed: h.validation?.seed,
        hypothesisId: h.id,
        summary: `rejected: ${h.claim} (${h.validation?.reason ?? "no_reason"})`,
        profit: h.validation?.retestProfit ?? null,
      });
    } else if (h.status === "inconclusive") {
      failures.push({
        kind: "inconclusive",
        seed: h.validation?.seed,
        hypothesisId: h.id,
        summary: `inconclusive: ${h.claim} (${h.validation?.reason ?? "no_reason"})`,
      });
    } else if (h.status === "validated") {
      successes.push({
        kind: "success",
        seed: h.validation?.seed,
        hypothesisId: h.id,
        summary: `validated Δ=${h.validation?.delta ?? "?"}: ${h.claim}`,
        profit: h.validation?.retestProfit ?? null,
      });
    }
  }

  for (const tip of tips) {
    if (tip.status === "shadow" || tip.status === "rejected") {
      failures.push({
        kind: "tip_negative",
        tipId: tip.id,
        summary: `tip_negative: ${tip.title} — ${tip.tip}`,
      });
    }
  }

  for (const g of games) {
    if (g.stopReason === "abandoned" || g.mode === "explore") {
      if (g.stopReason === "abandoned") {
        failures.push({
          kind: "abandoned",
          gameIndex: g.gameIndex,
          seed: g.seed,
          summary: `abandoned game#${g.gameIndex} seed=${g.seed} profit=${g.profit ?? "?"}`,
          profit: g.profit,
        });
      }
    }
  }

  // Prefer recent + diverse kinds.
  const rankedFailures = rankTrajectories(failures).slice(0, batchSize);
  const rankedSuccesses = failureOnly
    ? []
    : rankTrajectories(successes).slice(0, Math.ceil(batchSize / 2));

  const validated = hypotheses.filter((h) => h.status === "validated");
  const deltas = validated
    .map((h) => h.validation?.delta)
    .filter((d): d is number => typeof d === "number" && Number.isFinite(d));
  const selectionProxy =
    deltas.length > 0
      ? deltas.reduce((a, b) => a + b, 0) / deltas.length
      : null;

  const lastGameIndex =
    games.length > 0 ? games[games.length - 1]!.gameIndex : 0;

  return {
    sessionDir,
    gameCount: games.length,
    lastGameIndex,
    failures: rankedFailures,
    successes: rankedSuccesses,
    validatedHypotheses: validated,
    activeTips: tips.filter(
      (t) => t.status === "active" || t.status === "contextual",
    ),
    selectionProxy,
    hiddenMeanProfit: hiddenMean,
  };
}

export interface TriggerDecision {
  shouldOptimize: boolean;
  reason: string;
  failureCount: number;
  gamesSinceOptimize: number;
}

export function shouldTriggerOptimize(opts: {
  harvest: HarvestBatch;
  lastOptimizeGameIndex: number;
  triggerGames: number;
  minFailures: number;
}): TriggerDecision {
  const failureCount = opts.harvest.failures.length;
  const gamesSince =
    opts.harvest.lastGameIndex - opts.lastOptimizeGameIndex;
  if (failureCount < opts.minFailures) {
    return {
      shouldOptimize: false,
      reason: `failures=${failureCount} < min=${opts.minFailures}`,
      failureCount,
      gamesSinceOptimize: gamesSince,
    };
  }
  if (opts.triggerGames > 0 && gamesSince < opts.triggerGames) {
    // Allow first bootstrap when no skill exists yet and enough failures.
    if (opts.lastOptimizeGameIndex <= 0 && failureCount >= opts.minFailures) {
      return {
        shouldOptimize: true,
        reason: `bootstrap failures=${failureCount}`,
        failureCount,
        gamesSinceOptimize: gamesSince,
      };
    }
    return {
      shouldOptimize: false,
      reason: `gamesSince=${gamesSince} < trigger=${opts.triggerGames}`,
      failureCount,
      gamesSinceOptimize: gamesSince,
    };
  }
  return {
    shouldOptimize: true,
    reason: `gamesSince=${gamesSince} failures=${failureCount}`,
    failureCount,
    gamesSinceOptimize: gamesSince,
  };
}

/** Split trajectories into minibatches of size M (SkillOpt). */
export function splitMinibatches<T>(items: T[], minibatchSize: number): T[][] {
  const m = Math.max(1, minibatchSize);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += m) {
    out.push(items.slice(i, i + m));
  }
  return out;
}

function rankTrajectories(items: HarvestTrajectory[]): HarvestTrajectory[] {
  const weight: Record<HarvestKind, number> = {
    rejected: 5,
    tip_negative: 4,
    inconclusive: 3,
    abandoned: 2,
    success: 1,
  };
  return [...items].sort((a, b) => {
    const dw = weight[b.kind] - weight[a.kind];
    if (dw !== 0) return dw;
    return (b.gameIndex ?? 0) - (a.gameIndex ?? 0);
  });
}

function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const out: T[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // ignore
    }
  }
  return out;
}

function readHypotheses(sessionDir: string): Hypothesis[] {
  const p = path.join(sessionDir, "hypotheses.json");
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as {
      hypotheses?: Hypothesis[];
    };
    return Array.isArray(parsed.hypotheses) ? parsed.hypotheses : [];
  } catch {
    return [];
  }
}

function readTips(sessionDir: string): Tip[] {
  const p = path.join(sessionDir, "tips.json");
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { tips?: Tip[] };
    return Array.isArray(parsed.tips) ? parsed.tips : [];
  } catch {
    return [];
  }
}

function readHiddenMean(sessionDir: string): number | null {
  const p = path.join(sessionDir, "hidden-eval-summary.json");
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as {
      meanProfit?: number | null;
    };
    return typeof parsed.meanProfit === "number" ? parsed.meanProfit : null;
  } catch {
    return null;
  }
}
