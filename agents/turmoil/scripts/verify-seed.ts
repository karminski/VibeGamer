import assert from "node:assert/strict";
import { bootIntoOilField } from "../src/memory/boot.js";
import {
  canonicalSeed,
  extractSeed,
  reconstructLegacySeed,
} from "../src/memory/gameLog.js";
import type { GameOps } from "../src/game/GameOps.js";
import type { GameAction, GameState } from "../src/game/types.js";

assert.equal(canonicalSeed("0866101210"), "0866101210");
assert.equal(canonicalSeed("866101210"), null);
assert.deepEqual(reconstructLegacySeed("866101210"), {
  seed: "0866101210",
  seedReconstructed: true,
});
assert.equal(
  extractSeed({ values: { seedText: "0866101210", seedValue: "866101210" } }),
  "0866101210",
);

class BootMock implements GameOps {
  screen = "MainMenu";
  started = false;

  async health() {
    return { ok: true };
  }

  async getState(): Promise<GameState> {
    return {
      screen: { id: this.screen },
      values:
        this.screen === "SingleGameMenu"
          ? { seedText: this.started ? "" : "0866101210" }
          : this.screen === "OilField"
            ? { seed: "866101210", seedValue: "866101210" }
            : {},
    };
  }

  async submitActions(actions: GameAction[]) {
    return actions.map((action) => {
      if (action.op === "open_single_player") {
        this.screen = "SingleGameMenu";
      } else if (action.op === "start_single_game") {
        this.started = true;
        this.screen = "OilField";
      }
      return {
        op: action.op,
        ok: true,
        detail:
          action.op === "randomize_seed"
            ? "seed=0866101210"
            : action.op === "start_single_game"
              ? "seed=0866101210"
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

const ops = new BootMock();
const result = await bootIntoOilField({
  ops,
  mode: "random",
  timeoutMs: 3000,
  pollMs: 1,
});
assert.equal(result.ok, true);
assert.equal(result.seed, "0866101210");
assert.equal(ops.started, true);
console.log("seed verification passed");
