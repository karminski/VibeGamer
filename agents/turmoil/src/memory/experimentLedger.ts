import type {
  Hypothesis,
  HypothesisExperiment,
  HypothesisValidation,
  NextAction,
  OutcomeClass,
} from "./hypothesisStore.js";

export interface OutcomeClassification {
  outcomeClass: OutcomeClass;
  nextAction: NextAction;
  lesson: string;
}

export function classifyValidationOutcome(
  hypothesis: Hypothesis,
  reason: string,
  validation: Partial<HypothesisValidation>,
): OutcomeClassification {
  if (reason.startsWith("validate_boot_failed")) {
    return {
      outcomeClass: "infra_failure",
      nextAction: "archive",
      lesson: reason,
    };
  }
  if (reason === "no_headroom") {
    return {
      outcomeClass: "no_headroom",
      nextAction: "switch_topic",
      lesson: `no_headroom:${hypothesis.validationSpec?.primaryMetric.name ?? "unknown"}`,
    };
  }
  if (
    reason === "strategy_not_exercised" ||
    validation.compliance?.reason === "strategy_not_exercised"
  ) {
    // Distinct from trajectory confounding — policy simply was not exercised.
    return {
      outcomeClass: "confounded",
      nextAction: "await_retry_review",
      lesson: "strategy_not_exercised_on_seed",
    };
  }
  if (
    reason === "terminal_state_not_finalized" ||
    reason === "validate_abandoned"
  ) {
    return {
      outcomeClass: "confounded",
      nextAction: "await_retry_review",
      lesson: reason,
    };
  }
  if (reason === "policy_noncompliance" || validation.compliance?.pass === false) {
    return {
      outcomeClass: "noncompliant",
      nextAction: "await_retry_review",
      lesson: "validation_did_not_follow_policy_contract",
    };
  }
  if (
    reason === "compliance_unknown" ||
    reason === "confounded" ||
    validation.confounded
  ) {
    const primary = hypothesis.validationSpec?.primaryMetric.name;
    const delta = primary ? validation.attribution?.deltas[primary] : null;
    const direction = hypothesis.validationSpec?.primaryMetric.direction;
    const supporting =
      typeof delta === "number" &&
      ((direction === "increase" && delta > 0) ||
        (direction === "decrease" && delta < 0));
    return {
      outcomeClass: "confounded",
      nextAction: "await_retry_review",
      lesson: supporting
        ? "primary_metric_improved_but_experiment_confounded"
        : "experiment_confounded",
    };
  }
  if (hypothesis.validation.decision === "accepted") {
    // Same-seed accept promotes directly to validated (OR rule).
    // Legacy provisional status still maps to confirm_cross_seed for backlog.
    if (hypothesis.status === "provisionally_validated") {
      return {
        outcomeClass: "provisional_positive",
        nextAction: "confirm_cross_seed",
        lesson: "primary_metric_and_guardrail_passed",
      };
    }
    return {
      outcomeClass: "positive",
      nextAction: "accept",
      lesson: "primary_metric_and_guardrail_passed",
    };
  }
  if (hypothesis.validation.decision === "rejected") {
    return {
      outcomeClass: "negative",
      nextAction: "revise",
      lesson: "compliant_validation_failed_metric_or_guardrail",
    };
  }
  return {
    outcomeClass: "confounded",
    nextAction: "await_retry_review",
    lesson: reason || "validation_inconclusive",
  };
}

export function applyOutcome(
  hypothesis: Hypothesis,
  classification: OutcomeClassification,
  validation: Partial<HypothesisValidation>,
): HypothesisExperiment {
  return {
    ...hypothesis.experiment,
    outcomeClass: classification.outcomeClass,
    nextAction: classification.nextAction,
    evidence: {
      ...hypothesis.experiment.evidence,
      baselineMetrics: validation.attribution?.baseline,
      retestMetrics: validation.attribution?.retest,
      deltas: validation.attribution?.deltas,
      compliance: validation.compliance,
      confounded: validation.confounded,
      violations: validation.violations,
      infraReason:
        classification.outcomeClass === "infra_failure"
          ? classification.lesson
          : hypothesis.experiment.evidence.infraReason,
    },
    lessons: [
      ...hypothesis.experiment.lessons,
      classification.lesson,
    ].slice(-12),
  };
}
