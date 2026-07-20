import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { GameOps } from "../game/GameOps.js";
import type { GameAction } from "../game/types.js";
import type { ValidationSupervisor } from "../validation/supervisor.js";
import {
  stripTipAttribution,
  type DecisionLedger,
  type TipAttributedAction,
} from "../validation/tips/decisionLedger.js";

export interface TipValidationGuardrail {
  minimumCash: number;
  deadlockGuardrail: boolean;
}

const OILFIELD_OPS = [
  "buy_rig",
  "buy_silo",
  "buy_wagon",
  "upgrade_wagon",
  "buy_dowser",
  "buy_mole",
  "buy_pipe",
  "upgrade_pipe",
  "toggle_elbow",
  "assign_wagon_company",
  "buy_scanner",
  "take_loan",
  "upgrade_drill",
] as const;

const CONTROL_OPS = [
  "pause",
  "unpause",
  "toggle_pause",
  "set_time_scale",
  "clear_plan",
] as const;

const UI_OPS = [
  "open_single_player",
  "cancel_resume",
  "randomize_seed",
  "set_seed",
  "clear_seed",
  "seed_digit",
  "start_single_game",
  "select_area",
  "close_overlay",
  "continue",
  "abandon_level",
  "quit_to_menu",
] as const;

export const agentTools: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_state",
      description:
        "读取 Turmoil 状态。默认 COMPACT：money/day、loan、opsSignals（producingWellCount=当前仍有油的已连接井；wellsHitCount=历史命中数）、field.wellsKnown（lifecycle/hasOil/depleted/readyToExtend/hintX/contactPoints/visibleCells）、field.diggableDepth（当前可挖最大 depth，随时间向下延伸；≠地表海拔）、field.explorationSummary（可见事实，含 depthReached/unexploredDepthBelow/depthFillRatio）、field.pipeCorridors、field.pipeEstimates（合法可见目标候选，含 targetSource）、companies、actions[]、pending[]、planQueue[]、terminal、control。需要三角面级地形时传 views=[\"terrain\"]；其他：full|hud|field|wells|pipes|wagons|actions|pending|excerpt。可附带 decision 刷气泡。",
      parameters: {
        type: "object",
        properties: {
          views: {
            type: "array",
            items: {
              type: "string",
              enum: [
                "full",
                "hud",
                "field",
                "wells",
                "pipes",
                "wagons",
                "terrain",
                "actions",
                "pending",
                "excerpt",
              ],
            },
            description: "可选详情视图。省略则仅 compact。",
          },
          decision: {
            type: "object",
            description:
              "可选：本步决策气泡（中文短句）。观察/等待时用，与读状态同一次调用。",
            properties: {
              title: {
                type: "string",
                description: "短标题，如「探矿」「等待探矿」",
              },
              goal: { type: "string", description: "本步目标一句话" },
              why: { type: "string", description: "简短原因（一句）" },
              mood: {
                type: "string",
                enum: ["explore", "exploit", "sell", "wait", "abandon"],
                description: "当前决策情绪/模式",
              },
              actions: {
                type: "array",
                items: { type: "string" },
                description: "动作摘要标签（可选）",
              },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_actions",
      description:
        "提交动作批并推进游戏（可一次下发大量 action）。请在同一次调用附带 decision（title/goal/why/mood），气泡与动作同步展示。瞬时 op 立即执行；带 after[]/wait 的进入计划队列（detail=queued），宿主会保持游戏推进直到 planQueue 排空。时间控制：pause/unpause/set_time_scale(scale)/clear_plan。油田：buy_*、upgrade_*、toggle_elbow、assign_wagon_company、take_loan、upgrade_drill。buy_wagon 必填 x（如 {\"op\":\"buy_wagon\",\"x\":77}），禁止省略 x。assign_wagon_company 示例：向右公司加 2 辆 → {\"op\":\"assign_wagon_company\",\"company\":1,\"delta\":1,\"count\":2}；delta 只能 ±1，数量用 count（1..16），禁止 delta:2。wait 仅允许：pending_empty、pending_kind:<kind>、pipe_done:N、dowser_done:N、mole_done:N、day_at:N、day_plus:N（裸 dowser_done≈pending_kind:dowser，优先写 dowser_done:0 或 pending_empty）。不要用 {op:pause, wait:...}；把 wait 挂在下一步玩法动作上。看 get_state 的 planQueue/pending。",
      parameters: {
        type: "object",
        properties: {
          decision: {
            type: "object",
            description:
              "本步决策气泡（中文短句）。与 actions 同一次调用提交；勿贴 reasoning 全文。",
            properties: {
              title: {
                type: "string",
                description: "短标题，如「探矿」「卖油」「扩管」",
              },
              goal: { type: "string", description: "本步目标一句话" },
              why: { type: "string", description: "简短原因（一句）" },
              mood: {
                type: "string",
                enum: ["explore", "exploit", "sell", "wait", "abandon"],
                description: "当前决策情绪/模式",
              },
              actions: {
                type: "array",
                items: { type: "string" },
                description: "动作摘要标签，如 buy_dowser@-160",
              },
            },
            required: ["title"],
            additionalProperties: false,
          },
          actions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Client id; required when other actions use after:[id]" },
                tipAttribution: {
                  type: "object",
                  description:
                    "Host-only Tip validation attribution. Add only when an injected experimental Tip directly caused this action.",
                  properties: {
                    tipId: { type: "string" },
                    decisionKey: { type: "string" },
                    opportunityId: { type: "string" },
                    role: {
                      type: "string",
                      enum: ["treatment", "control", "shadow"],
                    },
                  },
                  required: ["tipId", "decisionKey", "role"],
                  additionalProperties: false,
                },
                op: {
                  type: "string",
                  enum: [...OILFIELD_OPS, ...CONTROL_OPS, ...UI_OPS],
                },
                after: {
                  type: "array",
                  items: { type: "string" },
                  description: "Run only after these action ids succeeded",
                },
                wait: {
                  type: "string",
                  description:
                    "Defer until condition: pending_empty | pending_kind:pipe_drill | pipe_done:N | dowser_done:N | mole_done:N | day_at:N | day_plus:N",
                },
                scale: {
                  type: "number",
                  description: "For set_time_scale: 0.05..10",
                },
                x: {
                  type: "number",
                  description:
                    "Horizontal game coord I. REQUIRED for buy_wagon / buy_rig / buy_silo / buy_dowser / buy_mole / buy_scanner. buy_wagon example: {\"op\":\"buy_wagon\",\"x\":77} — never omit x (missing_x).",
                },
                depth: {
                  type: "number",
                  description: "Vertical game coord J (required for buy_mole, buy_scanner)",
                },
                stillTime: {
                  type: "number",
                  description:
                    "buy_scanner charge time in game StillTime units (0 = base radius; higher = larger radius/cost)",
                },
                fromElbow: {
                  type: "integer",
                  description:
                    "Elbow index for buy_pipe. Failures: branch_limit, intersects_pipe, out_of_bounds, cannot_afford, target_same_elbow, already_connected, invalid_link, need_coords, missing_target.",
                },
                toX: {
                  type: "number",
                  description:
                    "Pipe target horizontal I (with toDepth). Prefer field.pipeEstimates[].toX for visible candidates (targetSource=contact|visible_cell|cleared_corner|precise_center).",
                },
                toDepth: {
                  type: "number",
                  description:
                    "Pipe target depth J (with toX). Prefer pipeEstimates[].toDepth when present. Dowser hintX alone has no depth — you choose toDepth.",
                },
                toWell: {
                  type: "integer",
                  description:
                    "Well id only when precise=true (center fog cleared). Edge hit / fogPartial / dowser / depleted without center clear → need_coords; use toX+toDepth from contactPoints or pipeEstimates.",
                },
                pipe: {
                  type: "integer",
                  description: "Pipe index for upgrade_pipe (thicken / increase flow tier)",
                },
                rig: {
                  type: "integer",
                  description:
                    "Rig index for upgrade_drill: buy rock-drill upgrade so pipes from that rig can drill through soft rock (not hard rock)",
                },
                elbow: {
                  type: "integer",
                  description:
                    "Elbow index for toggle_elbow: close/open the valve at that elbow (field.elbows[].closed)",
                },
                company: {
                  type: "integer",
                  description: "Oil company index for assign_wagon_company: 0=left, 1=right",
                },
                delta: {
                  type: "integer",
                  description:
                    "assign_wagon_company ONLY: +1 (more wagons to company) or -1 (fewer). Never ±2/±N — put magnitude in count. Example: company=1,delta=1,count=2",
                },
                count: {
                  type: "integer",
                  description:
                    "assign_wagon_company: how many ±1 steps relative to current (default 1, max 16); NOT absolute target wagons. take_loan: loan units (default 1, clamped to remainingUnits).",
                },
                seed: {
                  type: "string",
                  description: "For set_seed: full digit seed string (usually 10 digits)",
                },
                digit: {
                  type: "integer",
                  description: "For seed_digit: digit 0..9",
                },
                seedIndex: {
                  type: "integer",
                  description: "For select_area: land panel seedIndex",
                },
              },
              required: ["op"],
              additionalProperties: true,
            },
          },
        },
        required: ["actions"],
        additionalProperties: false,
      },
    },
  },
];

function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Client-side required-param checks before HTTP. */
export function preflightAction(action: GameAction): string | null {
  const op = action.op;
  // Colon-form UI ops from state candidates
  if (typeof op === "string" && (op.startsWith("select_area:") || op.startsWith("seed_digit:"))) {
    return null;
  }

  switch (op) {
    case "buy_rig":
    case "buy_silo":
    case "buy_wagon":
    case "buy_dowser":
      if (!isNumber(action.x)) return "missing_x";
      return null;
    case "buy_mole":
      if (!isNumber(action.x) || !isNumber(action.depth)) return "missing_x_or_depth";
      return null;
    case "buy_scanner":
      if (!isNumber(action.x) || !isNumber(action.depth)) return "missing_x_or_depth";
      return null;
    case "buy_pipe": {
      if (!isNumber(action.fromElbow)) return "missing_fromElbow";
      const hasWell = isNumber(action.toWell);
      const hasCoords = isNumber(action.toX) && isNumber(action.toDepth);
      if (!hasWell && !hasCoords) return "missing_pipe_target";
      return null;
    }
    case "upgrade_pipe":
      if (!isNumber(action.pipe)) return "missing_pipe";
      return null;
    case "toggle_elbow":
      if (!isNumber(action.elbow)) return "missing_elbow";
      return null;
    case "assign_wagon_company":
      if (!isNumber(action.company)) return "missing_company";
      if (!isNumber(action.delta)) return "missing_delta";
      if (action.delta !== 1 && action.delta !== -1) return "invalid_delta";
      if (action.count !== undefined) {
        if (!isNumber(action.count) || action.count < 1 || action.count > 16) {
          return "invalid_count";
        }
      }
      return null;
    case "take_loan":
      if (action.count !== undefined) {
        if (!isNumber(action.count) || !Number.isInteger(action.count) || action.count < 1) {
          return "invalid_count";
        }
      }
      return null;
    case "upgrade_drill":
      if (!isNumber(action.rig) || !Number.isInteger(action.rig) || action.rig < 0) {
        return "missing_rig";
      }
      return null;
    case "set_seed":
      if (typeof action.seed !== "string" || !action.seed.trim()) return "missing_seed";
      return null;
    case "seed_digit":
      if (!isNumber(action.digit) || action.digit < 0 || action.digit > 9) return "missing_digit";
      return null;
    case "select_area":
      if (!isNumber(action.seedIndex)) return "missing_seedIndex";
      return null;
    case "open_single_player":
    case "cancel_resume":
    case "randomize_seed":
    case "clear_seed":
    case "start_single_game":
    case "close_overlay":
    case "continue":
    case "abandon_level":
    case "quit_to_menu":
    case "upgrade_wagon":
    case "pause":
    case "unpause":
    case "toggle_pause":
    case "clear_plan":
      return null;
    case "set_time_scale":
      if (!isNumber(action.scale)) return "missing_scale";
      return null;
    default:
      return null;
  }
}

/** Level ended (scoring / excerpt) — stop OilField play loop. */
export function isLevelEnded(state: unknown): boolean {
  if (!state || typeof state !== "object") return false;
  const s = state as Record<string, unknown>;
  if (s.terminal === true) {
    const screen = s.screen as { id?: string } | undefined;
    // MainMenu may also set terminal in compact projector; treat only Excerpt as level end for play.
    if (screen?.id === "MainMenu") return false;
    return true;
  }
  const screen = s.screen as { id?: string } | undefined;
  return screen?.id === "LevelExcerpt";
}

/** @deprecated use isLevelEnded — MainMenu is orchestrator's concern */
export function isTerminalState(state: unknown): boolean {
  return isLevelEnded(state);
}

export function screenId(state: unknown): string | undefined {
  if (!state || typeof state !== "object") return undefined;
  const screen = (state as { screen?: { id?: string } }).screen;
  return screen?.id;
}

async function publishEmbeddedDecision(
  ops: GameOps,
  decisionRaw: unknown,
  step?: number,
): Promise<{ ok: boolean; error?: string } | null> {
  if (decisionRaw === undefined || decisionRaw === null) {
    return null;
  }
  if (typeof decisionRaw !== "object" || Array.isArray(decisionRaw)) {
    return { ok: false, error: "invalid_decision" };
  }
  const d = decisionRaw as Record<string, unknown>;
  const title = typeof d.title === "string" ? d.title.trim() : "";
  if (!title) {
    return { ok: false, error: "missing_title" };
  }
  const actions = Array.isArray(d.actions)
    ? d.actions.filter((a): a is string => typeof a === "string")
    : undefined;
  return ops.publishDecision({
    step,
    title,
    goal: typeof d.goal === "string" ? d.goal : undefined,
    actions,
    why: typeof d.why === "string" ? d.why : undefined,
    mood: typeof d.mood === "string" ? d.mood : undefined,
  });
}

export async function runTool(
  ops: GameOps,
  name: string,
  argsJson: string,
  opts?: {
    step?: number;
    supervisor?: ValidationSupervisor;
    decisionLedger?: DecisionLedger;
    tipValidationGuardrail?: TipValidationGuardrail;
  },
): Promise<unknown> {
  let args: Record<string, unknown> = {};
  if (argsJson && argsJson.trim()) {
    args = JSON.parse(argsJson) as Record<string, unknown>;
  }

  if (name === "get_state") {
    const decision = await publishEmbeddedDecision(ops, args.decision, opts?.step);
    const views = Array.isArray(args.views)
      ? (args.views as unknown[]).filter((v): v is string => typeof v === "string")
      : undefined;
    const state = await ops.getState(views && views.length > 0 ? views : undefined);
    opts?.supervisor?.observe(state);
    opts?.decisionLedger?.observe(opts.step ?? 0, state, "get_state");
    if (decision) {
      return { ...state, decision };
    }
    return state;
  }

  // publish_decision is intentionally not registered in agentTools (saves context).
  // HUD updates go through embedded `decision` on submit_actions / get_state.

  if (name === "submit_actions") {
    // Publish bubble first so HUD updates together with the play batch.
    const decision = await publishEmbeddedDecision(ops, args.decision, opts?.step);
    const actions = (args.actions as TipAttributedAction[]) ?? [];
    let freshState: unknown;
    if (
      opts?.supervisor ||
      opts?.decisionLedger ||
      opts?.tipValidationGuardrail
    ) {
      freshState = await ops.getState();
    }
    if (opts?.supervisor) {
      opts.supervisor.observe(freshState);
      const blocked = opts.supervisor.checkActions(actions);
      if (blocked) {
        return {
          results: actions.map((action) => ({
            id: action.id,
            op: action.op,
            ok: false,
            error: "compliance_blocked",
            detail: blocked,
          })),
          ...(decision ? { decision } : {}),
        };
      }
    }
    const rejected: Array<{ id?: string; op?: string; ok: false; error: string }> = [];
    const acceptedAttributed: TipAttributedAction[] = [];
    for (const a of actions) {
      const err =
        preflightAction(a) ??
        tipGuardrailError(a, freshState, opts?.tipValidationGuardrail);
      if (err) {
        rejected.push({ id: a.id, op: a.op, ok: false, error: err });
      } else {
        acceptedAttributed.push(a);
      }
    }
    const accepted = acceptedAttributed.map(stripTipAttribution);
    const results = accepted.length > 0 ? await ops.submitActions(accepted) : [];
    opts?.supervisor?.recordActions(accepted, results);
    let afterState: unknown;
    if ((opts?.supervisor || opts?.decisionLedger) && accepted.length > 0) {
      afterState = await ops.getState();
      opts?.supervisor?.observe(afterState);
    }
    if (opts?.decisionLedger) {
      opts.decisionLedger.recordActionBatch({
        step: opts.step ?? 0,
        before: freshState,
        actions: acceptedAttributed,
        results,
        after: afterState,
      });
    }
    return {
      results: [...rejected, ...results],
      ...(decision ? { decision } : {}),
    };
  }

  return { error: "unknown_tool", name };
}

function tipGuardrailError(
  action: TipAttributedAction,
  state: unknown,
  guardrail: TipValidationGuardrail | undefined,
): string | null {
  if (
    !guardrail ||
    action.tipAttribution?.role !== "treatment" ||
    SAFE_WHEN_CASH_LOW.has(action.op)
  ) {
    return null;
  }
  const values =
    state && typeof state === "object"
      ? (state as { values?: Record<string, unknown> }).values
      : undefined;
  const money = values?.money;
  if (
    typeof money === "number" &&
    Number.isFinite(money) &&
    money <= guardrail.minimumCash
  ) {
    return "tip_cash_guardrail";
  }
  return null;
}

const SAFE_WHEN_CASH_LOW = new Set([
  "take_loan",
  "assign_wagon_company",
  "pause",
  "unpause",
  "set_time_scale",
  "clear_plan",
  "abandon_level",
  "quit_to_menu",
]);
