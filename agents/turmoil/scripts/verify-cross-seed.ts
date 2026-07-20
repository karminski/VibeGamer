import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { buildHypothesisInjection } from "../src/memory/inject.js";
import { HypothesisStore } from "../src/memory/hypothesisStore.js";
import { buildResearchAgenda } from "../src/memory/researchAgenda.js";
import {
  decideCrossSeedConfirmation,
  decideValidation,
} from "../src/validation/attribution.js";
import type { ValidationCompliance } from "../src/memory/hypothesisStore.js";
import type { ValidationSpec } from "../src/memory/hypothesisStore.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turmoil-cross-seed-"));
try {
  const store = new HypothesisStore(dir);
  const spec: ValidationSpec = {
    category: "logistics_capacity",
    triggers: ["capacity_increased", "spill_risk"],
    complianceChecks: ["logistics_response"],
    primaryMetric: { name: "spillageFine", direction: "decrease" },
    guardrail: { name: "profit", maxRegressionRatio: 0.1 },
  };
  const candidate = store.createCandidate({
    claim: "产油后立即补充马车避免溢出",
    rationale: "降低罚款",
    constraints: "出现溢出风险时优先物流",
    sourceGameId: "explore_x",
    bornAtGameIndex: 1,
    seed: "1111222233",
    baselineProfit: 20000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  assert.equal(candidate.bornAtGameIndex, 1);
  assert.equal(candidate.gameCount, 1);
  store.recordGameTouch(candidate.id, 2);
  assert.equal(store.get(candidate.id)?.gameCount, 2);
  assert.equal(store.get(candidate.id)?.lastGameIndex, 2);

  const compliancePass: ValidationCompliance = {
    pass: true,
    reason: "policy_compliant",
    violations: [],
    triggerCount: 2,
    resolvedTriggerCount: 2,
  };
  // OR promotion: same-seed accept enters playbook immediately.
  const sameSeedAccept = store.createCandidate({
    claim: "同种子通过即进 playbook",
    rationale: "OR 规则",
    constraints: "仅验证物流响应",
    sourceGameId: "explore_or",
    bornAtGameIndex: 2,
    seed: "3333444455",
    baselineProfit: 15000,
    topicKey: "logistics_capacity",
    validationSpec: spec,
  });
  store.markValidated(sameSeedAccept.id, 18000, {
    compliance: compliancePass,
    attribution: {
      baseline: { profit: 15000, spillageFine: 5000 },
      retest: { profit: 18000, spillageFine: 500 },
      deltas: { profit: 3000, spillageFine: -4500 },
    },
    confounded: false,
    reason: "primary_metric_improved",
  });
  assert.equal(store.get(sameSeedAccept.id)?.status, "validated");
  assert.equal(store.get(sameSeedAccept.id)?.experiment.nextAction, "accept");
  assert.equal(
    buildResearchAgenda(store.list()).nextCrossSeed?.id === sameSeedAccept.id,
    false,
  );
  const orInject = buildHypothesisInjection({
    validated: store.validated(),
    budgetChars: 4000,
  });
  assert.match(orInject.text, /同种子通过即进 playbook/);

  // Legacy provisional path still queues cross-seed confirmation.
  store.markProvisionallyValidated(candidate.id, 24000, {
    compliance: compliancePass,
    attribution: {
      baseline: { profit: 20000, spillageFine: 8000 },
      retest: { profit: 24000, spillageFine: 1000 },
      deltas: { profit: 4000, spillageFine: -7000 },
    },
    confounded: false,
    reason: "primary_metric_improved",
  });

  const provisional = store.get(candidate.id);
  assert.equal(provisional?.status, "provisionally_validated");
  const inject = buildHypothesisInjection({
    validated: store.validated().filter((h) => h.id === candidate.id),
    budgetChars: 4000,
  });
  assert.doesNotMatch(inject.text, /产油后立即补充马车/);

  const agenda = buildResearchAgenda(store.list());
  assert.equal(agenda.nextCrossSeed?.id, candidate.id);

  assert.equal(
    decideCrossSeedConfirmation({
      compliance: compliancePass,
      reviewReady: true,
      abandoned: false,
    }).decision,
    "accepted",
  );
  assert.equal(
    decideCrossSeedConfirmation({
      compliance: {
        pass: null,
        reason: "strategy_not_exercised",
        violations: [],
        triggerCount: 0,
        resolvedTriggerCount: 0,
      },
      reviewReady: true,
      abandoned: false,
    }).reason,
    "strategy_not_exercised",
  );

  // Same-seed metric/guardrail logic can reject a hard map, but cross-seed
  // confirmation must still promote on compliance alone.
  const sameSeedDecision = decideValidation({
    hypothesis: provisional!,
    compliance: compliancePass,
    attribution: {
      baseline: { profit: 20000, spillageFine: 8000 },
      retest: { profit: 1000, spillageFine: 50 },
      deltas: { profit: -19000, spillageFine: -7950 },
    },
    confounded: false,
  });
  assert.equal(sameSeedDecision.decision, "rejected");
  assert.equal(
    decideCrossSeedConfirmation({
      compliance: compliancePass,
      reviewReady: true,
      abandoned: false,
    }).decision,
    "accepted",
  );

  store.promoteValidated(candidate.id, {
    sourceSeed: "1111222233",
    confirmSeed: "9999888877",
    compliance: compliancePass,
    reason: "cross_seed_compliance_passed",
  });
  assert.equal(store.get(candidate.id)?.status, "validated");
  assert.ok(store.validated().some((h) => h.id === candidate.id));
  assert.ok(store.validated().some((h) => h.id === sameSeedAccept.id));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("cross-seed verification passed");
