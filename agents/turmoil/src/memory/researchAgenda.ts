import type {
  Hypothesis,
  OutcomeClass,
  TopicKey,
} from "./hypothesisStore.js";

export interface TopicAgenda {
  topicKey: TopicKey;
  attempts: number;
  recentOutcomes: OutcomeClass[];
  coolingDown: boolean;
}

export interface ResearchAgenda {
  topics: TopicAgenda[];
  retryCandidates: Hypothesis[];
  crossSeedCandidates: Hypothesis[];
  retryReviewCandidates: Hypothesis[];
  pendingValidateCandidates: Hypothesis[];
  nextRetry: Hypothesis | null;
  nextCrossSeed: Hypothesis | null;
  nextPendingValidate: Hypothesis | null;
}

export function buildResearchAgenda(
  hypotheses: Hypothesis[],
): ResearchAgenda {
  const byTopic = new Map<TopicKey, Hypothesis[]>();
  for (const hypothesis of hypotheses) {
    const list = byTopic.get(hypothesis.topicKey) ?? [];
    list.push(hypothesis);
    byTopic.set(hypothesis.topicKey, list);
  }
  const topics = [...byTopic.entries()].map(([topicKey, entries]) => {
    const recent = [...entries]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 3)
      .map((entry) => entry.experiment.outcomeClass);
    return {
      topicKey,
      attempts: entries.length,
      recentOutcomes: recent,
      coolingDown:
        recent.length >= 3 &&
        recent.every((outcome) =>
          ["confounded", "noncompliant", "no_headroom", "infra_failure"].includes(
            outcome,
          ),
        ),
    };
  });
  const retryCandidates = hypotheses
    .filter(
      (hypothesis) =>
        hypothesis.status !== "validating" &&
        !hypothesis.experiment.activeValidationAttempt &&
        hypothesis.experiment.nextAction === "retry_same" &&
        hypothesis.experiment.policyRetryCount <
          hypothesis.experiment.maxPolicyRetries &&
        hypothesis.experiment.validateAttemptCount <
          hypothesis.experiment.maxValidateAttempts &&
        Boolean(hypothesis.validationSpec),
    )
    .sort((a, b) => retryPriority(b) - retryPriority(a));
  const crossSeedCandidates = hypotheses
    .filter(
      (hypothesis) =>
        hypothesis.status === "provisionally_validated" &&
        hypothesis.experiment.nextAction === "confirm_cross_seed" &&
        hypothesis.experiment.crossSeedAttemptCount <
          hypothesis.experiment.maxCrossSeedAttempts,
    )
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const pendingValidateCandidates = hypotheses
    .filter(
      (hypothesis) =>
        hypothesis.status === "candidate" &&
        !hypothesis.experiment.activeValidationAttempt &&
        hypothesis.experiment.nextAction === "await_validate" &&
        Boolean(hypothesis.validationSpec) &&
        hypothesis.experiment.validateAttemptCount <
          hypothesis.experiment.maxValidateAttempts,
    )
    .sort((a, b) => {
      const gameDiff = a.reviewGameIndex - b.reviewGameIndex;
      if (gameDiff !== 0) return gameDiff;
      const rankDiff = a.reviewBatchRank - b.reviewBatchRank;
      if (rankDiff !== 0) return rankDiff;
      return a.createdAt.localeCompare(b.createdAt);
    });
  return {
    topics,
    retryCandidates,
    crossSeedCandidates,
    retryReviewCandidates: hypotheses.filter(
      (hypothesis) =>
        hypothesis.experiment.nextAction === "await_retry_review",
    ),
    pendingValidateCandidates,
    nextRetry: retryCandidates[0] ?? null,
    nextCrossSeed: crossSeedCandidates[0] ?? null,
    nextPendingValidate: pendingValidateCandidates[0] ?? null,
  };
}

function retryPriority(hypothesis: Hypothesis): number {
  const experiment = hypothesis.experiment;
  let score =
    experiment.outcomeClass === "infra_failure"
      ? 80
      : experiment.outcomeClass === "confounded"
        ? 60
        : experiment.outcomeClass === "noncompliant"
          ? 40
          : 0;
  const metric = hypothesis.validationSpec?.primaryMetric;
  const delta = metric
    ? experiment.evidence.deltas?.[metric.name]
    : null;
  if (
    typeof delta === "number" &&
    ((metric?.direction === "increase" && delta > 0) ||
      (metric?.direction === "decrease" && delta < 0))
  ) {
    score += 100;
  }
  return score - experiment.policyRetryCount * 10;
}
