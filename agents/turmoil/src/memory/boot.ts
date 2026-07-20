import type { GameOps } from "../game/GameOps.js";
import type { GameAction } from "../game/types.js";
import { screenId } from "../agent/tools.js";
import { canonicalSeed, extractSeed } from "./gameLog.js";

export type BootMode = "random" | "fixed";

export interface BootResult {
  ok: boolean;
  seed: string | null;
  screen?: string;
  error?: string;
  steps: string[];
}

/** Overlays that sit on MainMenuScene and must be closed before single-player. */
const DISMISSIBLE_OVERLAYS = new Set([
  "ChallengeMenu",
  "MultiplayerMenu",
  "LeaderBoardMenu",
  "ChooseDifficulty",
  "SingleGameMenu",
]);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function submit(
  ops: GameOps,
  actions: GameAction[],
): Promise<{ ok: boolean; detail: string; seedFromDetail?: string }> {
  const results = await ops.submitActions(actions);
  const failed = results.filter((r) => !r.ok);
  let seedFromDetail: string | undefined;
  for (const r of results) {
    const d = typeof r.detail === "string" ? r.detail : "";
    const m = /^seed=(\d+)$/.exec(d);
    if (m) seedFromDetail = m[1];
  }
  if (failed.length > 0) {
    return {
      ok: false,
      detail: failed.map((f) => `${f.op}:${f.error}${f.detail ? `:${f.detail}` : ""}`).join(","),
      seedFromDetail,
    };
  }
  return { ok: true, detail: results.map((r) => r.op ?? "?").join(","), seedFromDetail };
}

/**
 * Deterministic menu navigation into OilField.
 */
export async function bootIntoOilField(opts: {
  ops: GameOps;
  mode: BootMode;
  fixedSeed?: string;
  timeoutMs: number;
  pollMs?: number;
}): Promise<BootResult> {
  const { ops, mode, fixedSeed, timeoutMs } = opts;
  const pollMs = opts.pollMs ?? 800;
  const steps: string[] = [];
  const deadline = Date.now() + timeoutMs;

  const waitFor = async (
    pred: (id: string | undefined) => boolean,
    label: string,
  ): Promise<string | undefined> => {
    while (Date.now() < deadline) {
      const state = await ops.getState();
      const id = screenId(state);
      if (pred(id)) return id;
      await sleep(pollMs);
    }
    steps.push(`timeout_waiting_${label}`);
    return undefined;
  };

  let state = await ops.getState();
  let id = screenId(state);
  steps.push(`start_screen=${id}`);

  // Already playing
  if (id === "OilField") {
    return { ok: true, seed: extractSeed(state), screen: id, steps };
  }

  // Leave excerpt if needed
  if (id === "LevelExcerpt") {
    const r = await submit(ops, [{ op: "continue" }]);
    steps.push(`continue:${r.ok ? "ok" : r.detail}`);
    id = await waitFor(
      (s) => s === "MainMenu" || s === "SingleGameMenu" || (s != null && DISMISSIBLE_OVERLAYS.has(s)),
      "menu",
    );
    if (!id) {
      return { ok: false, seed: null, error: "stuck_after_continue", steps };
    }
  }

  // Challenge / Multiplayer / etc.: close overlay, or open single-player on top
  // (ScreenReader prefers SingleGameMenu when both overlays are active).
  state = await ops.getState();
  id = screenId(state);
  let dismissGuard = 0;
  while (
    id &&
    DISMISSIBLE_OVERLAYS.has(id) &&
    id !== "SingleGameMenu" &&
    dismissGuard < 6 &&
    Date.now() < deadline
  ) {
    let r = await submit(ops, [{ op: "close_overlay" }]);
    steps.push(`close_overlay(${id}):${r.ok ? "ok" : r.detail}`);
    await sleep(400);
    state = await ops.getState();
    id = screenId(state);
    if (id === "MainMenu" || id === "SingleGameMenu") break;

    // Fallback: open single-player even while another overlay is visible
    r = await submit(ops, [{ op: "open_single_player" }]);
    steps.push(`open_single_player_from_${id}:${r.ok ? "ok" : r.detail}`);
    await sleep(500);
    state = await ops.getState();
    id = screenId(state);
    dismissGuard += 1;
  }

  if (id === "MainMenu") {
    let r = await submit(ops, [{ op: "open_single_player" }]);
    steps.push(`open_single_player:${r.ok ? "ok" : r.detail}`);
    await sleep(500);
    state = await ops.getState();
    // Resume popup may leave us on MainMenu
    if (screenId(state) === "MainMenu") {
      r = await submit(ops, [{ op: "cancel_resume" }]);
      steps.push(`cancel_resume:${r.ok ? "ok" : r.detail}`);
      await sleep(400);
      if (screenId(await ops.getState()) !== "SingleGameMenu") {
        r = await submit(ops, [{ op: "open_single_player" }]);
        steps.push(`open_single_player_retry:${r.ok ? "ok" : r.detail}`);
      }
    }
    id = await waitFor((s) => s === "SingleGameMenu", "single_menu");
    if (!id) {
      state = await ops.getState();
      id = screenId(state);
      if (id !== "SingleGameMenu") {
        return { ok: false, seed: null, error: "no_single_game_menu", steps };
      }
    }
  }

  state = await ops.getState();
  id = screenId(state);
  if (id !== "SingleGameMenu") {
    return { ok: false, seed: null, error: `unexpected_screen_${id}`, steps };
  }

  let pinnedSeed: string | null = null;

  if (mode === "random") {
    const r = await submit(ops, [{ op: "randomize_seed" }]);
    steps.push(`randomize_seed:${r.ok ? "ok" : r.detail}`);
    if (!r.ok) {
      return { ok: false, seed: null, error: "randomize_failed", steps };
    }
    pinnedSeed = r.seedFromDetail ?? null;
    if (pinnedSeed && !canonicalSeed(pinnedSeed)) {
      return { ok: false, seed: null, error: "invalid_random_seed_text", steps };
    }
  } else {
    const exactSeed = canonicalSeed(fixedSeed);
    if (!exactSeed) {
      return { ok: false, seed: null, error: "missing_fixed_seed", steps };
    }
    const r = await submit(ops, [{ op: "set_seed", seed: exactSeed }]);
    steps.push(`set_seed:${r.ok ? "ok" : r.detail}`);
    if (!r.ok) {
      return { ok: false, seed: exactSeed, error: "set_seed_failed", steps };
    }
    pinnedSeed = canonicalSeed(r.seedFromDetail) ?? exactSeed;
  }

  await sleep(300);
  state = await ops.getState();
  const seedBefore = pinnedSeed ?? extractSeed(state);
  if (!seedBefore) {
    return { ok: false, seed: null, error: "seed_not_captured", steps };
  }
  pinnedSeed = seedBefore;

  {
    const r = await submit(ops, [{ op: "start_single_game" }]);
    steps.push(`start_single_game:${r.ok ? "ok" : r.detail}`);
    if (!r.ok) {
      // One retry: re-select area from last digit then start
      const last = Number(pinnedSeed[pinnedSeed.length - 1]);
      if (Number.isInteger(last)) {
        const sel = await submit(ops, [{ op: "select_area", seedIndex: last }]);
        steps.push(`select_area_retry:${sel.ok ? "ok" : sel.detail}`);
        const r2 = await submit(ops, [{ op: "start_single_game" }]);
        steps.push(`start_single_game_retry:${r2.ok ? "ok" : r2.detail}`);
        if (!r2.ok) {
          return {
            ok: false,
            seed: pinnedSeed,
            error: "start_failed",
            steps,
          };
        }
      } else {
        return {
          ok: false,
          seed: pinnedSeed,
          error: "start_failed",
          steps,
        };
      }
    }
  }

  id = await waitFor((s) => s === "OilField", "oilfield");
  if (id !== "OilField") {
    return {
      ok: false,
      seed: pinnedSeed,
      error: "oilfield_timeout",
      steps,
    };
  }

  state = await ops.getState();
  return {
    ok: true,
    seed: pinnedSeed ?? extractSeed(state),
    screen: "OilField",
    steps,
  };
}

export async function exitToMainMenu(opts: {
  ops: GameOps;
  timeoutMs: number;
  pollMs?: number;
}): Promise<{ ok: boolean; steps: string[] }> {
  const steps: string[] = [];
  const pollMs = opts.pollMs ?? 800;
  const deadline = Date.now() + opts.timeoutMs;

  let state = await opts.ops.getState();
  let id = screenId(state);
  if (id === "MainMenu") {
    return { ok: true, steps: ["already_main_menu"] };
  }

  if (id === "LevelExcerpt") {
    const r = await submit(opts.ops, [{ op: "continue" }]);
    steps.push(`continue:${r.ok ? "ok" : r.detail}`);
  } else if (id === "OilField") {
    const r = await submit(opts.ops, [{ op: "abandon_level" }]);
    steps.push(`abandon_level:${r.ok ? "ok" : r.detail}`);
  } else if (id && DISMISSIBLE_OVERLAYS.has(id)) {
    const r = await submit(opts.ops, [{ op: "close_overlay" }]);
    steps.push(`close_overlay:${r.ok ? "ok" : r.detail}`);
  }

  while (Date.now() < deadline) {
    state = await opts.ops.getState();
    id = screenId(state);
    if (id === "MainMenu") return { ok: true, steps };
    if (id === "LevelExcerpt") {
      await submit(opts.ops, [{ op: "continue" }]);
      steps.push("continue_retry");
    } else if (id === "OilField") {
      await submit(opts.ops, [{ op: "abandon_level" }]);
      steps.push("abandon_level_retry");
    } else if (id && DISMISSIBLE_OVERLAYS.has(id)) {
      await submit(opts.ops, [{ op: "close_overlay" }]);
      steps.push(`close_overlay_retry(${id})`);
    }
    await sleep(pollMs);
  }

  steps.push(`timeout_screen=${id}`);
  return { ok: false, steps };
}
