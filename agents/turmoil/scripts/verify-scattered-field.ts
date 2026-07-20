/**
 * Framework-correctness checks for scattered-field architecture:
 * - failure ledger facts (no auto-block)
 * - deterministic compress snapshot preserves well lifecycle
 * - tool preflight for assign_wagon_company / buy_pipe
 * Does NOT score strategy (explore-after-dry, etc.).
 */
import assert from "node:assert/strict";
import {
  ActionFailureLedger,
  fingerprintAction,
  stateKeyFromGameState,
} from "../src/agent/failureLedger.js";
import { buildDeterministicPlayFacts } from "../src/agent/contextCompress.js";
import { preflightAction } from "../src/agent/tools.js";

function testFailureLedger(): void {
  const ledger = new ActionFailureLedger();
  const stateA = {
    values: {
      day: 10,
      money: 1000,
      opsSignals: { producingWellCount: 0, wellsHitCount: 1 },
    },
  };
  const keyA = stateKeyFromGameState(stateA);
  ledger.noteFailures(
    3,
    keyA,
    [
      {
        op: "buy_pipe",
        ok: false,
        error: "intersects_pipe",
        detail: "segment crosses an existing pipe",
      },
    ],
    [{ op: "buy_pipe", fromElbow: 0, toX: 1, toDepth: 80 }],
  );

  assert.equal(ledger.matchingForState(keyA).length, 1);
  assert.equal(ledger.matchingForState("day=11|money=1000|producing=0|hit=1").length, 0);

  const fp = fingerprintAction({
    op: "buy_pipe",
    fromElbow: 0,
    toX: 1,
    toDepth: 80,
    id: "ignored",
    wait: "pending_empty",
  });
  assert.equal(fp.includes("fromElbow=0"), true);
  assert.equal(fp.includes("wait"), false);

  const facts = ledger.toPromptFacts(keyA);
  assert.equal(facts.includes("intersects_pipe"), true);
  assert.equal(facts.includes("retries not blocked"), true);
}

function testDeterministicFactsNoSpoilers(): void {
  const state = {
    screen: { id: "OilField" },
    terminal: false,
    values: {
      money: 500,
      day: 12,
      totalDays: 100,
      wagonCount: 2,
      opsSignals: { producingWellCount: 1, wellsHitCount: 2 },
      field: {
        wellsKnown: [
          {
            id: 0,
            lifecycle: "connected_live",
            hit: true,
            hasOil: true,
            depleted: false,
            precise: false,
            readyToExtend: true,
            probe: "drillHit",
            contactPoints: [{ elbow: 1, x: 10, depth: 40, hitOil: true }],
          },
          {
            id: 1,
            lifecycle: "depleted",
            hit: true,
            hasOil: false,
            depleted: true,
            precise: true,
            x: 20,
            depth: 50,
            oil: 0,
          },
          {
            id: 2,
            lifecycle: "hinted",
            hit: false,
            hintX: -30,
            readyToDrill: true,
          },
        ],
        explorationSummary: {
          liveKnownWellCount: 1,
          depletedKnownWellCount: 1,
          dowserHintCount: 1,
          recentEmptyDrillCount: 0,
          remainingDays: 88,
        },
        pipeCorridors: [],
        pipeEstimates: [{ fromElbow: 0, toX: 10, toDepth: 45, targetSource: "contact" }],
        companies: [],
      },
    },
    pending: [],
  };

  const facts = buildDeterministicPlayFacts(state);
  assert.equal(facts.includes("lifecycle=connected_live"), true);
  assert.equal(facts.includes("lifecycle=depleted"), true);
  assert.equal(facts.includes("hintX=-30"), true);
  assert.equal(facts.includes("no strategy advice"), true);
  // Must not invent hidden map totals or strategy coaching.
  assert.equal(facts.includes("best drill"), false);
  assert.equal(facts.includes("总井数"), false);
}

function testPreflight(): void {
  assert.equal(
    preflightAction({ op: "assign_wagon_company", company: 1, delta: 2 }),
    "invalid_delta",
  );
  assert.equal(
    preflightAction({ op: "assign_wagon_company", company: 1, delta: 1, count: 2 }),
    null,
  );
  assert.equal(preflightAction({ op: "buy_pipe", fromElbow: 0 }), "missing_pipe_target");
  assert.equal(
    preflightAction({ op: "buy_pipe", fromElbow: 0, toX: 1, toDepth: 40 }),
    null,
  );
  assert.equal(preflightAction({ op: "buy_wagon" }), "missing_x");
}

testFailureLedger();
testDeterministicFactsNoSpoilers();
testPreflight();
console.log("verify-scattered-field: OK");
