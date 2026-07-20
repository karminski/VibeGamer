import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyOutcome,
  classifyValidationOutcome,
} from "../src/memory/experimentLedger.js";
import {
  applyRetryDecision,
  eligibleRetryActions,
  inferRetryReviewPhase,
  type RetryReviewDecision,
} from "../src/memory/retryReview.js";
import {
  HypothesisStore,
  reservedValidateAttempts,
  type Hypothesis,
  type ValidationSpec,
} from "../src/memory/hypothesisStore.js";
import { buildResearchAgenda } from "../src/memory/researchAgenda.js";
import { GameLog } from "../src/memory/gameLog.js";
import { recoverStrandedValidations } from "../src/memory/recoverValidationAttempts.js";

const spec: ValidationSpec = {
  category: "logistics_capacity",
  triggers: ["capacity_increased", "spill_risk"],
  complianceChecks: ["logistics_response"],
  primaryMetric: { name: "spillageFine", direction: "decrease" },
  guardrail: { name: "profit", maxRegressionRatio: 0.1 },
};

const base = makeHypothesis();

const infra = classifyValidationOutcome(base, "validate_boot_failed:set_seed", {
  reason: "validate_boot_failed:set_seed",
});
assert.equal(infra.outcomeClass, "infra_failure");
assert.equal(infra.nextAction, "archive");

const confounded = classifyValidationOutcome(base, "confounded", {
  confounded: true,
  attribution: {
    baseline: { spillageFine: 10000 },
    retest: { spillageFine: 2000 },
    deltas: { spillageFine: -8000 },
  },
});
assert.equal(confounded.outcomeClass, "confounded");
assert.equal(confounded.nextAction, "await_retry_review");

const awaiting = {
  ...base,
  status: "inconclusive" as const,
  experiment: applyOutcome(base, confounded, {
    confounded: true,
    attribution: {
      baseline: { spillageFine: 10000 },
      retest: { spillageFine: 2000 },
      deltas: { spillageFine: -8000 },
    },
  }),
};

assert.deepEqual(
  eligibleRetryActions(awaiting, "same_seed").sort(),
  ["archive", "retry_same", "revise", "switch_seed"].sort(),
);

const retryDecision: RetryReviewDecision = {
  action: "retry_same",
  reasonCode: "confounded",
  reason: "主指标改善明显，值得再验一次。",
  expectedInformationGain: "high",
};
const authorized = applyRetryDecision(awaiting, retryDecision, "same_seed");
assert.equal(authorized.experiment.nextAction, "retry_same");

const decline = applyRetryDecision(
  awaiting,
  {
    action: "switch_seed",
    reasonCode: "low_information_gain",
    reason: "继续同种子信息量低。",
    expectedInformationGain: "low",
  },
  "same_seed",
);
assert.equal(decline.experiment.nextAction, "switch_seed");

const noHeadroom = classifyValidationOutcome(base, "no_headroom", {
  reason: "no_headroom",
});
assert.equal(noHeadroom.nextAction, "switch_topic");
assert.deepEqual(eligibleRetryActions(
  {
    ...base,
    experiment: applyOutcome(base, noHeadroom, { reason: "no_headroom" }),
  },
  "same_seed",
), ["revise", "archive"]);

const exhausted = {
  ...awaiting,
  experiment: {
    ...awaiting.experiment,
    policyRetryCount: 1,
    maxPolicyRetries: 1,
  },
};
assert.ok(!eligibleRetryActions(exhausted, "same_seed").includes("retry_same"));

const lifetimeFull = {
  ...awaiting,
  experiment: {
    ...awaiting.experiment,
    validateAttemptCount: 2,
    maxValidateAttempts: 2,
  },
};
assert.ok(
  !eligibleRetryActions(lifetimeFull, "same_seed").includes("retry_same"),
);
assert.equal(buildResearchAgenda([lifetimeFull]).nextRetry, null);

assert.equal(inferRetryReviewPhase(awaiting), "same_seed");
assert.equal(
  inferRetryReviewPhase({
    ...awaiting,
    status: "provisionally_validated",
    experiment: {
      ...awaiting.experiment,
      nextAction: "await_retry_review",
    },
  }),
  "cross_seed",
);

const strandedAgenda = buildResearchAgenda([awaiting]);
assert.equal(strandedAgenda.retryReviewCandidates[0]?.id, awaiting.id);
assert.equal(strandedAgenda.nextRetry, null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turmoil-retry-auth-"));
try {
  const store = new HypothesisStore(dir);
  store.upsert(authorized);
  const reloaded = store.get(authorized.id);
  assert.equal(reloaded?.experiment.nextAction, "retry_same");
  assert.equal(buildResearchAgenda(store.list()).nextRetry?.id, authorized.id);

  // WAL: begin does not charge; commit charges once; second commit is idempotent.
  const capped = store.createCandidate({
    claim: "lifetime cap fixture",
    rationale: "test",
    constraints: "test",
    sourceGameId: "explore_cap",
    bornAtGameIndex: 1,
    seed: "1111111111",
    baselineProfit: 1000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  store.queueInitialValidation(capped.id, {
    baselineMetrics: { spillageFine: 100 },
  });
  const first = store.beginValidateAttempt(capped.id, { kind: "initial" });
  assert.ok(first);
  assert.equal(first.experiment.validateAttemptCount, 0);
  assert.equal(reservedValidateAttempts(first.experiment), 1);
  const attemptId = first.experiment.activeValidationAttempt!.attemptId;
  // Idempotent begin while in-flight.
  assert.equal(
    store.beginValidateAttempt(capped.id, { kind: "initial" })?.experiment
      .activeValidationAttempt?.attemptId,
    attemptId,
  );
  assert.equal(store.get(capped.id)?.experiment.validateAttemptCount, 0);

  store.commitValidationAttempt(capped.id, attemptId);
  assert.equal(store.get(capped.id)?.experiment.validateAttemptCount, 1);
  assert.equal(store.get(capped.id)?.experiment.activeValidationAttempt, null);
  // Idempotent commit.
  store.commitValidationAttempt(capped.id, attemptId);
  assert.equal(store.get(capped.id)?.experiment.validateAttemptCount, 1);

  // Abort / requeue does not charge.
  const queued = store.get(capped.id)!;
  queued.status = "candidate";
  queued.experiment.nextAction = "await_validate";
  store.upsert(queued);
  const second = store.beginValidateAttempt(capped.id, { kind: "initial" });
  assert.ok(second?.experiment.activeValidationAttempt);
  const aborted = store.requeueValidationAttempt(
    capped.id,
    "validate_play_failed:timeout",
  );
  assert.equal(aborted?.experiment.validateAttemptCount, 1);
  assert.equal(aborted?.status, "candidate");
  assert.equal(aborted?.experiment.nextAction, "await_validate");
  assert.equal(aborted?.experiment.activeValidationAttempt, null);

  // Fill lifetime with a committed second attempt.
  const third = store.beginValidateAttempt(capped.id, { kind: "initial" });
  assert.ok(third);
  store.commitValidationAttempt(
    capped.id,
    third.experiment.activeValidationAttempt!.attemptId,
  );
  assert.equal(store.get(capped.id)?.experiment.validateAttemptCount, 2);
  assert.equal(store.beginValidateAttempt(capped.id, { kind: "initial" }), undefined);

  store.markInconclusive(capped.id, null, { reason: "confounded" });
  const revised = store.revise(capped.id, {
    claim: "revised after two validates",
    rationale: "still capped",
    constraints: "test",
    topicKey: "logistics_capacity",
    validationSpec: spec,
    sourceGameId: "explore_cap2",
    seed: "2222222222",
    baselineProfit: 2000,
  });
  assert.ok(revised);
  assert.equal(store.get(capped.id)?.experiment.validateAttemptCount, 2);
  assert.equal(store.get(capped.id)?.experiment.policyRetryCount, 0);
  assert.equal(store.beginValidateAttempt(capped.id, { kind: "initial" }), undefined);
  const retryReady = store.get(capped.id)!;
  retryReady.experiment.nextAction = "retry_same";
  store.upsert(retryReady);
  assert.equal(store.schedulePolicyRetry(capped.id), undefined);

  // Policy retry: schedule does not charge; commit charges policy + validate.
  const retryHyp = store.createCandidate({
    claim: "policy retry wal",
    rationale: "test",
    constraints: "test",
    sourceGameId: "explore_retry",
    bornAtGameIndex: 2,
    seed: "3333333333",
    baselineProfit: 2000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  store.queueInitialValidation(retryHyp.id, {});
  const init = store.beginValidateAttempt(retryHyp.id, { kind: "initial" });
  store.commitValidationAttempt(
    retryHyp.id,
    init!.experiment.activeValidationAttempt!.attemptId,
  );
  const afterInit = store.get(retryHyp.id)!;
  afterInit.status = "inconclusive";
  afterInit.experiment.outcomeClass = "noncompliant";
  afterInit.experiment.nextAction = "retry_same";
  afterInit.experiment.evidence.retryDecision = {
    action: "retry_same",
    reasonCode: "execution_failure",
    reason: "authorized for wal retry test",
    expectedInformationGain: "high",
    at: new Date().toISOString(),
  };
  store.upsert(afterInit);
  const armed = store.schedulePolicyRetry(retryHyp.id);
  assert.ok(armed);
  assert.equal(armed.experiment.policyRetryCount, 0);
  const retryAttempt = store.beginValidateAttempt(retryHyp.id, {
    kind: "policy_retry",
  });
  assert.ok(retryAttempt);
  assert.equal(retryAttempt.experiment.policyRetryCount, 0);
  assert.equal(retryAttempt.experiment.validateAttemptCount, 1);
  // In-flight retries are excluded from agenda.
  assert.equal(
    buildResearchAgenda(store.list()).retryCandidates.some(
      (h) => h.id === retryHyp.id,
    ),
    false,
  );
  store.commitValidationAttempt(
    retryHyp.id,
    retryAttempt.experiment.activeValidationAttempt!.attemptId,
  );
  const committedRetry = store.get(retryHyp.id)!;
  assert.equal(committedRetry.experiment.validateAttemptCount, 2);
  assert.equal(committedRetry.experiment.policyRetryCount, 1);

  // Recovery: active attempt without game → requeue, no charge.
  const gameLog = new GameLog(dir);
  const recoverHyp = store.createCandidate({
    claim: "recover active",
    rationale: "test",
    constraints: "test",
    sourceGameId: "explore_recover",
    bornAtGameIndex: 3,
    seed: "4444444444",
    baselineProfit: 3000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  store.queueInitialValidation(recoverHyp.id, {});
  const inflight = store.beginValidateAttempt(recoverHyp.id, {
    kind: "initial",
  });
  assert.ok(inflight);
  const recovered = recoverStrandedValidations(store, gameLog);
  assert.ok(recovered.some((r) => r.hypothesisId === recoverHyp.id));
  const afterRecover = store.get(recoverHyp.id)!;
  assert.equal(afterRecover.experiment.validateAttemptCount, 0);
  assert.equal(afterRecover.status, "candidate");
  assert.equal(afterRecover.experiment.nextAction, "await_validate");
  assert.equal(
    buildResearchAgenda(store.list()).pendingValidateCandidates.some(
      (h) => h.id === recoverHyp.id,
    ),
    true,
  );
  // Idempotent second recovery.
  assert.equal(recoverStrandedValidations(store, gameLog).length, 0);

  // Recovery: active attempt + finished game → commit once as incomplete.
  const incomplete = store.createCandidate({
    claim: "incomplete settle",
    rationale: "test",
    constraints: "test",
    sourceGameId: "explore_incomplete",
    bornAtGameIndex: 4,
    seed: "5555555555",
    baselineProfit: 4000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  store.queueInitialValidation(incomplete.id, {});
  const incompleteBegin = store.beginValidateAttempt(incomplete.id, {
    kind: "initial",
  });
  const incompleteAttemptId =
    incompleteBegin!.experiment.activeValidationAttempt!.attemptId;
  gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId: "validate_test_incomplete",
    mode: "validate",
    seed: "5555555555",
    profit: 100,
    stopReason: "level_ended",
    runId: "run_incomplete",
    runDir: dir,
    hypothesisIdsInjected: [incomplete.id],
    activeCandidateId: incomplete.id,
    validationAttemptId: incompleteAttemptId,
    validationAttemptKind: "initial",
  });
  const incompleteRecovered = recoverStrandedValidations(store, gameLog);
  assert.ok(
    incompleteRecovered.some(
      (r) =>
        r.hypothesisId === incomplete.id && r.action === "incomplete_requeued",
    ),
  );
  // P0.8: interrupted settlement must not burn lifetime validate budget.
  assert.equal(store.get(incomplete.id)?.experiment.validateAttemptCount, 0);
  assert.equal(store.get(incomplete.id)?.status, "candidate");
  assert.equal(
    store.get(incomplete.id)?.experiment.nextAction,
    "await_validate",
  );

  // Legacy dirty validating: rebuild from games.jsonl (1 validate, 0 retry).
  const legacy = store.createCandidate({
    claim: "legacy dirty",
    rationale: "test",
    constraints: "test",
    sourceGameId: "explore_legacy",
    bornAtGameIndex: 5,
    seed: "6666666666",
    baselineProfit: 5000,
    topicKey: "pricing_timing",
    validationSpec: {
      ...spec,
      category: "pricing_timing",
      triggers: ["price_spread"],
      complianceChecks: ["assign_higher_price"],
      primaryMetric: { name: "income", direction: "increase" },
    },
  });
  const dirty = store.get(legacy.id)!;
  dirty.status = "validating";
  dirty.experiment.nextAction = "retry_same";
  dirty.experiment.outcomeClass = "noncompliant";
  dirty.experiment.validateAttemptCount = 2;
  dirty.experiment.policyRetryCount = 1;
  dirty.experiment.activeValidationAttempt = null;
  dirty.experiment.evidence.retryDecision = {
    action: "retry_same",
    reasonCode: "execution_failure",
    reason: "legacy dirty fixture",
    expectedInformationGain: "high",
    at: new Date().toISOString(),
  };
  store.upsert(dirty);
  gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId: "validate_legacy_1",
    mode: "validate",
    seed: "6666666666",
    profit: 10,
    stopReason: "level_ended",
    runId: "run_legacy",
    runDir: dir,
    hypothesisIdsInjected: [legacy.id],
    activeCandidateId: legacy.id,
  });
  const legacyRecovered = recoverStrandedValidations(store, gameLog);
  assert.ok(legacyRecovered.some((r) => r.hypothesisId === legacy.id));
  const legacyAfter = store.get(legacy.id)!;
  assert.equal(legacyAfter.experiment.validateAttemptCount, 1);
  assert.equal(legacyAfter.experiment.policyRetryCount, 0);
  assert.equal(legacyAfter.status, "inconclusive");
  assert.equal(legacyAfter.experiment.nextAction, "retry_same");
  assert.equal(
    buildResearchAgenda(store.list()).retryCandidates.some(
      (h) => h.id === legacy.id,
    ),
    true,
  );
  assert.equal(recoverStrandedValidations(store, gameLog).length, 0);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("retry policy verification passed");

function makeHypothesis(): Hypothesis {
  return {
    id: "h_retry_fixture",
    status: "validating",
    claim: "产油后立即补充马车",
    rationale: "避免溢出",
    constraints: "溢出风险出现时优先物流",
    sourceGameId: "explore_fixture",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
    topicKey: "logistics_capacity",
    bornAtGameIndex: 1,
    reviewGameIndex: 1,
    reviewBatchRank: 0,
    gameCount: 1,
    lastGameIndex: 1,
    validationSpec: spec,
    experiment: {
      outcomeClass: "pending",
      nextAction: "archive",
      evidence: {},
      lessons: [],
      policyRetryCount: 0,
      maxPolicyRetries: 1,
      infraRetryCount: 0,
      maxInfraRetries: 1,
      crossSeedAttemptCount: 0,
      maxCrossSeedAttempts: 2,
      validateAttemptCount: 0,
      maxValidateAttempts: 2,
    },
    validation: {
      seed: "1234567890",
      baselineProfit: 10000,
      retestProfit: null,
      delta: null,
      decision: null,
    },
  };
}
