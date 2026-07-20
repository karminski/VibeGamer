import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HiddenEvalStore } from "../src/evaluation/hiddenEval.js";
import { buildHypothesisInjection } from "../src/memory/inject.js";
import {
  parseSeedList,
  SeedRegistry,
} from "../src/memory/seedRegistry.js";
import { markSessionNonGeneralization } from "../src/memory/session.js";
import type { Hypothesis } from "../src/memory/hypothesisStore.js";
import {
  budgetExceeded,
  LearningCurve,
} from "../src/metrics/learningCurve.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- parseSeedList ---
assert.deepEqual(parseSeedList(""), []);
assert.deepEqual(parseSeedList("0123456789, 1111111111 2222222222"), [
  "0123456789",
  "1111111111",
  "2222222222",
]);
assert.deepEqual(parseSeedList("bad,0123456789,0123456789"), ["0123456789"]);

// --- SeedRegistry roles ---
{
  const dir = tmpDir("vg-p1-reg-");
  const reg = new SeedRegistry(dir, {
    hiddenSeedsEnv: "9999999999,8888888888",
    selectionSeedsEnv: "7777777777",
  });
  assert.deepEqual(reg.hiddenSeeds(), ["9999999999", "8888888888"]);
  assert.equal(reg.roleOf("9999999999"), "hidden");
  reg.observeTrain("0123456789");
  reg.observeTrain("9999999999"); // must not enter train
  assert.equal(reg.roleOf("0123456789"), "train");
  assert.ok(!reg.load().train.includes("9999999999"));
  reg.observeSelection("0123456789");
  assert.equal(reg.roleOf("0123456789"), "selection");
  assert.equal(reg.peekNextHidden(), "9999999999");
  reg.advanceHiddenCursor();
  assert.equal(reg.peekNextHidden(), "8888888888");
}

// --- HiddenEvalStore host-only discipline ---
{
  const dir = tmpDir("vg-p1-hid-");
  const reg = new SeedRegistry(dir, { hiddenSeedsEnv: "5555555555" });
  const store = new HiddenEvalStore(dir);
  assert.equal(
    store.shouldRun({
      registry: reg,
      gamesPlayed: 5,
      everyN: 5,
      nonGeneralization: false,
      enabled: true,
    }),
    true,
  );
  assert.equal(
    store.shouldRun({
      registry: reg,
      gamesPlayed: 5,
      everyN: 5,
      nonGeneralization: true,
      enabled: true,
    }),
    false,
    "--seed refinement must skip hidden scoring",
  );
  store.append({
    ts: new Date().toISOString(),
    gameId: "h1",
    gameIndex: 1,
    seed: "5555555555",
    profit: 100,
    stopReason: "excerpt",
    runId: "r1",
    runDir: dir,
    hypothesisIdsInjected: ["h_a"],
    tipIdsInjected: [],
    nonGeneralization: false,
  });
  store.append({
    ts: new Date().toISOString(),
    gameId: "h2",
    gameIndex: 2,
    seed: "5555555555",
    profit: 50,
    stopReason: "excerpt",
    runId: "r2",
    runDir: dir,
    hypothesisIdsInjected: ["h_a", "h_b"],
    tipIdsInjected: [],
    nonGeneralization: true, // must not pollute summary
  });
  const summary = store.summarize();
  assert.equal(summary.count, 1);
  assert.equal(summary.meanProfit, 100);
  assert.equal(summary.hypothesisStability.h_a, 1);
  assert.equal(summary.hypothesisStability.h_b, undefined);
  // Prompt must never include host summary fields as agent content.
  const prompt = buildHypothesisInjection({
    validated: [],
    budgetChars: 2000,
    hiddenStability: summary.hypothesisStability,
  }).text;
  assert.ok(!prompt.includes("hiddenMean"));
  assert.ok(!hypothesisStabilityLeaks(prompt, summary.hypothesisStability));
}

function hypothesisStabilityLeaks(
  prompt: string,
  stability: Record<string, number>,
): boolean {
  // Scores themselves should not appear as bare ranking metadata lines.
  return Object.values(stability).some((score) =>
    prompt.includes(`stability:${score}`),
  );
}

// --- inject ranking prefers hidden stability ---
{
  const mk = (id: string, delta: number, updatedAt: string): Hypothesis =>
    ({
      id,
      status: "validated",
      claim: `claim ${id}`,
      rationale: "r",
      updatedAt,
      validation: { delta, seed: "0123456789", baselineProfit: 0 },
      experiment: { evidence: {} },
    }) as Hypothesis;
  const a = mk("h_low_stab", 99, "2026-01-02T00:00:00.000Z");
  const b = mk("h_high_stab", 1, "2026-01-01T00:00:00.000Z");
  const inj = buildHypothesisInjection({
    validated: [a, b],
    budgetChars: 8000,
    hiddenStability: { h_high_stab: 5, h_low_stab: -2 },
  });
  assert.deepEqual(inj.injectedIds.slice(0, 2), ["h_high_stab", "h_low_stab"]);
}

// --- LearningCurve + budget ---
{
  const dir = tmpDir("vg-p1-curve-");
  const curve = new LearningCurve(dir);
  const point = curve.buildPoint({
    game: {
      ts: new Date().toISOString(),
      gameIndex: 1,
      gameId: "g1",
      mode: "explore",
      seed: "0123456789",
      profit: 42,
      stopReason: "excerpt",
      runId: "r",
      runDir: dir,
      hypothesisIdsInjected: [],
    },
    games: [
      {
        ts: new Date().toISOString(),
        gameIndex: 1,
        gameId: "g1",
        mode: "explore",
        seed: "0123456789",
        profit: 42,
        stopReason: "excerpt",
        runId: "r",
        runDir: dir,
        hypothesisIdsInjected: [],
      },
    ],
    hypotheses: [],
    tipActiveCount: 0,
    hiddenSummary: {
      count: 0,
      meanProfit: null,
      peakProfit: null,
      latestProfit: null,
      seedsEvaluated: [],
      hypothesisStability: {},
    },
    tipStarvationGames: 0,
    nonGeneralization: false,
    sPeakHiddenMean: null,
  });
  assert.equal(point.sPeakTrain, 42);
  curve.append(point);
  const exported = curve.export();
  assert.ok(fs.existsSync(exported.csvPath));
  assert.ok(fs.existsSync(exported.jsonPath));
  assert.equal(exported.points.length, 1);

  assert.equal(
    budgetExceeded({
      startedAtMs: Date.now() - 1000,
      timeBudgetHours: 0,
      gamesPlayed: 10,
      maxGames: 10,
    }).exceeded,
    true,
  );
  assert.equal(
    budgetExceeded({
      startedAtMs: Date.now() - 3_600_000,
      timeBudgetHours: 0.5,
      gamesPlayed: 0,
      maxGames: 0,
    }).exceeded,
    true,
  );
  assert.equal(
    budgetExceeded({
      startedAtMs: Date.now(),
      timeBudgetHours: 0,
      gamesPlayed: 3,
      maxGames: 0,
    }).exceeded,
    false,
  );
}

// --- non-generalization meta ---
{
  const dir = tmpDir("vg-p1-meta-");
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ id: "t", createdAt: new Date().toISOString() }),
    "utf8",
  );
  const meta = markSessionNonGeneralization(dir, "0123456789");
  assert.equal(meta.nonGeneralization, true);
  assert.equal(meta.refinementSeed, "0123456789");
}

// --- terminal chart smoke (no throw) ---
{
  const { printLearningCurveTerminal } = await import(
    "../src/metrics/terminalChart.js"
  );
  printLearningCurveTerminal([
    {
      ts: new Date().toISOString(),
      gameIndex: 1,
      mode: "explore",
      seed: "0123456789",
      profit: 10,
      sPeakTrain: 10,
      sPeakHiddenMean: null,
      hiddenMeanProfit: null,
      hiddenCount: 0,
      validatedCount: 0,
      tipActiveCount: 0,
      selectionAcceptRate: null,
      effectiveValidateRate: null,
      inconclusiveRate: null,
      tipStarvationGames: 0,
      nonGeneralization: false,
    },
    {
      ts: new Date().toISOString(),
      gameIndex: 2,
      mode: "explore",
      seed: "0123456789",
      profit: 30,
      sPeakTrain: 30,
      sPeakHiddenMean: 20,
      hiddenMeanProfit: 20,
      hiddenCount: 1,
      validatedCount: 1,
      tipActiveCount: 0,
      selectionAcceptRate: 1,
      effectiveValidateRate: 0.5,
      inconclusiveRate: 0,
      tipStarvationGames: 0,
      nonGeneralization: false,
    },
  ]);
}

console.log("verify-p1: ok");
