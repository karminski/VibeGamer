import type { ValidationSpec } from "../memory/hypothesisStore.js";
import { extractMetrics } from "./attribution.js";

export interface HeadroomResult {
  ok: boolean;
  reason?: "metric_unavailable" | "no_headroom";
  baseline: number | null;
}

export function checkMetricHeadroom(
  baselineState: unknown,
  spec: ValidationSpec,
  epsilon = 0.01,
): HeadroomResult {
  const metric = spec.primaryMetric.name;
  const baseline = extractMetrics(baselineState)[metric];
  if (typeof baseline !== "number") {
    return { ok: false, reason: "metric_unavailable", baseline: null };
  }
  if (spec.primaryMetric.direction === "decrease" && baseline <= epsilon) {
    return { ok: false, reason: "no_headroom", baseline };
  }
  if (
    spec.primaryMetric.direction === "increase" &&
    (metric === "allOilSoldBonus" || metric === "oilDepletedBonus") &&
    baseline >= 1000 - epsilon
  ) {
    return { ok: false, reason: "no_headroom", baseline };
  }
  return { ok: true, baseline };
}
