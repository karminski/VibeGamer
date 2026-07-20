import asciichart from "asciichart";
import type { LearningCurvePoint } from "./learningCurve.js";

export interface TerminalCurveOptions {
  /** Max points shown on the x-axis (tail window). */
  width?: number;
  height?: number;
}

/**
 * Print EdgeBench-style score curves to the terminal after each game.
 * Uses asciichart (lightweight ASCII line charts).
 */
export function printLearningCurveTerminal(
  points: LearningCurvePoint[],
  options: TerminalCurveOptions = {},
): void {
  if (points.length === 0) {
    console.log("[curve] no metrics yet");
    return;
  }

  const width = Math.max(8, options.width ?? 48);
  const height = Math.max(4, options.height ?? 8);
  const window = points.slice(-width);
  const last = window[window.length - 1]!;

  const train = fillSeries(
    window.map((p) => p.sPeakTrain),
    /*carryForward*/ true,
  );
  const hidden = fillSeries(
    window.map((p) => p.sPeakHiddenMean),
    /*carryForward*/ true,
  );
  const profit = fillSeries(
    window.map((p) => p.profit),
    /*carryForward*/ false,
  );

  console.log("");
  console.log(
    `[curve] game#${last.gameIndex} mode=${last.mode}` +
      ` profit=${fmt(last.profit)}` +
      ` S_train=${fmt(last.sPeakTrain)}` +
      ` S_hidden=${fmt(last.sPeakHiddenMean)}` +
      ` validated=${last.validatedCount}` +
      ` inconclusive=${fmtRate(last.inconclusiveRate)}` +
      (last.nonGeneralization ? " [non-generalization]" : ""),
  );

  const chartOpts = {
    height,
    padding: "       ",
    colors: [asciichart.green, asciichart.blue, asciichart.yellow],
  };

  // Prefer multi-series when at least one series has data.
  const series: number[][] = [];
  const legend: string[] = [];
  if (train.some((v) => Number.isFinite(v))) {
    series.push(train);
    legend.push("S_train (green)");
  }
  if (hidden.some((v) => Number.isFinite(v))) {
    series.push(hidden);
    legend.push("S_hidden (blue)");
  }
  if (profit.some((v) => Number.isFinite(v))) {
    series.push(profit);
    legend.push("profit (yellow)");
  }

  if (series.length === 0) {
    console.log("[curve] no numeric series yet (need profits / hidden evals)");
    console.log("");
    return;
  }

  // asciichart requires equal-length arrays; pad missing with last finite.
  const normalized = series.map((s) =>
    s.map((v, i) => (Number.isFinite(v) ? v : nearestFinite(s, i))),
  );

  try {
    console.log(asciichart.plot(normalized, chartOpts));
  } catch {
    // Fallback: single series if multi-plot fails (e.g. all-equal edge).
    console.log(asciichart.plot(normalized[0]!, { height, padding: "       " }));
  }
  console.log(
    `  x: last ${window.length} games  |  ${legend.join("  ·  ")}`,
  );
  console.log("");
}

function fillSeries(
  values: Array<number | null | undefined>,
  carryForward: boolean,
): number[] {
  let last: number | null = null;
  return values.map((v) => {
    if (typeof v === "number" && Number.isFinite(v)) {
      last = v;
      return v;
    }
    if (carryForward && last != null) return last;
    return Number.NaN;
  });
}

function nearestFinite(series: number[], index: number): number {
  for (let i = index; i >= 0; i--) {
    if (Number.isFinite(series[i]!)) return series[i]!;
  }
  for (let i = index; i < series.length; i++) {
    if (Number.isFinite(series[i]!)) return series[i]!;
  }
  return 0;
}

function fmt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "?";
  return n.toFixed(0);
}

function fmtRate(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "?";
  return `${(100 * n).toFixed(0)}%`;
}
