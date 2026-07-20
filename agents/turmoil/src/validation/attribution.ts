import type {
  Hypothesis,
  ValidationAttribution,
  ValidationCompliance,
  ValidationMetric,
} from "../memory/hypothesisStore.js";

const METRICS: ValidationMetric[] = [
  "profit",
  "spillageFine",
  "income",
  "spendings",
  "oilDepletedBonus",
  "allOilSoldBonus",
];

export type ValidationDecision =
  | { decision: "accepted"; reason: "primary_metric_improved" }
  | { decision: "rejected"; reason: "primary_metric_or_guardrail_failed" }
  | {
      decision: "inconclusive";
      reason:
        | "unsupported_validation_contract"
        | "policy_noncompliance"
        | "compliance_unknown"
        | "strategy_not_exercised"
        | "confounded"
        | "metric_unavailable"
        | "terminal_state_not_finalized"
        | "validate_abandoned";
    };

export function buildAttribution(
  baselineState: unknown,
  retestState: unknown,
): ValidationAttribution {
  const baseline = extractMetrics(baselineState);
  const retest = extractMetrics(retestState);
  const deltas: Partial<Record<ValidationMetric, number | null>> = {};
  for (const metric of METRICS) {
    const a = baseline[metric];
    const b = retest[metric];
    deltas[metric] =
      typeof a === "number" && typeof b === "number" ? b - a : null;
  }
  return { baseline, retest, deltas };
}

export function decideValidation(opts: {
  hypothesis: Hypothesis;
  compliance: ValidationCompliance;
  attribution: ValidationAttribution;
  confounded: boolean;
  /** Optional reasons from compareTrajectories (e.g. strategy_not_exercised). */
  comparabilityReasons?: string[];
}): ValidationDecision {
  const { hypothesis, compliance, attribution, confounded } = opts;
  const comparabilityReasons = opts.comparabilityReasons ?? [];
  const spec = hypothesis.validationSpec;
  if (!spec) {
    return {
      decision: "inconclusive",
      reason: "unsupported_validation_contract",
    };
  }
  // Must precede compliance_unknown: pass===null + no triggers uses this reason.
  if (
    compliance.reason === "strategy_not_exercised" ||
    comparabilityReasons.includes("strategy_not_exercised")
  ) {
    return { decision: "inconclusive", reason: "strategy_not_exercised" };
  }
  if (compliance.pass === null) {
    return { decision: "inconclusive", reason: "compliance_unknown" };
  }
  if (!compliance.pass) {
    return { decision: "inconclusive", reason: "policy_noncompliance" };
  }
  if (confounded) {
    return { decision: "inconclusive", reason: "confounded" };
  }

  const primaryDelta = attribution.deltas[spec.primaryMetric.name];
  if (typeof primaryDelta !== "number") {
    return { decision: "inconclusive", reason: "metric_unavailable" };
  }
  const primaryImproved =
    spec.primaryMetric.direction === "increase"
      ? primaryDelta > 0
      : primaryDelta < 0;
  const guardrailPassed = evaluateProfitGuardrail(hypothesis, attribution);
  return primaryImproved && guardrailPassed
    ? { decision: "accepted", reason: "primary_metric_improved" }
    : {
        decision: "rejected",
        reason: "primary_metric_or_guardrail_failed",
      };
}

export type CrossSeedDecision =
  | { decision: "accepted"; reason: "cross_seed_compliance_passed" }
  | {
      decision: "inconclusive";
      reason:
        | "strategy_not_exercised"
        | "policy_noncompliance"
        | "compliance_unknown"
        | "terminal_state_not_finalized"
        | "validate_abandoned";
    };

/**
 * Cross-seed confirmation only checks that the policy is exercised and
 * compliant on a different map. Never compare profits or trajectories.
 */
export function decideCrossSeedConfirmation(opts: {
  compliance: ValidationCompliance;
  reviewReady: boolean;
  abandoned: boolean;
}): CrossSeedDecision {
  if (opts.abandoned) {
    return { decision: "inconclusive", reason: "validate_abandoned" };
  }
  if (!opts.reviewReady) {
    return {
      decision: "inconclusive",
      reason: "terminal_state_not_finalized",
    };
  }
  if (opts.compliance.reason === "strategy_not_exercised") {
    return { decision: "inconclusive", reason: "strategy_not_exercised" };
  }
  if (opts.compliance.pass === null) {
    return { decision: "inconclusive", reason: "compliance_unknown" };
  }
  if (!opts.compliance.pass) {
    return { decision: "inconclusive", reason: "policy_noncompliance" };
  }
  return { decision: "accepted", reason: "cross_seed_compliance_passed" };
}

export function extractMetrics(
  state: unknown,
): Partial<Record<ValidationMetric, number | null>> {
  const values =
    state && typeof state === "object"
      ? ((state as { values?: Record<string, unknown> }).values ?? {})
      : {};
  const excerpt =
    values.excerpt && typeof values.excerpt === "object"
      ? (values.excerpt as Record<string, unknown>)
      : {};
  const result: Partial<Record<ValidationMetric, number | null>> = {};
  for (const metric of METRICS) {
    const value = excerpt[metric] ?? values[metric];
    result[metric] =
      typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  return result;
}

function evaluateProfitGuardrail(
  hypothesis: Hypothesis,
  attribution: ValidationAttribution,
): boolean {
  const guardrail = hypothesis.validationSpec?.guardrail;
  if (!guardrail) return true;
  const baseline = attribution.baseline.profit;
  const retest = attribution.retest.profit;
  if (typeof baseline !== "number" || typeof retest !== "number") return false;
  return retest >= baseline * (1 - guardrail.maxRegressionRatio);
}
