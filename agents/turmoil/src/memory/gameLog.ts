import fs from "node:fs";
import path from "node:path";

export type GameMode =
  | "explore"
  | "validate"
  | "cross_seed_confirm"
  | "tip_validate"
  | "hidden_eval";

export interface GameLogRow {
  ts: string;
  /** 1-based session game index. */
  gameIndex: number;
  gameId: string;
  mode: GameMode;
  seed: string;
  area?: string;
  profit: number | null;
  stopReason: string;
  runId: string;
  runDir: string;
  hypothesisIdsInjected: string[];
  activeCandidateId?: string | null;
  tipIdsInjected?: string[];
  tipBatchId?: string;
  tipRun?: "A" | "B" | "C";
  sourceSeed?: string;
  /** True when this explore/tip_validate game ran under --seed refinement. */
  fixedSeedRefinement?: boolean;
  /** True when metrics from this game must not count toward generalization. */
  nonGeneralization?: boolean;
  /** Seed role at record time (train / selection / hidden). */
  seedRole?: "train" | "selection" | "hidden" | "unknown";
  /** WAL validate attempt id (same-seed validate / policy retry). */
  validationAttemptId?: string | null;
  validationAttemptKind?: "initial" | "policy_retry" | null;
}

export type IterationEventType =
  | "review_proposed"
  | "review_none"
  | "anticheat_pass"
  | "anticheat_fail"
  | "validate_started"
  | "hypothesis_accepted"
  | "hypothesis_rejected"
  | "hypothesis_inconclusive"
  | "hypothesis_abandoned"
  | "hypothesis_retry_scheduled"
  | "hypothesis_retry_exhausted"
  | "retry_reviewed"
  | "retry_declined"
  | "hypothesis_provisionally_accepted"
  | "cross_seed_confirm_started"
  | "hypothesis_cross_seed_confirmed"
  | "cross_seed_confirm_inconclusive"
  | "validation_skipped_no_headroom"
  | "validation_skipped_lifetime_cap"
  | "hypothesis_backlogged"
  | "hypothesis_revised"
  | "hypothesis_duplicate"
  | "review_batch_proposed"
  | "candidate_queued"
  | "review_item_dropped"
  | "boot_failed"
  | "game_recorded"
  | "game_abandoned"
  | "review_incomplete"
  | "validation_incomplete"
  | "validation_attempt_requeued"
  | "validation_attempt_incomplete"
  | "validation_attempt_committed"
  | "tip_bundle_planned"
  | "tip_deferred_for_hypothesis"
  | "tip_validation_started"
  | "tip_validation_settled"
  | "tip_validation_uncertain"
  | "memory_snapshot_recovered"
  | "seed_mode_started"
  | "hidden_eval_started"
  | "hidden_eval_settled"
  | "hidden_eval_skipped"
  | "budget_exhausted"
  | "learning_curve_exported"
  | "memory_audit";

export interface IterationEvent {
  ts: string;
  type: IterationEventType;
  gameId?: string;
  hypothesisId?: string;
  [key: string]: unknown;
}

export class GameLog {
  readonly gamesPath: string;
  readonly iterationsPath: string;
  readonly memoryDir: string;

  constructor(memoryDir: string) {
    this.memoryDir = memoryDir;
    fs.mkdirSync(memoryDir, { recursive: true });
    this.gamesPath = path.join(memoryDir, "games.jsonl");
    this.iterationsPath = path.join(memoryDir, "iterations.jsonl");
  }

  /** Next 1-based session game index (existing rows + 1). */
  nextGameIndex(): number {
    return this.countGames() + 1;
  }

  countGames(): number {
    return this.readGames().length;
  }

  readGames(): GameLogRow[] {
    if (!fs.existsSync(this.gamesPath)) return [];
    const lines = fs
      .readFileSync(this.gamesPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    return lines.map((line, offset) => {
      const parsed = JSON.parse(line) as Partial<GameLogRow>;
      return {
        ...(parsed as GameLogRow),
        gameIndex:
          typeof parsed.gameIndex === "number" &&
          Number.isFinite(parsed.gameIndex) &&
          parsed.gameIndex > 0
            ? parsed.gameIndex
            : offset + 1,
      };
    });
  }

  appendGame(row: Omit<GameLogRow, "gameIndex"> & { gameIndex?: number }): GameLogRow {
    const full: GameLogRow = {
      ...row,
      gameIndex: row.gameIndex ?? this.nextGameIndex(),
    };
    fs.appendFileSync(this.gamesPath, JSON.stringify(full) + "\n", "utf8");
    return full;
  }

  appendIteration(event: IterationEvent): void {
    const row = { ...event, ts: event.ts || new Date().toISOString() };
    fs.appendFileSync(this.iterationsPath, JSON.stringify(row) + "\n", "utf8");
  }
}

export function extractProfit(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  if (!values) return null;
  const profit = values.profit;
  if (typeof profit === "number" && Number.isFinite(profit)) return profit;
  const excerpt = values.excerpt;
  if (excerpt && typeof excerpt === "object") {
    const p = (excerpt as { profit?: unknown }).profit;
    if (typeof p === "number" && Number.isFinite(p)) return p;
  }
  return null;
}

export function extractSeed(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  if (!values) return null;
  const canonical = canonicalSeed(values.seedText);
  if (canonical) return canonical;
  const seed = canonicalSeed(values.seed);
  if (seed) return seed;
  const legacy = reconstructLegacySeed(values.seed);
  if (legacy) return legacy.seed;
  return null;
}

export function canonicalSeed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const seed = value.trim();
  return /^\d{10}$/.test(seed) ? seed : null;
}

export function reconstructLegacySeed(
  value: unknown,
): { seed: string; seedReconstructed: true } | null {
  const raw =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : "";
  if (!/^\d{1,9}$/.test(raw)) return null;
  return { seed: raw.padStart(10, "0"), seedReconstructed: true };
}

export function extractArea(state: unknown): string | undefined {
  if (!state || typeof state !== "object") return undefined;
  const values = (state as { values?: Record<string, unknown> }).values;
  const area = values?.selectedArea;
  return typeof area === "string" ? area : undefined;
}

export function extractReviewTerrain(state: unknown): unknown {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  if (!values) return null;
  const reviewTerrain = values.reviewTerrain;
  return reviewTerrain && typeof reviewTerrain === "object" ? reviewTerrain : null;
}

/** Summarize historical seeds in a session relative to a requested refinement seed. */
export function summarizeSessionSeeds(
  games: Array<{ seed?: string }>,
  requestedSeed: string,
): {
  distinctSeeds: string[];
  otherSeeds: string[];
  matchingGameCount: number;
  otherGameCount: number;
} {
  const counts = new Map<string, number>();
  for (const game of games) {
    const seed = canonicalSeed(game.seed);
    if (!seed) continue;
    counts.set(seed, (counts.get(seed) ?? 0) + 1);
  }
  const distinctSeeds = [...counts.keys()].sort();
  const otherSeeds = distinctSeeds.filter((seed) => seed !== requestedSeed);
  return {
    distinctSeeds,
    otherSeeds,
    matchingGameCount: counts.get(requestedSeed) ?? 0,
    otherGameCount: otherSeeds.reduce(
      (sum, seed) => sum + (counts.get(seed) ?? 0),
      0,
    ),
  };
}
