import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateSelectionGate,
  scoreCandidate,
} from "../src/skillopt/gate.js";
import {
  harvestSession,
  shouldTriggerOptimize,
  splitMinibatches,
} from "../src/skillopt/harvest.js";
import { buildPlaybookInjection } from "../src/skillopt/injectSkill.js";
import { runSkillOptOffline } from "../src/skillopt/runOffline.js";
import {
  SkillArtifactStore,
  extractProtectedLessons,
} from "../src/memory/skillArtifact.js";

function tmpSession(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-p2-"));
  fs.writeFileSync(
    path.join(dir, "hypotheses.json"),
    JSON.stringify({
      version: 4,
      hypotheses: [
        {
          id: "h1",
          status: "validated",
          claim: "Buy 2 wagons early",
          constraints: "opening",
          rationale: "mobility",
          updatedAt: "2026-01-02T00:00:00.000Z",
          validation: {
            seed: "0123456789",
            baselineProfit: 100,
            retestProfit: 140,
            delta: 40,
            decision: "accepted",
          },
          experiment: { evidence: { selectionSeeds: ["0123456789"] } },
        },
        {
          id: "h2",
          status: "rejected",
          claim: "Never sell oil",
          constraints: "",
          rationale: "bad",
          updatedAt: "2026-01-03T00:00:00.000Z",
          validation: {
            seed: "0123456789",
            baselineProfit: 100,
            retestProfit: 20,
            delta: -80,
            decision: "rejected",
            reason: "metric_regressed",
          },
          experiment: { evidence: {} },
        },
        {
          id: "h3",
          status: "inconclusive",
          claim: "Price spike always",
          constraints: "",
          rationale: "x",
          updatedAt: "2026-01-04T00:00:00.000Z",
          validation: {
            seed: "1111111111",
            reason: "strategy_not_exercised",
          },
          experiment: { evidence: {} },
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "tips.json"),
    JSON.stringify({
      version: 1,
      tips: [
        {
          id: "t1",
          decisionKey: "sell_early",
          status: "active",
          title: "Sell early",
          tip: "sell when tank full",
          trigger: "tank_full",
          action: "sell_oil",
          scope: { phase: "any", conditions: [] },
          expectedEffect: "cash",
          primaryMetric: { name: "cash", direction: "up" },
          evidence: { confidence: 0.8 },
        },
        {
          id: "t2",
          decisionKey: "bad_tip",
          status: "shadow",
          title: "Bad tip",
          tip: "ignore cash",
          trigger: "any",
          action: "noop",
          scope: { phase: "any", conditions: [] },
          expectedEffect: "x",
          primaryMetric: { name: "cash", direction: "up" },
          evidence: { confidence: 0.1 },
        },
      ],
    }),
    "utf8",
  );
  const games = [];
  for (let i = 1; i <= 22; i++) {
    games.push({
      ts: new Date().toISOString(),
      gameIndex: i,
      gameId: `g${i}`,
      mode: "explore",
      seed: "0123456789",
      profit: 50 + i,
      stopReason: i % 7 === 0 ? "abandoned" : "excerpt",
      runId: `r${i}`,
      runDir: dir,
      hypothesisIdsInjected: [],
    });
  }
  fs.writeFileSync(
    path.join(dir, "games.jsonl"),
    games.map((g) => JSON.stringify(g)).join("\n") + "\n",
    "utf8",
  );
  return dir;
}

// --- gate strict > ---
{
  const tie = evaluateSelectionGate(
    { selectionScore: 1, hiddenScore: 100 },
    { selectionScore: 1, hiddenScore: 100 },
    { hiddenRegressionMax: 0.05, allowBootstrap: false },
  );
  assert.equal(tie.accept, false);
  assert.equal(tie.reason, "selection_tie_reject");

  const win = evaluateSelectionGate(
    { selectionScore: 1, hiddenScore: 100 },
    { selectionScore: 1.2, hiddenScore: 98 },
    { hiddenRegressionMax: 0.05, allowBootstrap: false },
  );
  assert.equal(win.accept, true);

  const hiddenDrop = evaluateSelectionGate(
    { selectionScore: 1, hiddenScore: 100 },
    { selectionScore: 2, hiddenScore: 90 },
    { hiddenRegressionMax: 0.05, allowBootstrap: false },
  );
  assert.equal(hiddenDrop.accept, false);
}

// --- harvest + minibatch split ---
{
  const dir = tmpSession();
  const harvest = harvestSession(dir, { failureOnly: true, batchSize: 40 });
  assert.ok(harvest.failures.length >= 6);
  assert.ok(harvest.validatedHypotheses.length >= 1);
  const batches = splitMinibatches(harvest.failures, 8);
  assert.ok(batches.length >= 1);
  assert.ok(batches[0]!.length <= 8);

  const trigger = shouldTriggerOptimize({
    harvest,
    lastOptimizeGameIndex: 0,
    triggerGames: 20,
    minFailures: 6,
  });
  assert.equal(trigger.shouldOptimize, true);
}

// --- offline promote + inject best_skill ---
{
  const dir = tmpSession();
  const first = runSkillOptOffline(dir, {
    triggerGames: 20,
    minFailures: 6,
    batchSize: 40,
    minibatchSize: 8,
    editBudget: 4,
    maxChars: 8000,
    hiddenRegressionMax: 0.05,
    failureOnly: true,
    force: true,
    dryRun: true,
  });
  assert.equal(first.skipped, false);
  assert.equal(first.promoted, true);
  assert.ok(first.version != null);
  const store = new SkillArtifactStore(dir);
  const best = store.readBest();
  assert.ok(best && best.includes("Turmoil Skill Playbook"));
  assert.ok(extractProtectedLessons(best!).length >= 0);

  const inj = buildPlaybookInjection({
    memoryDir: dir,
    validated: [],
    tips: [],
    budgetChars: 4000,
    injectBestSkill: true,
  });
  assert.equal(inj.source, "best_skill");
  assert.ok(inj.text.includes("best_skill") || inj.text.includes("Playbook"));

  // Second run with same scores → may reject on tie / non-improvement.
  const second = runSkillOptOffline(dir, {
    triggerGames: 0,
    minFailures: 1,
    batchSize: 40,
    minibatchSize: 8,
    editBudget: 4,
    maxChars: 8000,
    hiddenRegressionMax: 0.05,
    failureOnly: true,
    force: true,
    dryRun: true,
  });
  assert.equal(second.skipped, false);
  // Candidate written even if rejected.
  assert.ok(second.version != null);

  // Rollback
  store.rollback(first.version!);
  assert.equal(store.loadManifest().bestVersion, first.version);
}

// --- scoreCandidate smoke ---
{
  const s = scoreCandidate({
    harvestSelectionProxy: 10,
    harvestHiddenMean: 50,
    editCount: 3,
    antiPatternCount: 4,
  });
  assert.ok(s.selectionScore != null && s.selectionScore > 10);
}

console.log("verify-p2: ok");
