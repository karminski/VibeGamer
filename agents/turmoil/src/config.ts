import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveEnvFile(): string {
  if (process.env.ENV_FILE) {
    return path.resolve(process.env.ENV_FILE);
  }
  // agents/turmoil/src -> repo/env/.env
  const candidate = path.resolve(__dirname, "../../../env/.env");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(__dirname, "../../../env/.env.example");
}

const envPath = resolveEnvFile();
dotenv.config({ path: envPath });

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    throw new Error(`Missing env ${name} (loaded from ${envPath})`);
  }
  return v;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  envPath,
  openaiApiKey: (process.env.OPENAI_API_KEY || process.env.MOONSHOT_API_KEY || "").trim(),
  openaiBaseUrl: req("OPENAI_BASE_URL", "https://api.moonshot.ai/v1").replace(/\/$/, ""),
  openaiModel: req("OPENAI_MODEL", "kimi-k2.7-code"),
  httpUserAgent: req("HTTP_USER_AGENT", "VibeGamer-TurmoilAgent/0.1"),
  /** Extra LLM HTTP attempts after the first failure (4xx/5xx except 401/403). */
  llmMaxRetries: num("LLM_MAX_RETRIES", 5),
  /** Fixed wait between LLM retries (seconds). */
  llmRetryIntervalSec: num("LLM_RETRY_INTERVAL_SEC", 10),
  /**
   * Per-attempt LLM HTTP timeout (ms). On timeout, createRetryFetch retries
   * (LLM_MAX_RETRIES / LLM_RETRY_INTERVAL_SEC) instead of exiting.
   * Covers chat/completions used by play loop, compress, and review.
   * Default 300s — DeepSeek/long-context calls routinely exceed 120s near game end.
   */
  llmRequestTimeoutMs: num("LLM_REQUEST_TIMEOUT_MS", 300_000),
  gameBaseUrl: req("GAME_BASE_URL", "http://127.0.0.1:17890").replace(/\/$/, ""),
  gameTimeoutMs: num("GAME_REQUEST_TIMEOUT_MS", 15000),
  gameDryRun: bool("GAME_DRY_RUN", false),
  agentMaxSteps: num("AGENT_MAX_STEPS", 40),
  omitFogCells: bool("AGENT_STATE_OMIT_FOG_CELLS", true),
  /** Compress chat when last prompt tokens >= this (Scheme A). */
  agentCompressTriggerTokens: num("AGENT_COMPRESS_TRIGGER_TOKENS", 64000),
  /** Start background compression at this fraction of the hard trigger. */
  agentCompressSoftRatio: num("AGENT_COMPRESS_SOFT_RATIO", 0.5),
  /** Also prewarm when EWMA growth predicts the hard trigger this many turns ahead. */
  agentCompressLookaheadTurns: num("AGENT_COMPRESS_LOOKAHEAD_TURNS", 2),
  /** Keep this many recent complete assistant+tool rounds after compress. */
  agentCompressKeepTurns: num("AGENT_COMPRESS_KEEP_TURNS", 4),
  /**
   * Target max tokens per compress segment. Packing prefers assistant/tool turn
   * boundaries; oversized tool payloads soft-split on \\n / sentence punctuation
   * with look-ahead (content is never silently discarded).
   */
  agentCompressSegmentTokens: num("AGENT_COMPRESS_SEGMENT_TOKENS", 12_000),
  /** Dump full messages.json before rebuild when compressing. */
  agentCompressDump: bool("AGENT_COMPRESS_DUMP", false),
  agentLogDir: process.env.AGENT_LOG_DIR
    ? path.resolve(process.env.AGENT_LOG_DIR)
    : path.resolve(path.dirname(envPath), "../agents/turmoil/logs"),
  agentLogMaxChars: num("AGENT_LOG_MAX_CHARS", 8000),
  /** 0 = infinite autoplay games */
  agentMaxGames: num("AGENT_MAX_GAMES", 0),
  /**
   * Wall-clock budget for a comparable experiment run (hours).
   * 0 = no time limit (still subject to AGENT_MAX_GAMES / SIGINT).
   */
  agentTimeBudgetHours: num("AGENT_TIME_BUDGET_HOURS", 0),
  /**
   * Comma-separated 10-digit seeds reserved for host-only hidden eval.
   * Required for generalization measurement; never injected into agent prompts.
   */
  agentHiddenSeeds: process.env.AGENT_HIDDEN_SEEDS?.trim() ?? "",
  /** Optional selection seed list (comma-separated). */
  agentSelectionSeeds: process.env.AGENT_SELECTION_SEEDS?.trim() ?? "",
  /** Run a hidden_eval after every N learning games (explore/validate/tip). */
  agentHiddenEvalEveryN: Math.max(0, num("AGENT_HIDDEN_EVAL_EVERY_N", 5)),
  /** Master switch for host-only hidden evaluation. */
  agentHiddenEvalEnabled: bool("AGENT_HIDDEN_EVAL_ENABLED", true),
  agentMemoryDir: process.env.AGENT_MEMORY_DIR
    ? path.resolve(process.env.AGENT_MEMORY_DIR)
    : path.resolve(path.dirname(envPath), "../agents/turmoil/memory"),
  agentBootTimeoutMs: num("AGENT_BOOT_TIMEOUT_MS", 60000),
  agentInterGameDelayMs: num("AGENT_INTER_GAME_DELAY_MS", 2000),
  agentHypothesisBudgetChars: num("AGENT_HYPOTHESIS_BUDGET_CHARS", 6000),
  /** Maximum expected profit regression for a Tip validation bundle. */
  agentTipRiskBudgetRatio: num("AGENT_TIP_RISK_BUDGET_RATIO", 0.1),
  /** Hard cash floor injected into Tip validation games. */
  agentTipMinimumCash: num("AGENT_TIP_MINIMUM_CASH", 100),
  /**
   * Minimum local tips required to plan a tip_validate bundle.
   * Default 1 enables cold-start; raise to 3 for denser batches.
   */
  agentTipMinLocalTips: Math.max(1, Math.min(6, num("AGENT_TIP_MIN_LOCAL_TIPS", 1))),
  /**
   * When true, tip_validate yields to pending hypothesis work after
   * AGENT_SCHED_TIP_GAMES_BEFORE_HYPOTHESIS consecutive tip games.
   */
  agentSchedFairness: bool("AGENT_SCHED_FAIRNESS", true),
  /** Tip games allowed before forcing a pending hypothesis validate/retry. */
  agentSchedTipGamesBeforeHypothesis: Math.max(
    1,
    num("AGENT_SCHED_TIP_GAMES_BEFORE_HYPOTHESIS", 3),
  ),
  agentAnticheatRewriteOnce: bool("AGENT_ANTICHEAT_REWRITE_ONCE", true),
  /** Pause game before each LLM call; unpause after play submit_actions. */
  agentAutoPause: bool("AGENT_AUTO_PAUSE", true),
  /** After enqueueing plan wait/*, keep game running until planQueue drains (ms). */
  agentPlanWaitTimeoutMs: num("AGENT_PLAN_WAIT_TIMEOUT_MS", 180000),
  /** Poll interval while waiting for planQueue to drain. */
  agentPlanWaitPollMs: num("AGENT_PLAN_WAIT_POLL_MS", 400),

  // ── Offline SkillOpt (P2) ──────────────────────────────────────────
  /** When true, explore/hidden_eval prefer skills/best_skill.md over full ledger. */
  agentSkilloptInjectBest: bool("AGENT_SKILLOPT_INJECT_BEST", true),
  /** Games since last optimize before offline step is eligible. */
  agentSkilloptTriggerGames: Math.max(0, num("AGENT_SKILLOPT_TRIGGER_GAMES", 20)),
  /** Min failure trajectories required to run patch (else harvest-only skip). */
  agentSkilloptMinFailures: Math.max(1, num("AGENT_SKILLOPT_MIN_FAILURES", 6)),
  /** Max trajectories harvested per optimize step (SkillOpt train.batch_size). */
  agentSkilloptBatchSize: Math.max(1, num("AGENT_SKILLOPT_BATCH_SIZE", 40)),
  /** Trajectories per reflect group M (SkillOpt gradient.minibatch_size). */
  agentSkilloptMinibatchSize: Math.max(1, num("AGENT_SKILLOPT_MINIBATCH_SIZE", 8)),
  /** Max edits per optimize step L (SkillOpt learning_rate). */
  agentSkilloptEditBudget: Math.max(1, num("AGENT_SKILLOPT_EDIT_BUDGET", 4)),
  /** Soft cap for best_skill.md characters (~2k tokens ≈ 8k chars). */
  agentSkilloptMaxChars: Math.max(1000, num("AGENT_SKILLOPT_MAX_CHARS", 8000)),
  /** Max relative hidden-score drop allowed on promote (0.05 = 5%). */
  agentSkilloptHiddenRegressionMax: Math.max(
    0,
    num("AGENT_SKILLOPT_HIDDEN_REGRESSION_MAX", 0.05),
  ),
  /** Reflect on failures only (skip success trajectories). */
  agentSkilloptFailureOnly: bool("AGENT_SKILLOPT_FAILURE_ONLY", true),
  /** Max active tips appended beside best_skill. */
  agentSkilloptMaxTipsWithSkill: Math.max(
    0,
    num("AGENT_SKILLOPT_MAX_TIPS_WITH_SKILL", 2),
  ),
  /** Print ASCII learning-curve chart to the terminal after each game. */
  agentTerminalCurve: bool("AGENT_TERMINAL_CURVE", true),
  /** Chart width (points) / height (rows). */
  agentTerminalCurveWidth: Math.max(8, num("AGENT_TERMINAL_CURVE_WIDTH", 48)),
  agentTerminalCurveHeight: Math.max(4, num("AGENT_TERMINAL_CURVE_HEIGHT", 8)),
};

export type AppConfig = typeof config;
