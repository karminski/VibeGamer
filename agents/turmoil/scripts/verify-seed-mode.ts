import assert from "node:assert/strict";
import { bootIntoOilField } from "../src/memory/boot.js";
import {
  canonicalSeed,
  summarizeSessionSeeds,
} from "../src/memory/gameLog.js";
import {
  parseMemoryCliArgs,
  resolveExploreBoot,
  resolveTipBundleSeed,
} from "../src/memory/session.js";
import { planTipValidationBundle } from "../src/validation/tips/bundlePlanner.js";
import type { Tip } from "../src/memory/tipStore.js";
import type { GameOps } from "../src/game/GameOps.js";
import type { GameAction, GameState } from "../src/game/types.js";

// --- CLI parsing ---
assert.equal(parseMemoryCliArgs([]).seed, undefined);
assert.equal(
  parseMemoryCliArgs(["--seed", "0123456789"]).seed,
  "0123456789",
);
assert.equal(
  parseMemoryCliArgs(["--fresh", "demo", "--seed", "0123456789"]).seed,
  "0123456789",
);
assert.equal(
  parseMemoryCliArgs(["--memory", "turn-4", "--seed", "9876543210"]).memory,
  "turn-4",
);
assert.throws(
  () => parseMemoryCliArgs(["--seed"]),
  /requires a 10-digit seed/,
);
assert.throws(
  () => parseMemoryCliArgs(["--seed", "123"]),
  /exactly 10 digits/,
);
assert.throws(
  () => parseMemoryCliArgs(["--seed", "abcdefghij"]),
  /exactly 10 digits/,
);

// --- Boot / Tip seed resolution ---
assert.deepEqual(resolveExploreBoot({ requestedSeed: null }), {
  mode: "random",
});
assert.deepEqual(resolveExploreBoot({ requestedSeed: "0123456789" }), {
  mode: "fixed",
  fixedSeed: "0123456789",
});
assert.equal(
  resolveTipBundleSeed({
    requestedSeed: "0123456789",
    lastGameSeed: "1111111111",
  }),
  "0123456789",
  "requested seed must win over last game (e.g. after cross-seed confirm)",
);
assert.equal(
  resolveTipBundleSeed({
    requestedSeed: null,
    lastGameSeed: "1111111111",
  }),
  "1111111111",
);
assert.equal(
  resolveTipBundleSeed({ requestedSeed: null, lastGameSeed: null }),
  null,
);

// --- Mixed session summary (warn only; never blocks) ---
const summary = summarizeSessionSeeds(
  [
    { seed: "0123456789" },
    { seed: "1111111111" },
    { seed: "0123456789" },
    { seed: "bad" },
  ],
  "0123456789",
);
assert.deepEqual(summary.distinctSeeds, ["0123456789", "1111111111"]);
assert.deepEqual(summary.otherSeeds, ["1111111111"]);
assert.equal(summary.matchingGameCount, 2);
assert.equal(summary.otherGameCount, 1);
assert.equal(canonicalSeed("0123456789"), "0123456789");

// Tip bundle planned with requested seed even if last game differed
const tipDraft = (
  decisionKey: string,
  actions: string[],
  resources: string[],
): Tip =>
  ({
    id: `t_${decisionKey}`,
    decisionKey,
    status: "candidate",
    title: decisionKey,
    tip: decisionKey,
    trigger: "any",
    action: actions[0] ?? "buy_silo",
    expectedEffect: "test",
    scope: { phase: "any", conditions: [] },
    primaryMetric: { name: "profit", direction: "increase" },
    guardrails: [],
    impact: {
      phase: "any",
      resources,
      actions,
      metrics: ["profit"],
      trajectoryImpact: "local",
      estimatedRiskRatio: 0.02,
    },
    sourceGameId: "fixture",
    competitorIds: [],
    evidence: {
      opportunityCount: 0,
      executionCount: 0,
      utilizationCount: 0,
      positiveOutcomeCount: 0,
      negativeOutcomeCount: 0,
      netValueCount: 0,
      netValueSum: 0,
      netValueSquaredSum: 0,
      netValueMean: 0,
      netValueVariance: 0,
      recentNetValueEwma: 0,
      recentEligibleWithoutUse: 0,
      evidenceQuality: "shadow",
      confidence: 0.1,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }) as Tip;

const tipSeed = resolveTipBundleSeed({
  requestedSeed: "0123456789",
  lastGameSeed: "9999999999",
});
assert.equal(tipSeed, "0123456789");
const manifest = planTipValidationBundle(
  [
    tipDraft("opening_storage", ["buy_silo"], ["storage"]),
    tipDraft("small_well_pipe", ["buy_pipe"], ["pipe"]),
    tipDraft("price_assign", ["assign_wagon_company"], ["wagons"]),
  ],
  { seed: tipSeed!, riskBudgetRatio: 0.1, minLocalTips: 3 },
);
assert.ok(manifest);
assert.equal(manifest.seed, "0123456789");
assert.ok(manifest.runs.every((run) => run.seed === "0123456789"));

// Fixed boot path actually calls set_seed
class FixedBootMock implements GameOps {
  screen = "MainMenu";
  setSeed: string | null = null;

  async health() {
    return { ok: true };
  }

  async getState(): Promise<GameState> {
    return {
      screen: { id: this.screen },
      values:
        this.screen === "OilField"
          ? { seedText: this.setSeed ?? "" }
          : this.screen === "SingleGameMenu"
            ? { seedText: this.setSeed ?? "" }
            : {},
    };
  }

  async submitActions(actions: GameAction[]) {
    return actions.map((action) => {
      if (action.op === "open_single_player") {
        this.screen = "SingleGameMenu";
      } else if (action.op === "set_seed" && typeof action.seed === "string") {
        this.setSeed = action.seed;
      } else if (action.op === "start_single_game") {
        this.screen = "OilField";
      }
      return {
        op: action.op,
        ok: true,
        detail:
          action.op === "set_seed" || action.op === "start_single_game"
            ? `seed=${this.setSeed}`
            : null,
      };
    });
  }

  async publishDecision() {
    return { ok: true };
  }

  async publishLlmStats() {
    return { ok: true };
  }
}

const fixedOps = new FixedBootMock();
const exploreBoot = resolveExploreBoot({ requestedSeed: "0123456789" });
const fixedBoot = await bootIntoOilField({
  ops: fixedOps,
  ...exploreBoot,
  timeoutMs: 3000,
  pollMs: 1,
});
assert.equal(fixedBoot.ok, true);
assert.equal(fixedBoot.seed, "0123456789");
assert.equal(fixedOps.setSeed, "0123456789");

console.log(
  JSON.stringify(
    {
      ok: true,
      seedMode: "single_seed_refinement",
      tipBundleSeed: tipSeed,
      otherSeeds: summary.otherSeeds,
    },
    null,
    2,
  ),
);
