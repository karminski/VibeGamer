import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HypothesisStore,
  type Hypothesis,
  type ValidationCompliance,
  type ValidationSpec,
} from "../src/memory/hypothesisStore.js";
import {
  buildAttribution,
  decideValidation,
} from "../src/validation/attribution.js";
import { compareTrajectories } from "../src/validation/comparability.js";
import { ValidationSupervisor } from "../src/validation/supervisor.js";
import { checkMetricHeadroom } from "../src/validation/headroom.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(dirname, "fixtures", "validation-h364527.json"),
    "utf8",
  ),
) as { baseline: unknown; retest: unknown };

const spec: ValidationSpec = {
  category: "logistics_capacity",
  triggers: ["capacity_increased", "spill_risk"],
  complianceChecks: ["logistics_response"],
  primaryMetric: { name: "spillageFine", direction: "decrease" },
  guardrail: { name: "profit", maxRegressionRatio: 0.1 },
};

const hypothesis = makeHypothesis(spec);
assert.equal(
  checkMetricHeadroom(excerpt({ spillageFine: 0 }), spec).reason,
  "no_headroom",
);
const attribution = buildAttribution(fixture.baseline, fixture.retest);
assert.equal(attribution.deltas.spillageFine, 10420.93);

const noncompliant: ValidationCompliance = {
  pass: false,
  reason: "policy_noncompliance",
  violations: ["deadline_missed:spill_risk"],
  triggerCount: 2,
  resolvedTriggerCount: 0,
};
assert.deepEqual(
  decideValidation({
    hypothesis,
    compliance: noncompliant,
    attribution,
    confounded: false,
  }),
  { decision: "inconclusive", reason: "policy_noncompliance" },
);

const compliant: ValidationCompliance = {
  pass: true,
  reason: "policy_compliant",
  violations: [],
  triggerCount: 2,
  resolvedTriggerCount: 2,
};
const improved = buildAttribution(
  fixture.baseline,
  excerpt({ profit: 28000, spillageFine: 1000 }),
);
assert.equal(
  decideValidation({
    hypothesis,
    compliance: compliant,
    attribution: improved,
    confounded: false,
  }).decision,
  "accepted",
);
assert.equal(
  decideValidation({
    hypothesis,
    compliance: compliant,
    attribution,
    confounded: false,
  }).decision,
  "rejected",
);
assert.equal(
  decideValidation({
    hypothesis,
    compliance: compliant,
    attribution: improved,
    confounded: true,
  }).decision,
  "inconclusive",
);

const supervisor = new ValidationSupervisor(hypothesis);
supervisor.observe(state(1, 0, 0.1, false, 2));
supervisor.observe(state(2, 1, 0.9, true, 2));
assert.match(
  supervisor.checkActions([{ op: "set_time_scale", scale: 2, wait: "day_plus:6" }]) ?? "",
  /unresolved/,
);
supervisor.recordActions(
  [{ op: "buy_wagon", x: 0 }],
  [{ ok: true, op: "buy_wagon" }],
);
assert.equal(
  supervisor.checkActions([{ op: "set_time_scale", scale: 2, wait: "day_plus:6" }]),
  null,
);
supervisor.observe(state(3, 1, 0.2, false, 3));
assert.equal(supervisor.finish().compliance.pass, true);
const facts = supervisor.deterministicFacts();
assert.match(facts, /oilStored=0 不能证明全程无溢出/);
assert.doesNotMatch(facts, /全程零积压零溢出/);

const missed = new ValidationSupervisor(hypothesis);
missed.observe(state(1, 0, 0.1, false, 2));
missed.observe(state(2, 1, 0.9, true, 2));
missed.observe(state(5, 1, 0.95, true, 2));
assert.equal(missed.finish().compliance.pass, false);
assert.match(missed.finish().compliance.violations.join(","), /deadline_missed/);

const unknown = new ValidationSupervisor(hypothesis);
unknown.observe({ values: { day: 1 } });
assert.match(
  unknown.checkActions([
    { op: "set_time_scale", scale: 2, wait: "day_plus:6" },
  ]) ?? "",
  /validation_telemetry_unknown/,
);

const pricingSpec: ValidationSpec = {
  category: "pricing_timing",
  triggers: ["price_spread"],
  complianceChecks: ["assign_higher_price"],
  minPriceSpread: 0.2,
  primaryMetric: { name: "income", direction: "increase" },
  guardrail: { name: "profit", maxRegressionRatio: 0.1 },
};
const pricing = new ValidationSupervisor(makeHypothesis(pricingSpec));
pricing.observe(priceState(10, 1.0, 1.05, 1, 1));
pricing.observe(priceState(11, 1.4, 1.05, 1, 1));
assert.match(
  pricing.checkActions([
    { op: "set_time_scale", scale: 2, wait: "day_plus:3" },
  ]) ?? "",
  /price_spread/,
);
pricing.recordActions(
  [{ op: "assign_wagon_company", company: 0, delta: 1, count: 2 }],
  [{ ok: true, op: "assign_wagon_company" }],
);
pricing.observe(priceState(12, 1.4, 1.05, 3, 0));
// Excerpt/menu states without company prices must not erase mid-game telemetry.
pricing.observe({ values: { day: 13, excerpt: { profit: 1 } } });
assert.equal(pricing.finish().compliance.pass, true);
assert.notEqual(
  pricing.finish().compliance.reason,
  "validation_telemetry_missing",
);
const pricingAttribution = buildAttribution(
  excerpt({ profit: 10000, income: 20000 }),
  excerpt({ profit: 10100, income: 22000 }),
);
assert.equal(
  decideValidation({
    hypothesis: makeHypothesis(pricingSpec),
    compliance: pricing.finish().compliance,
    attribution: pricingAttribution,
    confounded: false,
  }).decision,
  "accepted",
);

assert.equal(
  compareTrajectories(
    {
      firstProducingDay: 10,
      firstInterventionDay: null,
      maxProducingWellCount: 1,
      macroActions: ["buy_rig"],
      openingActions: [{ day: 1, op: "buy_rig", hash: "aaaa" }],
    },
    {
      firstProducingDay: 10,
      firstInterventionDay: 20,
      maxProducingWellCount: 1,
      macroActions: ["buy_rig"],
      openingActions: [{ day: 1, op: "buy_rig", hash: "bbbb" }],
    },
  ).confounded,
  true,
);

// P0.1: not exercised is not confounded; decideValidation keeps distinct reason.
const notExercised = compareTrajectories(
  {
    firstProducingDay: 10,
    firstInterventionDay: 12,
    maxProducingWellCount: 1,
    macroActions: ["buy_wagon"],
    openingActions: [{ day: 1, op: "buy_rig", hash: "aaaa" }],
  },
  {
    firstProducingDay: 10,
    firstInterventionDay: null,
    maxProducingWellCount: 1,
    macroActions: ["buy_rig"],
    openingActions: [{ day: 1, op: "buy_rig", hash: "aaaa" }],
  },
);
assert.equal(notExercised.confounded, false);
assert.deepEqual(notExercised.reasons, ["strategy_not_exercised"]);
assert.equal(
  decideValidation({
    hypothesis,
    compliance: {
      pass: null,
      reason: "strategy_not_exercised",
      violations: [],
      triggerCount: 0,
      resolvedTriggerCount: 0,
    },
    attribution: improved,
    confounded: false,
    comparabilityReasons: notExercised.reasons,
  }).reason,
  "strategy_not_exercised",
);

// P0.3: risk clearing must not resolve capacity_increased.
const logisticsResolve = new ValidationSupervisor(hypothesis);
logisticsResolve.observe(state(1, 0, 0.1, false, 2));
// capacity_increased via producing well count rising
logisticsResolve.observe(state(2, 1, 0.1, false, 2));
// spill_risk
logisticsResolve.observe(state(3, 1, 0.9, true, 2));
// Risk clears (fill 0.8 < 0.85, no spill) but fill stays >= 0.75 so
// resolveSafeCapacityChecks does not auto-clear capacity_increased.
logisticsResolve.observe(state(4, 1, 0.8, false, 2));
const cleared = logisticsResolve.finish();
assert.equal(cleared.compliance.triggerCount, 2);
assert.equal(cleared.compliance.resolvedTriggerCount, 1);
assert.match(cleared.compliance.violations.join(","), /unresolved:capacity_increased/);
assert.equal(cleared.compliance.pass, false);

verifyV1Migration();
console.log("validation verification passed");

function makeHypothesis(validationSpec: ValidationSpec): Hypothesis {
  return {
    id: "h_20260716_364527",
    status: "validating",
    claim: "产油后运输能力必须跟上产量",
    rationale: "避免溢出罚款",
    constraints: "出现风险时优先处理物流",
    sourceGameId: "explore_fixture",
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
    topicKey: validationSpec.category,
    bornAtGameIndex: 1,
    reviewGameIndex: 1,
    reviewBatchRank: 0,
    gameCount: 1,
    lastGameIndex: 1,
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
    validationSpec,
    validation: {
      seed: "3686640820",
      baselineProfit: 27530,
      retestProfit: null,
      delta: null,
      decision: null,
    },
  };
}

function priceState(
  day: number,
  leftPrice: number,
  rightPrice: number,
  leftWagons: number,
  rightWagons: number,
): unknown {
  return {
    values: {
      day,
      field: {
        companies: [
          { id: 0, oilPrice: leftPrice, wagonsOperating: leftWagons },
          { id: 1, oilPrice: rightPrice, wagonsOperating: rightWagons },
        ],
      },
      opsSignals: {
        anyNearSpill: false,
        maxRigOilFill: 0,
        wagonCount: leftWagons + rightWagons,
        producingWellCount: 1,
        upgradingPipeCount: 0,
      },
    },
  };
}

function excerpt(values: Record<string, number>): unknown {
  return { values: { excerpt: values } };
}

function state(
  day: number,
  producingWellCount: number,
  maxRigOilFill: number,
  anyNearSpill: boolean,
  wagonCount: number,
): unknown {
  return {
    values: {
      day,
      opsSignals: {
        producingWellCount,
        producingRigCount: producingWellCount,
        maxRigOilFill,
        maxOverflowTimer: anyNearSpill ? 1 : 0,
        anyNearSpill,
        wagonCount,
        sumPipeFlowOil: producingWellCount * 10,
        upgradingPipeCount: 0,
      },
    },
  };
}

function verifyV1Migration(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turmoil-validation-"));
  try {
    fs.writeFileSync(
      path.join(dir, "hypotheses.json"),
      JSON.stringify({
        version: 1,
        hypotheses: [
          {
            ...makeHypothesis(spec),
            validationSpec: undefined,
            status: "rejected",
            validation: {
              seed: "1",
              baselineProfit: 10,
              retestProfit: 9,
              delta: -1,
              decision: "rejected",
            },
          },
        ],
      }),
    );
    const store = new HypothesisStore(dir);
    const loaded = store.load();
    assert.equal(loaded.version, 4);
    assert.equal(loaded.hypotheses[0]?.experiment.maxPolicyRetries, 1);
    assert.equal(loaded.hypotheses[0]?.validation.confounded, false);
    store.markInconclusive("h_20260716_364527", 9, {
      reason: "legacy_reanalysis",
    });
    assert.equal(store.get("h_20260716_364527")?.status, "inconclusive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
