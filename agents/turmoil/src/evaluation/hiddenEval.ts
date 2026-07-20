import fs from "node:fs";
import path from "node:path";
import type { SeedRegistry } from "../memory/seedRegistry.js";

/**
 * Host-only hidden evaluation ledger.
 * Results must never be injected into the agent prompt (EdgeBench outer-loop discipline).
 */

export interface HiddenEvalRow {
  ts: string;
  gameId: string;
  gameIndex: number;
  seed: string;
  profit: number | null;
  stopReason: string;
  runId: string;
  runDir: string;
  /** Hypothesis ids injected for this playbook-only run. */
  hypothesisIdsInjected: string[];
  tipIdsInjected: string[];
  /** True when session is --seed refinement (metrics are non-generalization). */
  nonGeneralization: boolean;
}

export interface HiddenEvalSummary {
  count: number;
  meanProfit: number | null;
  peakProfit: number | null;
  latestProfit: number | null;
  seedsEvaluated: string[];
  /** Per-hypothesis support: +1 when profit >= session hidden mean, else -1. */
  hypothesisStability: Record<string, number>;
}

export class HiddenEvalStore {
  readonly filePath: string;
  readonly summaryPath: string;

  constructor(memoryDir: string) {
    this.filePath = path.join(memoryDir, "hidden-evals.jsonl");
    this.summaryPath = path.join(memoryDir, "hidden-eval-summary.json");
  }

  append(row: HiddenEvalRow): void {
    fs.appendFileSync(this.filePath, `${JSON.stringify(row)}\n`, "utf8");
  }

  read(): HiddenEvalRow[] {
    if (!fs.existsSync(this.filePath)) return [];
    const out: HiddenEvalRow[] = [];
    for (const line of fs.readFileSync(this.filePath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as HiddenEvalRow);
      } catch {
        // ignore partial lines
      }
    }
    return out;
  }

  /**
   * Whether a host-only hidden eval should run now.
   * Skipped in --seed refinement (non-generalization) or when no hidden seeds.
   */
  shouldRun(opts: {
    registry: SeedRegistry;
    gamesPlayed: number;
    everyN: number;
    nonGeneralization: boolean;
    enabled: boolean;
  }): boolean {
    if (!opts.enabled) return false;
    if (opts.nonGeneralization) return false;
    if (!opts.registry.hasHiddenSeeds()) return false;
    if (opts.everyN <= 0) return false;
    // Run after everyN learning games (explore/validate/tip), starting at everyN.
    return opts.gamesPlayed > 0 && opts.gamesPlayed % opts.everyN === 0;
  }

  nextSeed(registry: SeedRegistry): string | null {
    return registry.peekNextHidden();
  }

  summarize(rows?: HiddenEvalRow[]): HiddenEvalSummary {
    const all = (rows ?? this.read()).filter((row) => !row.nonGeneralization);
    const profits = all
      .map((row) => row.profit)
      .filter((p): p is number => typeof p === "number" && Number.isFinite(p));
    const mean =
      profits.length > 0
        ? profits.reduce((a, b) => a + b, 0) / profits.length
        : null;
    const peak = profits.length > 0 ? Math.max(...profits) : null;
    const latest = profits.length > 0 ? profits[profits.length - 1]! : null;
    const hypothesisStability: Record<string, number> = {};
    if (mean != null) {
      for (const row of all) {
        if (typeof row.profit !== "number") continue;
        const delta = row.profit >= mean ? 1 : -1;
        for (const id of row.hypothesisIdsInjected) {
          hypothesisStability[id] = (hypothesisStability[id] ?? 0) + delta;
        }
      }
    }
    return {
      count: all.length,
      meanProfit: mean,
      peakProfit: peak,
      latestProfit: latest,
      seedsEvaluated: [...new Set(all.map((row) => row.seed))],
      hypothesisStability,
    };
  }

  writeSummary(summary?: HiddenEvalSummary): HiddenEvalSummary {
    const value = summary ?? this.summarize();
    const dir = path.dirname(this.summaryPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      this.summaryPath,
      JSON.stringify(value, null, 2),
      "utf8",
    );
    return value;
  }
}
