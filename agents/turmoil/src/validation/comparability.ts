import type { TrajectorySummary } from "./supervisor.js";

export interface ComparabilityReport {
  confounded: boolean;
  reasons: string[];
}

export function compareTrajectories(
  baseline: TrajectorySummary,
  retest: TrajectorySummary,
): ComparabilityReport {
  const reasons: string[] = [];
  const interventionDay = retest.firstInterventionDay;
  // Not exercised ≠ confounded. Confounded means opening trajectories diverged
  // before intervention; strategy_not_exercised is a separate inconclusive path.
  if (interventionDay === null) {
    return { confounded: false, reasons: ["strategy_not_exercised"] };
  }

  if (
    baseline.firstProducingDay !== null &&
    retest.firstProducingDay !== null &&
    Math.abs(baseline.firstProducingDay - retest.firstProducingDay) > 3
  ) {
    reasons.push("first_producing_day_diverged");
  }

  const baselineOpening = baseline.openingActions
    .filter((action) => action.day === null || action.day < interventionDay)
    .map((action) => action.hash);
  const retestOpening = retest.openingActions
    .filter((action) => action.day === null || action.day < interventionDay)
    .map((action) => action.hash);
  const compareCount = Math.min(baselineOpening.length, retestOpening.length);
  for (let i = 0; i < compareCount; i++) {
    if (baselineOpening[i] !== retestOpening[i]) {
      reasons.push(`opening_action_diverged_at_${i}`);
      break;
    }
  }
  if (Math.abs(baselineOpening.length - retestOpening.length) > 2) {
    reasons.push("opening_action_count_diverged");
  }

  return { confounded: reasons.length > 0, reasons };
}
