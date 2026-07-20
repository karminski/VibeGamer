import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { replayMemory } from "../src/memory/replayMemory.js";
import { parseReviewTips } from "../src/memory/review.js";
import { TipStore, type Tip } from "../src/memory/tipStore.js";
import { runTool } from "../src/agent/tools.js";
import type { GameOps } from "../src/game/GameOps.js";
import {
  buildTipConflictGraph,
  planAdaptiveRunC,
  planTipValidationBundle,
  settleAfterRunC,
  updateManifestRun,
} from "../src/validation/tips/bundlePlanner.js";
import { DecisionLedger } from "../src/validation/tips/decisionLedger.js";
import { analyzeTerminalEconomics } from "../src/validation/tips/economicAnalyzers.js";
import { TipManifestStore } from "../src/validation/tips/manifestStore.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "turmoil-tip-"));
const store = new TipStore(root);
assert.equal(
  parseReviewTips(
    JSON.stringify({
      tips: [
        {
          decisionKey: "opening_storage",
          title: "开局油罐",
          tip: "有早期溢出风险时建油罐",
          trigger: "首井产油且运力不足",
          action: "buy_silo",
          expectedEffect: "降低溢出罚款",
          phase: "opening",
          conditions: ["现金充足"],
          primaryMetric: { name: "profit", direction: "increase" },
          guardrails: [{ name: "profit", maxRegressionRatio: 0.1 }],
          resources: ["cash", "storage"],
          actions: ["buy_silo"],
          metrics: ["profit"],
          trajectoryImpact: "local",
          estimatedRiskRatio: 0.02,
        },
      ],
    }),
  ).length,
  1,
);

const silo = store.create(tipDraft("opening_storage", "开局建造一个油罐", {
  actions: ["buy_silo"],
  resources: ["cash", "storage"],
  trajectoryImpact: "local",
  estimatedRiskRatio: 0.03,
}));
const duplicate = store.create(
  tipDraft("opening_storage", "开局建造一个油罐", {
    actions: ["buy_silo"],
    resources: ["cash", "storage"],
    trajectoryImpact: "local",
    estimatedRiskRatio: 0.03,
  }),
);
assert.equal(duplicate.id, silo.id, "near-identical tip should merge");
assert.equal(store.list().length, 1);

store.changeStatus(silo.id, "active", { reason: "fixture promotion" });
store.applyEvidence(
  silo.id,
  { gameIndex: 1, opportunities: 0, eligibleWithoutUse: 0, quality: "passive" },
  { passive: true },
);
assert.equal(store.get(silo.id)?.status, "active", "no opportunity must not demote");
store.applyEvidence(
  silo.id,
  { gameIndex: 2, opportunities: 6, eligibleWithoutUse: 6, quality: "passive" },
  { passive: true },
);
assert.equal(store.get(silo.id)?.status, "experimental");
store.applyEvidence(
  silo.id,
  { gameIndex: 3, opportunities: 4, eligibleWithoutUse: 4, quality: "passive" },
  { passive: true },
);
assert.equal(store.get(silo.id)?.status, "shadow");

const pipe = store.create(tipDraft("small_well_pipe", "小油井优先复用管道", {
  actions: ["buy_pipe", "toggle_elbow"],
  resources: ["cash", "pipe"],
  trajectoryImpact: "local",
  estimatedRiskRatio: 0.02,
}));
const replacement = store.create(
  tipDraft("small_well_pipe_v2", "确认储量较小时复用已有管道", {
    actions: ["buy_pipe", "toggle_elbow"],
    resources: ["cash", "pipe"],
    trajectoryImpact: "local",
    estimatedRiskRatio: 0.02,
  }),
);
store.supersede(pipe.id, replacement.id, { reason: "scope refinement" });
assert.equal(store.get(pipe.id)?.status, "superseded");
assert.equal(store.list().length, 3, "superseded tip must remain as tombstone");

const global = store.create(
  tipDraft("opening_trajectory", "开局先扩张物流", {
    actions: ["buy_wagon"],
    resources: ["cash"],
    trajectoryImpact: "global",
    estimatedRiskRatio: 0.05,
  }),
);
const sameSlot = store.create(
  tipDraft("opening_trajectory", "开局先保留现金", {
    actions: ["take_loan"],
    resources: ["cash"],
    trajectoryImpact: "global",
    estimatedRiskRatio: 0.05,
  }),
);
const graph = buildTipConflictGraph([global, sameSlot, replacement]);
assert(graph.get(global.id)?.has(sameSlot.id));
assert.equal(
  planTipValidationBundle([global, sameSlot, replacement], {
    seed: "0123456789",
    riskBudgetRatio: 0.1,
    minLocalTips: 3,
  }),
  null,
  "planner with minLocalTips=3 should wait for at least three local tips",
);
const coldStart = planTipValidationBundle([global, sameSlot, replacement], {
  seed: "0123456789",
  riskBudgetRatio: 0.1,
});
assert(coldStart, "default minLocalTips=1 enables cold-start with one local tip");
assert.equal(
  coldStart.members.filter((member) => member.trajectoryImpact === "local")
    .length,
  1,
);
const manifest = planTipValidationBundle(
  [global, sameSlot, replacement],
  { seed: "0123456789", riskBudgetRatio: 0.1, minLocalTips: 1 },
);
assert(manifest);
assert(manifest.members.filter((member) => member.trajectoryImpact === "global").length <= 1);
assert(manifest.estimatedRiskRatio <= 0.1);
assert.equal(manifest.runs.length, 2);
const manifestStore = new TipManifestStore(root);
manifestStore.upsert(manifest);
assert.equal(manifestStore.active()?.batchId, manifest.batchId);
let progressed = updateManifestRun(manifest, "A", {
  gameId: "a",
  profit: 1000,
});
progressed = updateManifestRun(progressed, "B", {
  gameId: "b",
  profit: 1010,
});
const withC = planAdaptiveRunC(progressed, {
  treatmentDelta: 10,
  guardrailBreached: false,
  confounded: false,
});
assert.equal(withC.runs.length, 3);
const uncertain = settleAfterRunC(
  updateManifestRun(withC, "C", { gameId: "c", profit: 1015 }),
  { discriminatorDelta: 15, guardrailBreached: false },
);
assert.equal(uncertain.status, "uncertain");

const runDir = path.join(root, "run");
const ledger = new DecisionLedger(runDir, "fixture");
ledger.recordActionBatch({
  step: 1,
  before: state({ money: 1000, oilStored: 0, anyNearSpill: true }),
  actions: [
    {
      op: "buy_silo",
      x: 0,
      tipAttribution: {
        tipId: silo.id,
        decisionKey: silo.decisionKey,
        role: "treatment",
      },
    },
  ],
  results: [{ op: "buy_silo", ok: true }],
  after: state({ money: 850, oilStored: 20, anyNearSpill: false }),
});
ledger.recordActionBatch({
  step: 2,
  before: state({ money: 850, wellsKnownCount: 0 }),
  actions: [{ op: "buy_mole", x: 0, depth: 100 }],
  results: [{ op: "buy_mole", ok: true }],
  after: state({ money: 750, wellsKnownCount: 1 }),
});
const report = analyzeTerminalEconomics({
  ledger: ledger.snapshot(),
  excerptState: {
    values: {
      excerpt: {
        profit: 500,
        income: 1500,
        spendings: 1000,
        spillageFine: 25,
        interest: 10,
      },
    },
  },
});
assert.deepEqual(
  report.analyzers.map((entry) => entry.analyzer),
  ["storage", "pipe", "exploration", "pricing", "cashflow"],
);
const storage = report.analyzers[0]!;
assert(storage.utilizationCount > 0, "silo was used");
assert(
  storage.localNetValue != null && storage.localNetValue < 0,
  "utilization alone must not imply positive net value",
);
assert.equal(report.analyzers[2]?.utilizationCount, 1);

let submitted = 0;
const guarded = (await runTool(
  {
    getState: async () => ({ values: { money: 50 } }),
    submitActions: async (actions) => {
      submitted += actions.length;
      return actions.map((action) => ({ op: action.op, ok: true }));
    },
  } as unknown as GameOps,
  "submit_actions",
  JSON.stringify({
    actions: [
      {
        op: "buy_silo",
        x: 0,
        tipAttribution: {
          tipId: silo.id,
          decisionKey: silo.decisionKey,
          role: "treatment",
        },
      },
    ],
  }),
  {
    tipValidationGuardrail: { minimumCash: 100, deadlockGuardrail: true },
  },
)) as { results: Array<{ error?: string }> };
assert.equal(guarded.results[0]?.error, "tip_cash_guardrail");
assert.equal(submitted, 0);

const beforeRepair = replayMemory(root);
assert.equal(beforeRepair.duplicateEventIds.length, 0);
assert.equal(beforeRepair.invalidEvents.length, 0);
assert.equal(beforeRepair.snapshotMatches.tips, true);
fs.writeFileSync(
  path.join(root, "tips.json"),
  JSON.stringify({ version: 1, tips: [] }),
  "utf8",
);
const repaired = replayMemory(root, { repair: true });
assert.equal(repaired.invalidEvents.length, 0);
assert(store.list().length > 0, "WAL replay should recover a half-write snapshot");
const auditPath = path.join(root, "iterations.jsonl");
const firstAudit = fs
  .readFileSync(auditPath, "utf8")
  .split(/\r?\n/)
  .find((line) => line.includes('"type":"memory_audit"'));
assert(firstAudit);
fs.appendFileSync(auditPath, `${firstAudit}\n`, "utf8");
assert.equal(replayMemory(root).duplicateEventIds.length, 1);

console.log(
  JSON.stringify(
    {
      ok: true,
      tips: store.list().length,
      auditEvents: store.audit.read().length,
      bundleMembers: manifest.members.length,
      analyzers: report.analyzers.length,
    },
    null,
    2,
  ),
);

function tipDraft(
  decisionKey: string,
  tip: string,
  impact: Tip["impact"],
): Omit<
  Tip,
  "id" | "status" | "evidence" | "competitorIds" | "createdAt" | "updatedAt"
> {
  return {
    decisionKey,
    title: tip,
    tip,
    trigger: "条件满足时",
    action: tip,
    expectedEffect: "提高局部经济性",
    scope: { phase: "opening", conditions: ["资金允许"] },
    primaryMetric: { name: "profit", direction: "increase" },
    guardrails: [{ name: "profit", maxRegressionRatio: 0.1 }],
    impact,
    sourceGameId: "fixture",
  };
}

function state(input: {
  money?: number;
  oilStored?: number;
  anyNearSpill?: boolean;
  wellsKnownCount?: number;
}): unknown {
  return {
    values: {
      money: input.money,
      oilStored: input.oilStored,
      opsSignals: { anyNearSpill: input.anyNearSpill },
      field: {
        wellsKnown: Array.from(
          { length: input.wellsKnownCount ?? 0 },
          (_, id) => ({ id }),
        ),
      },
      silos: [],
      rigs: [],
      pipes: [],
    },
  };
}
