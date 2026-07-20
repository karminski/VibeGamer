import fs from "node:fs";
import path from "node:path";
import type { HiddenEvalSummary } from "../evaluation/hiddenEval.js";
import type { GameLogRow } from "../memory/gameLog.js";
import type { Hypothesis } from "../memory/hypothesisStore.js";

export interface LearningCurvePoint {
  ts: string;
  gameIndex: number;
  mode: string;
  seed: string;
  profit: number | null;
  /** Best-so-far train/explore profit through this game. */
  sPeakTrain: number | null;
  /** Best-so-far hidden mean (host-only). */
  sPeakHiddenMean: number | null;
  hiddenMeanProfit: number | null;
  hiddenCount: number;
  validatedCount: number;
  tipActiveCount: number;
  selectionAcceptRate: number | null;
  effectiveValidateRate: number | null;
  inconclusiveRate: number | null;
  tipStarvationGames: number;
  nonGeneralization: boolean;
}

export interface LearningCurveExport {
  version: 1;
  exportedAt: string;
  points: LearningCurvePoint[];
  /** CSV for spreadsheet inspection. */
  csvPath: string;
  jsonPath: string;
}

/**
 * Append-only best-so-far learning curve (EdgeBench-style S(t) at game index).
 */
export class LearningCurve {
  readonly metricsPath: string;
  readonly curveJsonPath: string;
  readonly curveCsvPath: string;

  constructor(memoryDir: string) {
    this.metricsPath = path.join(memoryDir, "metrics.jsonl");
    this.curveJsonPath = path.join(memoryDir, "learning-curve.json");
    this.curveCsvPath = path.join(memoryDir, "learning-curve.csv");
  }

  append(point: LearningCurvePoint): void {
    fs.appendFileSync(this.metricsPath, `${JSON.stringify(point)}\n`, "utf8");
  }

  read(): LearningCurvePoint[] {
    if (!fs.existsSync(this.metricsPath)) return [];
    const out: LearningCurvePoint[] = [];
    for (const line of fs.readFileSync(this.metricsPath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as LearningCurvePoint);
      } catch {
        // ignore
      }
    }
    return out;
  }

  /**
   * Build a curve point after a finished game.
   */
  buildPoint(opts: {
    game: GameLogRow;
    games: GameLogRow[];
    hypotheses: Hypothesis[];
    tipActiveCount: number;
    hiddenSummary: HiddenEvalSummary;
    tipStarvationGames: number;
    nonGeneralization: boolean;
    /** Peak hidden mean observed so far (caller tracks). */
    sPeakHiddenMean: number | null;
  }): LearningCurvePoint {
    const trainProfits = opts.games
      .filter(
        (g) =>
          (g.mode === "explore" || g.mode === "validate") &&
          typeof g.profit === "number",
      )
      .map((g) => g.profit as number);
    const sPeakTrain =
      trainProfits.length > 0 ? Math.max(...trainProfits) : null;

    const settles = opts.games.filter((g) => g.mode === "validate");
    const iterationsHint = opts.hypotheses;
    const accepted = iterationsHint.filter((h) => h.status === "validated").length;
    const rejected = iterationsHint.filter((h) => h.status === "rejected").length;
    const inconclusive = iterationsHint.filter(
      (h) => h.status === "inconclusive",
    ).length;
    const decided = accepted + rejected + inconclusive;
    const validateAttempts = settles.length;
    const selectionAcceptRate =
      decided > 0 ? accepted / decided : null;
    const effectiveValidateRate =
      validateAttempts > 0 ? accepted / validateAttempts : null;
    const inconclusiveRate =
      decided > 0 ? inconclusive / decided : null;

    const hiddenMean = opts.nonGeneralization
      ? null
      : opts.hiddenSummary.meanProfit;
    const sPeakHiddenMean =
      hiddenMean == null
        ? opts.sPeakHiddenMean
        : opts.sPeakHiddenMean == null
          ? hiddenMean
          : Math.max(opts.sPeakHiddenMean, hiddenMean);

    return {
      ts: new Date().toISOString(),
      gameIndex: opts.game.gameIndex,
      mode: opts.game.mode,
      seed: opts.game.seed,
      profit: opts.game.profit,
      sPeakTrain,
      sPeakHiddenMean,
      hiddenMeanProfit: hiddenMean,
      hiddenCount: opts.hiddenSummary.count,
      validatedCount: accepted,
      tipActiveCount: opts.tipActiveCount,
      selectionAcceptRate,
      effectiveValidateRate,
      inconclusiveRate,
      tipStarvationGames: opts.tipStarvationGames,
      nonGeneralization: opts.nonGeneralization,
    };
  }

  /** Write learning-curve.json + learning-curve.csv from metrics.jsonl. */
  export(): LearningCurveExport {
    const points = this.read();
    const payload = {
      version: 1 as const,
      exportedAt: new Date().toISOString(),
      points,
    };
    fs.mkdirSync(path.dirname(this.curveJsonPath), { recursive: true });
    fs.writeFileSync(
      this.curveJsonPath,
      JSON.stringify(payload, null, 2),
      "utf8",
    );
    const header = [
      "gameIndex",
      "mode",
      "seed",
      "profit",
      "sPeakTrain",
      "sPeakHiddenMean",
      "hiddenMeanProfit",
      "hiddenCount",
      "validatedCount",
      "tipActiveCount",
      "selectionAcceptRate",
      "effectiveValidateRate",
      "inconclusiveRate",
      "tipStarvationGames",
      "nonGeneralization",
      "ts",
    ];
    const lines = [header.join(",")];
    for (const p of points) {
      lines.push(
        [
          p.gameIndex,
          p.mode,
          p.seed,
          p.profit ?? "",
          p.sPeakTrain ?? "",
          p.sPeakHiddenMean ?? "",
          p.hiddenMeanProfit ?? "",
          p.hiddenCount,
          p.validatedCount,
          p.tipActiveCount,
          p.selectionAcceptRate ?? "",
          p.effectiveValidateRate ?? "",
          p.inconclusiveRate ?? "",
          p.tipStarvationGames,
          p.nonGeneralization,
          p.ts,
        ].join(","),
      );
    }
    fs.writeFileSync(this.curveCsvPath, `${lines.join("\n")}\n`, "utf8");
    return {
      version: 1,
      exportedAt: payload.exportedAt,
      points,
      csvPath: this.curveCsvPath,
      jsonPath: this.curveJsonPath,
    };
  }
}

/** Wall-clock budget helper for fixed-horizon experiments. */
export function budgetExceeded(opts: {
  startedAtMs: number;
  timeBudgetHours: number;
  gamesPlayed: number;
  maxGames: number;
}): { exceeded: boolean; reason?: string } {
  if (opts.maxGames > 0 && opts.gamesPlayed >= opts.maxGames) {
    return {
      exceeded: true,
      reason: `AGENT_MAX_GAMES=${opts.maxGames}`,
    };
  }
  if (opts.timeBudgetHours > 0) {
    const elapsedH = (Date.now() - opts.startedAtMs) / 3_600_000;
    if (elapsedH >= opts.timeBudgetHours) {
      return {
        exceeded: true,
        reason: `AGENT_TIME_BUDGET_HOURS=${opts.timeBudgetHours} (elapsed=${elapsedH.toFixed(2)}h)`,
      };
    }
  }
  return { exceeded: false };
}
