import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HypothesisStore } from "../src/memory/hypothesisStore.js";
import { buildResearchAgenda } from "../src/memory/researchAgenda.js";
import type { ValidationSpec } from "../src/memory/hypothesisStore.js";

const pricing: ValidationSpec = {
  category: "pricing_timing",
  triggers: ["price_spread"],
  complianceChecks: ["assign_higher_price"],
  minPriceSpread: 0.2,
  primaryMetric: { name: "income", direction: "increase" },
  guardrail: { name: "profit", maxRegressionRatio: 0.1 },
};

const logistics: ValidationSpec = {
  category: "logistics_capacity",
  triggers: ["capacity_increased", "spill_risk"],
  complianceChecks: ["logistics_response"],
  primaryMetric: { name: "spillageFine", direction: "decrease" },
  guardrail: { name: "profit", maxRegressionRatio: 0.1 },
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turmoil-batch-queue-"));
try {
  const store = new HypothesisStore(dir);
  const baselineMetrics = {
    profit: 9000,
    income: 12000,
    spillageFine: 0,
  };
  const baselineTrajectory = {
    firstProducingDay: 40,
    firstInterventionDay: null,
    maxProducingWellCount: 3,
    macroActions: ["buy_wagon"],
    openingActions: [],
  };

  const a = store.createCandidate({
    claim: "动态比价派车",
    rationale: "低价侧卖太多",
    constraints: "两侧可售",
    sourceGameId: "explore_batch",
    bornAtGameIndex: 5,
    reviewGameIndex: 5,
    reviewBatchRank: 0,
    seed: "1111222233",
    baselineProfit: 9000,
    topicKey: "pricing_timing",
    validationSpec: pricing,
  });
  const b = store.createCandidate({
    claim: "产油后补马车",
    rationale: "防溢出",
    constraints: "溢出优先",
    sourceGameId: "explore_batch",
    bornAtGameIndex: 5,
    reviewGameIndex: 5,
    reviewBatchRank: 1,
    seed: "1111222233",
    baselineProfit: 9000,
    topicKey: "logistics_capacity",
    validationSpec: logistics,
  });
  const c = store.createCandidate({
    claim: "首井前扫三条竖带",
    rationale: "漏探",
    constraints: "通用",
    sourceGameId: "explore_batch",
    bornAtGameIndex: 5,
    reviewGameIndex: 5,
    reviewBatchRank: 2,
    seed: "1111222233",
    baselineProfit: 9000,
    topicKey: "exploration_coverage",
  });

  assert.equal(c.status, "backlog");
  store.markBacklog(c.id, "validator_not_available");

  assert.ok(
    store.queueInitialValidation(a.id, {
      baselineMetrics,
      baselineTrajectory,
    }),
  );
  assert.ok(
    store.queueInitialValidation(b.id, {
      baselineMetrics,
      baselineTrajectory,
    }),
  );

  const agenda = buildResearchAgenda(store.list());
  assert.equal(agenda.pendingValidateCandidates.length, 2);
  assert.equal(agenda.nextPendingValidate?.id, a.id);
  assert.equal(agenda.pendingValidateCandidates[1]?.id, b.id);
  assert.ok(!agenda.pendingValidateCandidates.some((h) => h.id === c.id));

  const queuedA = store.get(a.id)!;
  const queuedB = store.get(b.id)!;
  assert.equal(queuedA.experiment.nextAction, "await_validate");
  assert.equal(queuedB.experiment.nextAction, "await_validate");
  assert.deepEqual(queuedA.experiment.evidence.baselineMetrics, baselineMetrics);
  assert.deepEqual(queuedB.experiment.evidence.baselineMetrics, baselineMetrics);
  assert.equal(queuedA.validation.seed, queuedB.validation.seed);

  // Older review batch should come first.
  const older = store.createCandidate({
    claim: "更早批次的物流假设",
    rationale: "先排队",
    constraints: "通用",
    sourceGameId: "explore_old",
    bornAtGameIndex: 2,
    reviewGameIndex: 2,
    reviewBatchRank: 0,
    seed: "0000111122",
    baselineProfit: 5000,
    topicKey: "logistics_capacity",
    validationSpec: logistics,
  });
  store.queueInitialValidation(older.id, {
    baselineMetrics: { profit: 5000, spillageFine: 1000 },
    baselineTrajectory,
  });
  assert.equal(buildResearchAgenda(store.list()).nextPendingValidate?.id, older.id);

  // Lifetime cap blocks queue consumption via beginValidateAttempt.
  const firstAttempt = store.beginValidateAttempt(a.id);
  assert.ok(firstAttempt?.experiment.activeValidationAttempt);
  store.commitValidationAttempt(
    a.id,
    firstAttempt.experiment.activeValidationAttempt!.attemptId,
  );
  let betweenAttempts = store.get(a.id)!;
  betweenAttempts.status = "candidate";
  betweenAttempts.experiment.nextAction = "await_validate";
  store.upsert(betweenAttempts);
  const secondAttempt = store.beginValidateAttempt(a.id);
  assert.ok(secondAttempt?.experiment.activeValidationAttempt);
  store.commitValidationAttempt(
    a.id,
    secondAttempt.experiment.activeValidationAttempt!.attemptId,
  );
  betweenAttempts = store.get(a.id)!;
  betweenAttempts.status = "candidate";
  betweenAttempts.experiment.nextAction = "await_validate";
  store.upsert(betweenAttempts);
  assert.equal(store.beginValidateAttempt(a.id), undefined);
  const afterCap = store.get(a.id)!;
  afterCap.status = "candidate";
  afterCap.experiment.nextAction = "await_validate";
  store.upsert(afterCap);
  assert.ok(
    !buildResearchAgenda(store.list()).pendingValidateCandidates.some(
      (h) => h.id === a.id,
    ),
  );

  // Independent lifecycle: validating A does not touch B gameCount.
  assert.equal(store.get(b.id)?.gameCount, 1);
  store.recordGameTouch(b.id, 6);
  assert.equal(store.get(b.id)?.gameCount, 2);
  assert.equal(store.get(older.id)?.gameCount, 1);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("batch queue verification passed");
