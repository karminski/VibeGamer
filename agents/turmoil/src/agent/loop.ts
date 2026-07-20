import type OpenAI from "openai";
import type { AppConfig } from "../config.js";
import type { GameOps } from "../game/GameOps.js";
import type { AgentLogger } from "../log/AgentLogger.js";
import type { Hypothesis } from "../memory/hypothesisStore.js";
import type { DecisionLedger } from "../validation/tips/decisionLedger.js";
import { LOGISTICS_RESPONSE_OPS } from "../validation/contracts.js";
import {
  ValidationSupervisor,
  type SupervisorReport,
} from "../validation/supervisor.js";
import { createTimedChatCompletion } from "../llm/timedChat.js";
import {
  compressMessages,
  compressMessagesDeterministic,
  estimateTokens,
  shouldCompressContext,
  type ChatMessage,
} from "./contextCompress.js";
import {
  mergeCompressedSnapshot,
  shouldStartBackgroundCompression,
  updateTurnGrowthEwma,
  type CompressionSnapshot,
} from "./backgroundCompress.js";
import {
  ActionFailureLedger,
  extractSubmittedActions,
  stateKeyFromGameState,
} from "./failureLedger.js";
import {
  CROSS_SEED_MODE_HINT,
  SYSTEM_PROMPT,
  VALIDATE_MODE_HINT,
} from "./systemPrompt.js";
import { agentTools, isLevelEnded, runTool } from "./tools.js";
import type { TipValidationGuardrail } from "./tools.js";

const CONTROL_OPS = new Set([
  "pause",
  "unpause",
  "toggle_pause",
  "set_time_scale",
  "clear_plan",
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryControl(ops: GameOps, op: "pause" | "unpause"): Promise<void> {
  try {
    await ops.submitActions([{ op }]);
  } catch {
    // Game may be mid-menu; ignore.
  }
}

function batchNeedsUnpause(argsJson: string): boolean {
  try {
    const args = JSON.parse(argsJson || "{}") as {
      actions?: Array<{ op?: string; wait?: string; after?: unknown }>;
    };
    const actions = args.actions ?? [];
    return actions.some((a) => {
      if (!a?.op) return false;
      if (CONTROL_OPS.has(a.op)) return a.op === "unpause";
      // Any play / UI / deferred plan should let the clock run
      return true;
    });
  } catch {
    return false;
  }
}

function batchQueuedPlan(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("results" in result)) {
    return false;
  }
  const results = (result as { results?: Array<{ ok?: boolean; detail?: string | null }> })
    .results;
  if (!results?.length) return false;
  return results.some(
    (r) => r.ok && typeof r.detail === "string" && r.detail.startsWith("queued"),
  );
}

function planQueueDepth(state: unknown): number {
  if (!state || typeof state !== "object") return 0;
  const s = state as {
    planQueueCount?: number;
    planQueue?: unknown[];
  };
  if (typeof s.planQueueCount === "number" && Number.isFinite(s.planQueueCount)) {
    return s.planQueueCount;
  }
  if (Array.isArray(s.planQueue)) {
    return s.planQueue.length;
  }
  return 0;
}

function planQueueHasTimelyLogisticsResponse(state: unknown): boolean {
  if (!state || typeof state !== "object") return false;
  const root = state as {
    planQueue?: Array<{ op?: string; dayPlusTarget?: number | null }>;
    values?: { day?: number };
  };
  const day =
    typeof root.values?.day === "number" && Number.isFinite(root.values.day)
      ? root.values.day
      : null;
  return Boolean(
    root.planQueue?.some((item) => {
      if (!item.op || !LOGISTICS_RESPONSE_OPS.has(item.op)) return false;
      return (
        item.dayPlusTarget == null ||
        day === null ||
        item.dayPlusTarget <= day + 2
      );
    }),
  );
}

/**
 * Keep the sim running until deferred plan items finish.
 * Without this, the next LLM turn's auto_pause freezes time and wait:pending_* never completes.
 */
async function waitForPlanDrain(
  ops: GameOps,
  cfg: AppConfig,
  log: AgentLogger,
  step: number,
  supervisor: ValidationSupervisor,
): Promise<void> {
  const timeoutMs = Math.max(1000, cfg.agentPlanWaitTimeoutMs);
  const pollMs = Math.max(50, cfg.agentPlanWaitPollMs);
  const t0 = Date.now();
  await tryControl(ops, "unpause");

  while (Date.now() - t0 < timeoutMs) {
    let state: unknown;
    try {
      state = await ops.getState();
      supervisor.observe(state);
    } catch (err) {
      log.warn("plan_wait_state_error", {
        step,
        detail: err instanceof Error ? err.message : String(err),
      });
      await sleep(pollMs);
      continue;
    }

    const depth = planQueueDepth(state);
    if (
      depth > 0 &&
      supervisor.requiresIntervention() &&
      !planQueueHasTimelyLogisticsResponse(state)
    ) {
      await ops.submitActions([{ op: "clear_plan" }]);
      await tryControl(ops, "pause");
      log.warn("plan_wait_compliance_interrupted", {
        step,
        remaining: depth,
      });
      return;
    }
    if (depth <= 0) {
      log.info("plan_wait_done", { step, ms: Date.now() - t0 });
      return;
    }

    await tryControl(ops, "unpause");
    await sleep(pollMs);
  }

  const remaining = planQueueDepth(await ops.getState().catch(() => null));
  log.warn("plan_wait_timeout", {
    step,
    ms: timeoutMs,
    remaining,
  });

  // Zombie waits (e.g. bare "dowser_done" before plugin normalize) block forever.
  // Clear the queue so the next LLM turn can recover instead of timing out again.
  if (remaining > 0) {
    try {
      await ops.submitActions([{ op: "clear_plan" }]);
      log.warn("plan_wait_cleared", { step, cleared: remaining });
    } catch (err) {
      log.warn("plan_wait_clear_failed", {
        step,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await tryControl(ops, "pause");
}

export interface AgentLoopResult {
  finalText: string;
  stopReason: string;
  runDir: string;
  runId: string;
  supervisorReport: SupervisorReport;
}

type BackgroundCompressionTask = {
  snapshot: CompressionSnapshot;
  controller: AbortController;
  startedStep: number;
  startedAt: number;
  settled: boolean;
  compacted: ChatMessage[] | null;
  error: unknown;
  promise: Promise<void>;
};

/**
 * Kimi K2.7 Code / thinking models require preserving reasoning_content
 * across multi-step tool calls.
 */
export async function runAgentLoop(opts: {
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  userGoal: string;
  log: AgentLogger;
  /** Injected cross-game hypotheses (markdown). */
  memoryContext?: string;
  /** Validate mode: emphasize testing the active candidate. */
  validateMode?: boolean;
  /** Cross-seed confirmation: emphasize transferable execution, not profit deltas. */
  crossSeedConfirmMode?: boolean;
  /** Structured candidate contract used by the deterministic supervisor. */
  activeHypothesis?: Hypothesis | null;
  /** Host-only Tip opportunity/action ledger for terminal economics. */
  decisionLedger?: DecisionLedger;
  tipValidationGuardrail?: TipValidationGuardrail;
  /** Cooperative cancel — checked between steps (e.g. Ctrl+C graceful stop). */
  shouldStop?: () => boolean;
}): Promise<AgentLoopResult> {
  const {
    client,
    ops,
    cfg,
    userGoal,
    log,
    memoryContext,
    validateMode,
    crossSeedConfirmMode,
    activeHypothesis,
    decisionLedger,
    tipValidationGuardrail,
    shouldStop,
  } = opts;
  const supervisor = new ValidationSupervisor(activeHypothesis);
  const failureLedger = new ActionFailureLedger();
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];
  let lastStateKey = "unknown";

  if (memoryContext && memoryContext.trim()) {
    messages.push({ role: "user", content: memoryContext.trim() });
  }

  let goal = userGoal;
  if (crossSeedConfirmMode) {
    goal = `${CROSS_SEED_MODE_HINT}\n\n${userGoal}`;
  } else if (validateMode) {
    goal = `${VALIDATE_MODE_HINT}\n\n${userGoal}`;
  }
  messages.push({ role: "user", content: goal });

  // Inject one authoritative full snapshot so the first model turn can act
  // without spending a full LLM round trip on a redundant get_state call.
  if (cfg.agentAutoPause) {
    await tryControl(ops, "pause");
    log.info("auto_pause", { step: 0, reason: "startup_state" });
  }
  try {
    const initialState = await ops.getState(["full"]);
    supervisor.observe(initialState);
    lastStateKey = stateKeyFromGameState(initialState);
    messages.push({
      role: "user",
      content: [
        "## 启动时实时游戏状态（宿主自动注入）",
        "以下 JSON 是进入油田后刚读取的 full 状态，等价于一次 views=[\"full\"] 的 get_state。",
        "若这些信息足够决策，请直接调用 submit_actions；仅在需要额外视图详情或状态已经推进时再调用 get_state。",
        JSON.stringify(initialState),
      ].join("\n"),
    });
    log.info("startup_state_injected", {
      stateKey: lastStateKey,
      screenId: initialState.screen?.id ?? "unknown",
      terminal: initialState.terminal,
    });
    for (const event of supervisor.drainEvents()) {
      log.log(event.level, event.event, { step: 0, ...event.data });
    }
  } catch (err) {
    log.warn("startup_state_injection_failed", {
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  let finalText = "";
  let stopReason = "completed";
  /** Last measured prompt tokens; 0 means re-estimate / wait for next usage. */
  let lastPromptTokens = 0;
  let compressionGeneration = 0;
  let backgroundCompression: BackgroundCompressionTask | null = null;
  let averageTurnGrowth = 0;

  log.info("loop_start", {
    maxSteps: cfg.agentMaxSteps,
    model: cfg.openaiModel,
    compressTriggerTokens: cfg.agentCompressTriggerTokens,
    compressSoftRatio: cfg.agentCompressSoftRatio,
    compressLookaheadTurns: cfg.agentCompressLookaheadTurns,
    compressKeepTurns: cfg.agentCompressKeepTurns,
    validateMode: Boolean(validateMode),
    crossSeedConfirmMode: Boolean(crossSeedConfirmMode),
    hasMemory: Boolean(memoryContext?.trim()),
  });

  try {
    for (let i = 0; i < cfg.agentMaxSteps; i++) {
      if (shouldStop?.()) {
        finalText = finalText || "（已停止：收到退出信号）";
        stopReason = "stopped";
        log.info("loop_stopped", { atIteration: i });
        break;
      }

      const step = log.nextStep();
      const compressionFacts = () => {
        const ledgerFacts = failureLedger.toPromptFacts(lastStateKey);
        const supervisorFacts =
          validateMode || crossSeedConfirmMode
            ? supervisor.deterministicFacts()
            : "";
        return [supervisorFacts, ledgerFacts]
          .filter((s) => s && s.trim())
          .join("\n");
      };

      // Only swap context at a complete turn boundary. The immutable snapshot
      // prefix check preserves all turns appended while compression was running.
      if (backgroundCompression?.settled) {
        const task = backgroundCompression;
        const merged = task.compacted
          ? mergeCompressedSnapshot({
              current: messages,
              snapshot: task.snapshot,
              compacted: task.compacted,
              generation: compressionGeneration,
            })
          : null;
        if (merged) {
          messages.length = 0;
          messages.push(...merged);
          compressionGeneration += 1;
          lastPromptTokens = 0;
          log.info("background_compress_applied", {
            step,
            startedStep: task.startedStep,
            ms: Date.now() - task.startedAt,
            snapshotCount: task.snapshot.messages.length,
            afterCount: messages.length,
            afterEstimate: estimateTokens(messages),
          });
        } else {
          log.warn("background_compress_discarded", {
            step,
            startedStep: task.startedStep,
            reason: task.error ? "failed" : "stale_snapshot",
            error:
              task.error instanceof Error
                ? task.error.message
                : task.error
                  ? String(task.error)
                  : undefined,
          });
        }
        backgroundCompression = null;
      }

      const hardLimitReached = shouldCompressContext(
        lastPromptTokens,
        messages,
        cfg.agentCompressTriggerTokens,
      );
      if (hardLimitReached) {
        const fallbackReason = backgroundCompression
          ? "后台摘要在硬阈值前尚未完成"
          : "上下文已达到硬阈值且没有可用的后台摘要";
        if (backgroundCompression) {
          backgroundCompression.controller.abort();
          log.warn("background_compress_cancelled", {
            step,
            startedStep: backgroundCompression.startedStep,
            reason: "hard_limit",
          });
          backgroundCompression = null;
        }
        const compacted = compressMessagesDeterministic({
          cfg,
          messages,
          log,
          step,
          deterministicFacts: compressionFacts(),
          reason: fallbackReason,
        });
        if (compacted !== messages) {
          messages.length = 0;
          messages.push(...compacted);
          compressionGeneration += 1;
        }
        lastPromptTokens = 0;
      }

      const currentEstimate = estimateTokens(messages);
      if (
        !backgroundCompression &&
        !hardLimitReached &&
        shouldStartBackgroundCompression({
          currentTokens: currentEstimate,
          triggerTokens: cfg.agentCompressTriggerTokens,
          averageTurnGrowth,
          lookaheadTurns: cfg.agentCompressLookaheadTurns,
          softRatio: cfg.agentCompressSoftRatio,
        })
      ) {
        const snapshot: CompressionSnapshot = {
          generation: compressionGeneration,
          messages: messages.slice(),
        };
        const controller = new AbortController();
        const task: BackgroundCompressionTask = {
          snapshot,
          controller,
          startedStep: step,
          startedAt: Date.now(),
          settled: false,
          compacted: null,
          error: null,
          promise: Promise.resolve(),
        };
        task.promise = compressMessages({
          client,
          cfg,
          messages: snapshot.messages,
          log,
          step,
          deterministicFacts: compressionFacts(),
          signal: controller.signal,
        })
          .then((compacted) => {
            task.compacted = compacted;
            task.settled = true;
            log.info("background_compress_ready", {
              startedStep: task.startedStep,
              ms: Date.now() - task.startedAt,
              beforeCount: snapshot.messages.length,
              afterCount: compacted.length,
            });
          })
          .catch((err) => {
            task.error = err;
            task.settled = true;
            log.warn("background_compress_failed", {
              startedStep: task.startedStep,
              aborted: controller.signal.aborted,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        backgroundCompression = task;
        log.info("background_compress_started", {
          step,
          generation: compressionGeneration,
          currentEstimate,
          averageTurnGrowth: Math.round(averageTurnGrowth),
          lookaheadTurns: cfg.agentCompressLookaheadTurns,
          predictedEstimate:
            currentEstimate +
            averageTurnGrowth * cfg.agentCompressLookaheadTurns,
          triggerTokens: cfg.agentCompressTriggerTokens,
        });
      }

      const estimatePromptTokens = estimateTokens(messages);
      const t0 = Date.now();
      log.info("llm_request", {
        step,
        messageCount: messages.length,
        lastPromptTokens,
        estimateTokens: estimatePromptTokens,
      });

      if (cfg.agentAutoPause && i > 0) {
        await tryControl(ops, "pause");
        log.info("auto_pause", { step });
      }

      let timed: Awaited<ReturnType<typeof createTimedChatCompletion>>;
      try {
        timed = await createTimedChatCompletion({
          client,
          model: cfg.openaiModel,
          messages,
          tools: agentTools,
          toolChoice: "auto",
          estimatePromptTokens,
        });
      } catch (err) {
        log.error("llm_error", {
          step,
          ms: Date.now() - t0,
          status: (err as { status?: number })?.status,
          message: err instanceof Error ? err.message : String(err),
          type: (err as { error?: { type?: string } })?.error?.type,
        });
        throw err;
      }

      const message = timed.message;
      const reasoning = (message as { reasoning_content?: string })
        .reasoning_content;
      const usage = timed.usage;
      const speed = timed.speed;

      lastPromptTokens = usage?.prompt_tokens ?? estimatePromptTokens;

      log.info("llm_response", {
        step,
        ms: timed.ms,
        finishReason: timed.finishReason,
        hasContent: Boolean(message.content),
        contentPreview:
          typeof message.content === "string"
            ? message.content.slice(0, 240)
            : null,
        hasReasoning: Boolean(reasoning),
        reasoningPreview: reasoning ? reasoning.slice(0, 240) : null,
        toolCallCount: message.tool_calls?.length ?? 0,
        toolNames: message.tool_calls?.map((c) =>
          c.type === "function" ? c.function.name : c.type,
        ),
        usage: usage
          ? {
              prompt: usage.prompt_tokens,
              completion: usage.completion_tokens,
              total: usage.total_tokens,
            }
          : null,
        prefillTokens: speed.prefillTokens,
        decodeTokens: speed.decodeTokens,
        prefillMs: speed.prefillMs,
        decodeMs: speed.decodeMs,
        prefillTokPerSec: speed.prefillTokPerSec,
        decodeTokPerSec: speed.decodeTokPerSec,
        firstTokenMs: speed.firstTokenMs,
      });

      const totalTokens =
        usage?.total_tokens ??
        speed.prefillTokens + speed.decodeTokens;
      void ops
        .publishLlmStats({
          step,
          totalTokens,
          prefillTokens: speed.prefillTokens,
          decodeTokens: speed.decodeTokens,
          prefillTokPerSec: speed.prefillTokPerSec,
          decodeTokPerSec: speed.decodeTokPerSec,
        })
        .catch((err) => {
          log.warn("llm_stats_publish_failed", {
            step,
            error: err instanceof Error ? err.message : String(err),
          });
        });

      if (reasoning) {
        log.writeText(`step-${String(step).padStart(2, "0")}-reasoning.txt`, reasoning);
      }
      if (typeof message.content === "string" && message.content.length > 0) {
        log.writeText(`step-${String(step).padStart(2, "0")}-content.txt`, message.content);
      }

      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: message.content ?? null,
      };
      if (message.tool_calls) {
        assistantMsg.tool_calls = message.tool_calls;
      }
      if (reasoning) {
        assistantMsg.reasoning_content = reasoning;
      }
      messages.push(assistantMsg);

      const toolCalls = message.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        finalText = typeof message.content === "string" ? message.content : "";
        stopReason = "final_message";
        break;
      }

      for (const call of toolCalls) {
        if (call.type !== "function") {
          continue;
        }
        const name = call.function.name;
        const args = call.function.arguments ?? "{}";
        const toolT0 = Date.now();
        log.info("tool_call", {
          step,
          toolCallId: call.id,
          name,
          args: log.toolArgs(args),
        });

        let result: unknown;
        let ok = true;
        try {
          result = await runTool(ops, name, args, {
            step,
            supervisor,
            decisionLedger,
            tipValidationGuardrail,
          });
        } catch (err) {
          ok = false;
          result = {
            error: "tool_exception",
            detail: err instanceof Error ? err.message : String(err),
          };
        }

        log.info("tool_result", {
          step,
          toolCallId: call.id,
          name,
          ok,
          ms: Date.now() - toolT0,
          result: log.toolResult(result),
        });
        for (const event of supervisor.drainEvents()) {
          log.log(event.level, event.event, { step, ...event.data });
        }

        if (
          cfg.agentAutoPause &&
          name === "submit_actions" &&
          batchNeedsUnpause(args)
        ) {
          await tryControl(ops, "unpause");
          log.info("auto_unpause", { step, reason: "play_or_plan_batch" });
        }

        // Deferred wait plans need wall-clock sim time; do not let the next auto_pause freeze them.
        if (name === "submit_actions" && batchQueuedPlan(result)) {
          await waitForPlanDrain(ops, cfg, log, step, supervisor);
          for (const event of supervisor.drainEvents()) {
            log.log(event.level, event.event, { step, ...event.data });
          }
        }

        // Capture action failures for analysis + fact-only ledger (no auto-block).
        if (
          name === "submit_actions" &&
          result &&
          typeof result === "object" &&
          "results" in (result as object)
        ) {
          const results = (
            result as {
              results: Array<Record<string, unknown>>;
            }
          ).results;
          const failed = results.filter((r) => !r.ok);
          if (failed.length > 0) {
            log.warn("actions_partial_failure", {
              step,
              failed,
              okCount: results.length - failed.length,
              failCount: failed.length,
            });
            failureLedger.noteFailures(
              step,
              lastStateKey,
              results,
              extractSubmittedActions(args),
            );
          }
        }

        if (name === "get_state" && result && typeof result === "object") {
          lastStateKey = stateKeyFromGameState(result);
        }

        // Expose matching prior failures as facts when coarse state is unchanged.
        if (result && typeof result === "object" && !Array.isArray(result)) {
          const matching = failureLedger.matchingForState(lastStateKey);
          if (matching.length > 0) {
            result = {
              ...(result as Record<string, unknown>),
              actionFailureLedger: matching.slice(-12).map((e) => ({
                op: e.op,
                error: e.error,
                detail: e.detail,
                fingerprint: e.fingerprint,
                step: e.step,
              })),
            };
          }
        }

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(result),
        });

        // Stop when level ends (Excerpt). MainMenu is orchestrator's job.
        if (name === "get_state" && isLevelEnded(result)) {
          const sid =
            result && typeof result === "object"
              ? ((result as { screen?: { id?: string } }).screen?.id ?? "terminal")
              : "terminal";
          finalText =
            typeof message.content === "string" && message.content.length > 0
              ? message.content
              : `（关卡结束：${sid}）停止行动；根据结算/终局状态做中文总结。`;
          stopReason = "level_ended";
          log.info("loop_terminal", { step, screenId: sid });
        }

        // Early abandon: agent quit OilField to menu
        if (name === "submit_actions" && result && typeof result === "object" && "results" in result) {
          const results = (result as { results: Array<{ ok?: boolean; op?: string }> }).results;
          const abandoned = results.some(
            (r) =>
              r.ok &&
              (r.op === "abandon_level" || r.op === "quit_to_menu"),
          );
          if (abandoned) {
            finalText =
              typeof message.content === "string" && message.content.length > 0
                ? message.content
                : "（已放弃本局——死局/无翻盘路径）";
            stopReason = "abandoned";
            log.info("loop_abandoned", { step });
          }
        }
      }

      const observedTurnGrowth = Math.max(
        0,
        estimateTokens(messages) - estimatePromptTokens,
      );
      averageTurnGrowth = updateTurnGrowthEwma(
        averageTurnGrowth,
        observedTurnGrowth,
      );

      if (stopReason === "level_ended" || stopReason === "abandoned") {
        break;
      }
    }

    if (!finalText) {
      finalText = "（已停止：达到单局最大步数，且没有最终助手消息）";
      stopReason = "max_steps";
      log.warn("loop_max_steps", { maxSteps: cfg.agentMaxSteps });
    }
  } finally {
    if (backgroundCompression && !backgroundCompression.settled) {
      backgroundCompression.controller.abort();
      await backgroundCompression.promise;
    }
    log.writeText("messages.json", JSON.stringify(messages, null, 2));
    log.info("loop_end", { stopReason, finalPreview: finalText.slice(0, 240) });
  }

  return {
    finalText,
    stopReason,
    runDir: log.runDir,
    runId: log.runId,
    supervisorReport: supervisor.finish(),
  };
}
