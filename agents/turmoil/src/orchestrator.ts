import type OpenAI from "openai";
import { config, type AppConfig } from "./config.js";
import { runAgentLoop } from "./agent/loop.js";
import { screenId } from "./agent/tools.js";
import { HttpGameOps } from "./game/HttpGameOps.js";
import type { GameOps } from "./game/GameOps.js";
import { createLlmClient } from "./llm/client.js";
import { AgentLogger } from "./log/AgentLogger.js";
import { runAntiCheat } from "./memory/antiCheat.js";
import { bootIntoOilField, exitToMainMenu } from "./memory/boot.js";
import {
  extractArea,
  extractProfit,
  extractReviewTerrain,
  extractSeed,
  GameLog,
  summarizeSessionSeeds,
} from "./memory/gameLog.js";
import {
  HypothesisStore,
  reservedValidateAttempts,
  type Hypothesis,
} from "./memory/hypothesisStore.js";
import { recoverStrandedValidations } from "./memory/recoverValidationAttempts.js";
import type {
  SupervisorReport,
  TrajectorySummary,
} from "./validation/supervisor.js";
import { buildHypothesisInjection } from "./memory/inject.js";
import { buildTipInjection } from "./memory/inject.js";
import { TipStore, type Tip } from "./memory/tipStore.js";
import { replayMemory } from "./memory/replayMemory.js";
import { DecisionLedger } from "./validation/tips/decisionLedger.js";
import {
  analyzeTerminalEconomics,
  type TerminalEconomicReport,
} from "./validation/tips/economicAnalyzers.js";
import {
  planAdaptiveRunC,
  planTipValidationBundle,
  settleAfterRunC,
  updateManifestRun,
  type TipValidationManifest,
} from "./validation/tips/bundlePlanner.js";
import { TipManifestStore } from "./validation/tips/manifestStore.js";
import {
  runReview,
  type ReviewItemResult,
  type ReviewResult,
} from "./memory/review.js";
import {
  markSessionNonGeneralization,
  parseMemoryCliArgs,
  resolveExploreBoot,
  resolveMemorySession,
  resolveTipBundleSeed,
} from "./memory/session.js";
import { SeedRegistry } from "./memory/seedRegistry.js";
import { HiddenEvalStore } from "./evaluation/hiddenEval.js";
import {
  LearningCurve,
  budgetExceeded,
} from "./metrics/learningCurve.js";
import { printLearningCurveTerminal } from "./metrics/terminalChart.js";
import { buildPlaybookInjection } from "./skillopt/injectSkill.js";
import {
  buildAttribution,
  decideCrossSeedConfirmation,
  decideValidation,
  extractMetrics,
  type ValidationDecision,
} from "./validation/attribution.js";
import { compareTrajectories } from "./validation/comparability.js";
import { checkMetricHeadroom } from "./validation/headroom.js";
import { findDuplicate } from "./memory/dedupe.js";
import {
  applyOutcome,
  classifyValidationOutcome,
} from "./memory/experimentLedger.js";
import { buildResearchAgenda } from "./memory/researchAgenda.js";
import {
  applyRetryDecision,
  inferRetryReviewPhase,
  runRetryReview,
} from "./memory/retryReview.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function persistExperimentOutcome(
  store: HypothesisStore,
  id: string,
  reason: string,
  validation: Parameters<typeof classifyValidationOutcome>[2],
): void {
  const hypothesis = store.get(id);
  if (!hypothesis) return;
  const classification = classifyValidationOutcome(
    hypothesis,
    reason,
    validation,
  );
  store.setExperiment(
    id,
    applyOutcome(hypothesis, classification, validation),
  );
}

function gameIdFromRun(runId: string, mode: string): string {
  return `${mode}_${runId}`;
}

/** Map incomplete validate terminals to distinct reason codes (not confounded). */
function incompleteValidateDecision(opts: {
  reviewReady: boolean;
  abandoned: boolean;
}): ValidationDecision {
  if (opts.abandoned) {
    return { decision: "inconclusive", reason: "validate_abandoned" };
  }
  if (!opts.reviewReady) {
    return { decision: "inconclusive", reason: "terminal_state_not_finalized" };
  }
  return { decision: "inconclusive", reason: "metric_unavailable" };
}

function pickRejectedAntiExample(
  store: HypothesisStore,
): Hypothesis | null {
  const rejected = store
    .list()
    .filter((h) => h.status === "rejected")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return rejected[0] ?? null;
}

function hasPendingHypothesisWork(store: HypothesisStore): boolean {
  const agenda = buildResearchAgenda(store.list());
  return (
    agenda.retryReviewCandidates.length > 0 ||
    Boolean(agenda.nextRetry) ||
    Boolean(agenda.nextCrossSeed) ||
    Boolean(agenda.nextPendingValidate)
  );
}

function isFinalizedExcerpt(state: unknown): boolean {
  if (screenId(state) !== "LevelExcerpt" || !state || typeof state !== "object") {
    return false;
  }
  const values = (state as { values?: Record<string, unknown> }).values;
  const excerpt =
    values?.excerpt && typeof values.excerpt === "object"
      ? (values.excerpt as Record<string, unknown>)
      : null;
  return excerpt?.statsFinalized === true;
}

async function playOneGame(opts: {
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  mode:
    | "explore"
    | "validate"
    | "cross_seed_confirm"
    | "tip_validate"
    | "hidden_eval";
  memoryContext: string;
  injectedIds: string[];
  activeCandidateId?: string | null;
  activeHypothesis?: Hypothesis | null;
  /** Seed pinned at boot — preferred over post-game extract. */
  knownSeed: string;
  userGoal: string;
  tipValidationGuardrail?: {
    minimumCash: number;
    deadlockGuardrail: boolean;
  };
  tipDefinitions?: Tip[];
  shouldStop?: () => boolean;
}): Promise<{
  log: AgentLogger;
  finalText: string;
  stopReason: string;
  seed: string;
  profit: number | null;
  area?: string;
  excerptState: unknown;
  reviewTerrain: unknown;
  reviewReady: boolean;
  supervisorReport: SupervisorReport;
  tipEconomicReport: TerminalEconomicReport;
}> {
  const log = AgentLogger.create({
    logRoot: opts.cfg.agentLogDir,
    maxToolChars: opts.cfg.agentLogMaxChars,
  });
  const decisionLedger = new DecisionLedger(
    log.runDir,
    gameIdFromRun(log.runId, opts.mode),
    opts.tipDefinitions,
  );

  log.info("game_start", {
    mode: opts.mode,
    knownSeed: opts.knownSeed,
    injectedIds: opts.injectedIds,
    activeCandidateId: opts.activeCandidateId ?? null,
  });

  const result = await runAgentLoop({
    client: opts.client,
    ops: opts.ops,
    cfg: opts.cfg,
    userGoal: opts.userGoal,
    log,
    memoryContext: opts.memoryContext,
    validateMode: opts.mode === "validate",
    crossSeedConfirmMode: opts.mode === "cross_seed_confirm",
    activeHypothesis: opts.activeHypothesis,
    decisionLedger,
    tipValidationGuardrail: opts.tipValidationGuardrail,
    shouldStop: opts.shouldStop,
  });

  let excerptState: unknown = null;
  let profit: number | null = null;
  let seed: string = opts.knownSeed;
  let area: string | undefined;
  let reviewTerrain: unknown = null;
  let reviewReady = false;
  for (let attempt = 1; attempt <= 3 && !reviewReady; attempt++) {
    try {
      let candidate = await opts.ops.getState(["excerpt", "hud"]);
      if (!extractSeed(candidate) || extractProfit(candidate) == null || !extractReviewTerrain(candidate)) {
        const compact = await opts.ops.getState();
        if (screenId(compact) === "LevelExcerpt") {
          candidate = compact;
        }
      }

      excerptState = candidate;
      profit = extractProfit(candidate);
      seed = extractSeed(candidate) ?? opts.knownSeed;
      area = extractArea(candidate);
      reviewTerrain = extractReviewTerrain(candidate);
      reviewReady = isFinalizedExcerpt(candidate) && profit != null;
      if (!reviewReady && attempt < 3) {
        await sleep(300);
      }
    } catch (err) {
      log.warn("post_game_state_failed", {
        attempt,
        message: err instanceof Error ? err.message : String(err),
      });
      if (attempt < 3) {
        await sleep(300);
      }
    }
  }

  // Prefer boot-pinned seed always for validate retests
  seed = opts.knownSeed || seed;
  const tipEconomicReport = analyzeTerminalEconomics({
    ledger: decisionLedger.snapshot(),
    excerptState,
  });

  log.writeText(
    "game_meta.json",
    JSON.stringify(
      {
        mode: opts.mode,
        seed,
        knownSeed: opts.knownSeed,
        profit,
        reviewReady,
        area,
        stopReason: result.stopReason,
        injectedIds: opts.injectedIds,
        activeCandidateId: opts.activeCandidateId ?? null,
        supervisorReport: result.supervisorReport,
        tipEconomicReport,
      },
      null,
      2,
    ),
  );

  log.writeSummary({
    runId: log.runId,
    ok: true,
    mode: opts.mode,
    seed,
    profit,
    stopReason: result.stopReason,
    final: result.finalText,
    runDir: log.runDir,
  });
  log.writeText("final.txt", result.finalText);
  log.writeText(
    "validation-report.json",
    JSON.stringify(result.supervisorReport, null, 2),
  );
  log.writeText(
    "tip-economic-report.json",
    JSON.stringify(tipEconomicReport, null, 2),
  );
  if (reviewTerrain) {
    log.writeText("review-terrain.json", JSON.stringify(reviewTerrain, null, 2));
  }

  return {
    log,
    finalText: result.finalText,
    stopReason: result.stopReason,
    seed,
    profit,
    area,
    excerptState,
    reviewTerrain,
    reviewReady,
    supervisorReport: result.supervisorReport,
    tipEconomicReport,
  };
}

async function ensureMenu(ops: GameOps, timeoutMs: number): Promise<void> {
  let exit = await exitToMainMenu({ ops, timeoutMs });
  if (!exit.ok) {
    const sid = screenId(await ops.getState());
    if (sid === "LevelExcerpt") {
      await ops.submitActions([{ op: "continue" }]);
    } else if (sid === "OilField") {
      await ops.submitActions([{ op: "abandon_level" }]);
    }
    exit = await exitToMainMenu({ ops, timeoutMs });
  }
}

async function runRetryReviewDecision(opts: {
  client: OpenAI;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  hypothesisId: string;
  phase: "same_seed" | "cross_seed";
  gameId?: string;
}): Promise<void> {
  const hypothesis = opts.store.get(opts.hypothesisId);
  if (!hypothesis) return;
  const { decision, raw } = await runRetryReview({
    client: opts.client,
    cfg: opts.cfg,
    hypothesis,
    phase: opts.phase,
  });
  const updated = applyRetryDecision(hypothesis, decision, opts.phase);
  opts.store.upsert(updated);
  opts.gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: decision.action === "retry_same" ? "retry_reviewed" : "retry_declined",
    gameId: opts.gameId,
    hypothesisId: hypothesis.id,
    phase: opts.phase,
    action: decision.action,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    expectedInformationGain: decision.expectedInformationGain,
    rawPreview: raw.slice(0, 400),
  });
}

async function settleSameSeedOutcome(opts: {
  client: OpenAI;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  hypothesisId: string;
  gameId: string;
  profit: number | null;
  decision: ReturnType<typeof decideValidation>;
  report: Partial<Hypothesis["validation"]> & {
    compliance?: Hypothesis["validation"]["compliance"];
    attribution?: Hypothesis["validation"]["attribution"];
    confounded?: boolean;
    violations?: string[];
  };
  baselineProfit: number;
  /** Charge formal validate counters for this finished attempt. */
  validationAttemptId?: string | null;
  /** When set, record promote seeds into the train/selection registry. */
  seedRegistry?: SeedRegistry;
}): Promise<void> {
  const {
    store,
    gameLog,
    hypothesisId,
    gameId,
    profit,
    decision,
    report,
    baselineProfit,
    validationAttemptId,
    seedRegistry,
  } = opts;
  if (validationAttemptId) {
    const committed = store.commitValidationAttempt(
      hypothesisId,
      validationAttemptId,
    );
    if (committed) {
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "validation_attempt_committed",
        gameId,
        hypothesisId,
        attemptId: validationAttemptId,
        validateAttemptCount: committed.experiment.validateAttemptCount,
        policyRetryCount: committed.experiment.policyRetryCount,
      });
    }
  } else {
    // Safety net: charge whatever in-flight intent remains.
    store.commitValidationAttempt(hypothesisId);
  }
  const validationReport = { ...report, reason: decision.reason };
  if (decision.decision === "accepted") {
    // OR promotion: same-seed accept enters playbook immediately.
    const validated = store.markValidated(
      hypothesisId,
      profit ?? 0,
      validationReport,
    );
    persistExperimentOutcome(
      store,
      hypothesisId,
      decision.reason,
      validationReport,
    );
    const selectionSeeds =
      validated?.experiment.evidence.selectionSeeds ?? [];
    if (seedRegistry) {
      for (const seed of selectionSeeds) seedRegistry.observeSelection(seed);
      if (validated?.validation.seed) {
        seedRegistry.observeSelection(validated.validation.seed);
      }
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_accepted",
      gameId,
      hypothesisId,
      baselineProfit,
      retestProfit: profit,
      delta:
        typeof profit === "number" ? profit - baselineProfit : null,
      reason: decision.reason,
      report,
      selectionSeeds,
    });
    console.log(
      `[autoplay] VALIDATED ${hypothesisId} delta=${
        typeof profit === "number"
          ? (profit - baselineProfit).toFixed(1)
          : "?"
      } (same-seed)`,
    );
    return;
  }
  if (decision.decision === "rejected") {
    store.markRejected(hypothesisId, profit, validationReport);
    persistExperimentOutcome(
      store,
      hypothesisId,
      decision.reason,
      validationReport,
    );
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_rejected",
      gameId,
      hypothesisId,
      baselineProfit,
      retestProfit: profit,
      delta:
        typeof profit === "number" ? profit - baselineProfit : null,
      reason: decision.reason,
      report,
    });
    console.log(`[autoplay] REJECTED ${hypothesisId}`);
    return;
  }

  store.markInconclusive(hypothesisId, profit, validationReport);
  persistExperimentOutcome(
    store,
    hypothesisId,
    decision.reason,
    validationReport,
  );
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "hypothesis_inconclusive",
    gameId,
    hypothesisId,
    baselineProfit,
    retestProfit: profit,
    delta:
      typeof profit === "number" ? profit - baselineProfit : null,
    reason: decision.reason,
    report,
  });
  console.log(`[autoplay] INCONCLUSIVE ${hypothesisId} (${decision.reason})`);
  const after = store.get(hypothesisId);
  if (after?.experiment.nextAction === "await_retry_review") {
    await runRetryReviewDecision({
      client: opts.client,
      cfg: opts.cfg,
      store,
      gameLog,
      hypothesisId,
      phase: "same_seed",
      gameId,
    });
  }
}

async function runScheduledRetry(opts: {
  candidate: Hypothesis;
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  playGoal: string;
  shouldStop: () => boolean;
  seedRegistry?: SeedRegistry;
  hiddenStability?: Record<string, number>;
}): Promise<boolean> {
  const {
    candidate,
    client,
    ops,
    cfg,
    store,
    gameLog,
    playGoal,
    shouldStop,
    seedRegistry,
    hiddenStability,
  } = opts;
  const scheduled = store.schedulePolicyRetry(candidate.id);
  if (!scheduled) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_retry_exhausted",
      hypothesisId: candidate.id,
    });
    return false;
  }
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "hypothesis_retry_scheduled",
    hypothesisId: candidate.id,
    policyRetryCount: scheduled.experiment.policyRetryCount,
    seed: scheduled.validation.seed,
  });
  const validating = store.beginValidateAttempt(scheduled.id, {
    kind: "policy_retry",
  });
  if (!validating) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_skipped_lifetime_cap",
      hypothesisId: scheduled.id,
      validateAttemptCount: scheduled.experiment.validateAttemptCount,
      maxValidateAttempts: scheduled.experiment.maxValidateAttempts,
    });
    const current = store.get(scheduled.id);
    if (current) {
      current.experiment.nextAction = "archive";
      current.status = "inconclusive";
      store.upsert(current);
    }
    return false;
  }
  const attemptId =
    validating.experiment.activeValidationAttempt?.attemptId ?? null;

  let boot = await bootIntoOilField({
    ops,
    mode: "fixed",
    fixedSeed: scheduled.validation.seed,
    timeoutMs: cfg.agentBootTimeoutMs,
  });
  if (!boot.ok) {
    await ensureMenu(ops, cfg.agentBootTimeoutMs);
    boot = await bootIntoOilField({
      ops,
      mode: "fixed",
      fixedSeed: scheduled.validation.seed,
      timeoutMs: cfg.agentBootTimeoutMs,
    });
  }
  if (!boot.ok || !boot.seed) {
    store.requeueValidationAttempt(
      scheduled.id,
      `validate_boot_failed:${boot.error ?? "no_seed"}`,
    );
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_attempt_requeued",
      hypothesisId: scheduled.id,
      attemptId,
      reason: `validate_boot_failed:${boot.error ?? "no_seed"}`,
      policyRetryCount: scheduled.experiment.policyRetryCount,
      validateAttemptCount: scheduled.experiment.validateAttemptCount,
    });
    return false;
  }

  const injection = buildHypothesisInjection({
    validated: store.validated(),
    active: store.get(scheduled.id),
    budgetChars: cfg.agentHypothesisBudgetChars,
    hiddenStability,
  });
  let validate: Awaited<ReturnType<typeof playOneGame>>;
  try {
    validate = await playOneGame({
      client,
      ops,
      cfg,
      mode: "validate",
      memoryContext: injection.text,
      injectedIds: injection.injectedIds,
      activeCandidateId: scheduled.id,
      activeHypothesis: store.get(scheduled.id),
      knownSeed: boot.seed,
      userGoal: playGoal,
      shouldStop,
    });
  } catch (err) {
    store.requeueValidationAttempt(
      scheduled.id,
      `validate_play_failed:${err instanceof Error ? err.message : String(err)}`,
    );
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_attempt_requeued",
      hypothesisId: scheduled.id,
      attemptId,
      reason: "validate_play_failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    await ensureMenu(ops, cfg.agentBootTimeoutMs).catch(() => undefined);
    throw err;
  }
  const gameId = gameIdFromRun(validate.log.runId, "validate_retry");
  const gameRow = gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId,
    mode: "validate",
    seed: boot.seed,
    area: validate.area,
    profit: validate.profit,
    stopReason: validate.stopReason,
    runId: validate.log.runId,
    runDir: validate.log.runDir,
    hypothesisIdsInjected: injection.injectedIds,
    activeCandidateId: scheduled.id,
    validationAttemptId: attemptId,
    validationAttemptKind: "policy_retry",
  });
  store.recordGameTouch(scheduled.id, gameRow.gameIndex);
  await ensureMenu(ops, cfg.agentBootTimeoutMs);

  const baselineState = {
    values: {
      excerpt: scheduled.experiment.evidence.baselineMetrics ?? {
        profit: scheduled.validation.baselineProfit,
      },
    },
  };
  const attribution = buildAttribution(baselineState, validate.excerptState);
  const baselineTrajectory = scheduled.experiment.evidence
    .baselineTrajectory as TrajectorySummary | undefined;
  const comparability = baselineTrajectory
    ? compareTrajectories(
        baselineTrajectory,
        validate.supervisorReport.trajectory,
      )
    : { confounded: true, reasons: ["baseline_trajectory_unavailable"] };
  const compliance = validate.supervisorReport.compliance;
  const report = {
    compliance,
    attribution,
    confounded: comparability.confounded,
    violations: [...compliance.violations, ...comparability.reasons],
  };
  const current = store.get(scheduled.id);
  if (current) {
    current.experiment.evidence.retestTrajectory =
      validate.supervisorReport.trajectory;
    store.setExperiment(current.id, current.experiment);
  }
  const decision =
    validate.reviewReady && validate.stopReason !== "abandoned"
      ? decideValidation({
          hypothesis: scheduled,
          compliance,
          attribution,
          confounded: comparability.confounded,
          comparabilityReasons: comparability.reasons,
        })
      : incompleteValidateDecision({
          reviewReady: validate.reviewReady,
          abandoned: validate.stopReason === "abandoned",
        });
  await settleSameSeedOutcome({
    client,
    cfg,
    store,
    gameLog,
    hypothesisId: scheduled.id,
    gameId,
    profit: validate.profit,
    decision,
    report: {
      ...report,
      reason: decision.reason,
    },
    baselineProfit: scheduled.validation.baselineProfit,
    validationAttemptId: attemptId,
    seedRegistry,
  });
  return true;
}

/** First same-seed validate for a queued await_validate candidate. */
async function runScheduledInitialValidation(opts: {
  candidate: Hypothesis;
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  playGoal: string;
  shouldStop: () => boolean;
  seedRegistry?: SeedRegistry;
  hiddenStability?: Record<string, number>;
}): Promise<boolean> {
  const {
    candidate,
    client,
    ops,
    cfg,
    store,
    gameLog,
    playGoal,
    shouldStop,
    seedRegistry,
    hiddenStability,
  } = opts;
  const current = store.get(candidate.id);
  if (
    !current ||
    current.status !== "candidate" ||
    current.experiment.nextAction !== "await_validate" ||
    !current.validationSpec
  ) {
    return false;
  }

  const validating = store.beginValidateAttempt(current.id, {
    kind: "initial",
  });
  if (!validating) {
    const stalled = store.get(current.id);
    if (stalled) {
      stalled.status = "inconclusive";
      stalled.experiment.nextAction = "archive";
      stalled.experiment.lessons = [
        ...stalled.experiment.lessons,
        "lifetime_validate_cap_reached",
      ].slice(-12);
      store.upsert(stalled);
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_skipped_lifetime_cap",
      hypothesisId: current.id,
      validateAttemptCount: current.experiment.validateAttemptCount,
      maxValidateAttempts: current.experiment.maxValidateAttempts,
    });
    return false;
  }
  const attemptId =
    validating.experiment.activeValidationAttempt?.attemptId ?? null;

  const seed = validating.validation.seed;
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "validate_started",
    hypothesisId: validating.id,
    seed,
    baselineProfit: validating.validation.baselineProfit,
    attemptId,
    validateAttemptCount: validating.experiment.validateAttemptCount,
    reservedValidateAttempts: reservedValidateAttempts(validating.experiment),
  });

  let boot = await bootIntoOilField({
    ops,
    mode: "fixed",
    fixedSeed: seed,
    timeoutMs: cfg.agentBootTimeoutMs,
  });
  if (!boot.ok) {
    await ensureMenu(ops, cfg.agentBootTimeoutMs);
    boot = await bootIntoOilField({
      ops,
      mode: "fixed",
      fixedSeed: seed,
      timeoutMs: cfg.agentBootTimeoutMs,
    });
  }
  if (!boot.ok || !boot.seed) {
    store.requeueValidationAttempt(
      validating.id,
      `validate_boot_failed:${boot.error ?? "no_seed"}`,
    );
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_attempt_requeued",
      hypothesisId: validating.id,
      attemptId,
      reason: `validate_boot_failed:${boot.error ?? "no_seed"}`,
      validateAttemptCount: validating.experiment.validateAttemptCount,
    });
    return false;
  }

  const injection = buildHypothesisInjection({
    validated: store.validated(),
    active: store.get(validating.id),
    budgetChars: cfg.agentHypothesisBudgetChars,
    hiddenStability,
  });
  let validate: Awaited<ReturnType<typeof playOneGame>>;
  try {
    validate = await playOneGame({
      client,
      ops,
      cfg,
      mode: "validate",
      memoryContext: injection.text,
      injectedIds: injection.injectedIds,
      activeCandidateId: validating.id,
      activeHypothesis: store.get(validating.id),
      knownSeed: boot.seed,
      userGoal: playGoal,
      shouldStop,
    });
  } catch (err) {
    store.requeueValidationAttempt(
      validating.id,
      `validate_play_failed:${err instanceof Error ? err.message : String(err)}`,
    );
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_attempt_requeued",
      hypothesisId: validating.id,
      attemptId,
      reason: "validate_play_failed",
      detail: err instanceof Error ? err.message : String(err),
    });
    await ensureMenu(ops, cfg.agentBootTimeoutMs).catch(() => undefined);
    throw err;
  }
  const gameId = gameIdFromRun(validate.log.runId, "validate");
  const gameRow = gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId,
    mode: "validate",
    seed: boot.seed,
    area: validate.area,
    profit: validate.profit,
    stopReason: validate.stopReason,
    runId: validate.log.runId,
    runDir: validate.log.runDir,
    hypothesisIdsInjected: injection.injectedIds,
    activeCandidateId: validating.id,
    validationAttemptId: attemptId,
    validationAttemptKind: "initial",
  });
  store.recordGameTouch(validating.id, gameRow.gameIndex);
  await ensureMenu(ops, cfg.agentBootTimeoutMs);

  const baselineState = {
    values: {
      excerpt: validating.experiment.evidence.baselineMetrics ?? {
        profit: validating.validation.baselineProfit,
      },
    },
  };
  const attribution = buildAttribution(baselineState, validate.excerptState);
  const baselineTrajectory = validating.experiment.evidence
    .baselineTrajectory as TrajectorySummary | undefined;
  const comparability = baselineTrajectory
    ? compareTrajectories(
        baselineTrajectory,
        validate.supervisorReport.trajectory,
      )
    : { confounded: true, reasons: ["baseline_trajectory_unavailable"] };
  const compliance = validate.supervisorReport.compliance;
  const report = {
    compliance,
    attribution,
    confounded: comparability.confounded,
    violations: [...compliance.violations, ...comparability.reasons],
  };
  const after = store.get(validating.id);
  if (after) {
    after.experiment.evidence.retestTrajectory =
      validate.supervisorReport.trajectory;
    store.setExperiment(after.id, after.experiment);
  }
  if (!validate.reviewReady) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_incomplete",
      gameId,
      hypothesisId: validating.id,
      reason: "terminal_state_not_finalized",
    });
  }
  const abandonedValidate = validate.stopReason === "abandoned";
  const decision =
    validate.reviewReady && !abandonedValidate
      ? decideValidation({
          hypothesis: validating,
          compliance,
          attribution,
          confounded: comparability.confounded,
          comparabilityReasons: comparability.reasons,
        })
      : incompleteValidateDecision({
          reviewReady: validate.reviewReady,
          abandoned: abandonedValidate,
        });
  await settleSameSeedOutcome({
    client,
    cfg,
    store,
    gameLog,
    hypothesisId: validating.id,
    gameId,
    profit: validate.profit,
    decision,
    report: {
      ...report,
      reason: decision.reason,
    },
    baselineProfit: validating.validation.baselineProfit,
    validationAttemptId: attemptId,
    seedRegistry,
  });
  return true;
}

async function processReviewItem(opts: {
  item: ReviewItemResult;
  client: OpenAI;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  exploreGameId: string;
  exploreGameIndex: number;
  exploreSeed: string;
  exploreProfit: number;
  exploreExcerptState: unknown;
  exploreTrajectory: TrajectorySummary;
  exploreFinalText: string;
  exploreReviewTerrain: unknown;
  exploreLog: AgentLogger;
}): Promise<"queued" | "backlogged" | "dropped"> {
  const {
    item,
    client,
    cfg,
    store,
    gameLog,
    exploreGameId,
    exploreGameIndex,
    exploreSeed,
    exploreProfit,
    exploreExcerptState,
    exploreTrajectory,
    exploreFinalText,
    exploreReviewTerrain,
    exploreLog,
  } = opts;

  if (!item.hypothesis) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "review_item_dropped",
      gameId: exploreGameId,
      batchRank: item.batchRank,
      reason: item.rejectReason ?? "rejected",
    });
    return "dropped";
  }

  let candidate = item.hypothesis;
  let kind = item.kind;
  const topicCooling = buildResearchAgenda(
    store.list().filter((hypothesis) => hypothesis.id !== candidate.id),
  ).topics.find((topic) => topic.topicKey === candidate.topicKey)?.coolingDown;
  if (topicCooling) {
    if (kind === "proposed" || kind === "backlog") {
      store.dropCandidate(candidate.id);
    } else {
      store.markBacklog(candidate.id, "topic_cooldown");
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "review_item_dropped",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      batchRank: item.batchRank,
      reason: "topic_cooldown",
    });
    return "dropped";
  }

  const duplicate = findDuplicate(
    candidate.claim,
    candidate.topicKey,
    store.list(),
    candidate.id,
  );
  if (duplicate) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_duplicate",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      duplicateOf: duplicate.hypothesisId,
      similarity: duplicate.similarity,
      batchRank: item.batchRank,
    });
    if (kind === "proposed" || kind === "backlog") {
      store.dropCandidate(candidate.id);
    } else {
      store.markBacklog(
        candidate.id,
        `duplicate_of:${duplicate.hypothesisId}`,
      );
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "review_item_dropped",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      batchRank: item.batchRank,
      reason: `duplicate_of:${duplicate.hypothesisId}`,
    });
    return "dropped";
  }

  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: kind === "revised" ? "hypothesis_revised" : "review_proposed",
    gameId: exploreGameId,
    hypothesisId: candidate.id,
    claim: candidate.claim,
    batchRank: item.batchRank,
  });

  let anti = await runAntiCheat({ client, cfg, hypothesis: candidate });
  store.setAntiCheat(candidate.id, anti.record);
  exploreLog.writeText(
    `anticheat-${candidate.id}.json`,
    JSON.stringify(anti, null, 2),
  );

  if (anti.verdict === "fail" && cfg.agentAnticheatRewriteOnce) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "anticheat_fail",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      reasons: anti.reasons,
      rewrite: true,
      batchRank: item.batchRank,
    });
    if (kind === "proposed" || kind === "backlog") {
      store.dropCandidate(candidate.id);
    } else {
      store.markBacklog(
        candidate.id,
        `anticheat_rewrite_required:${anti.reasons.join(";")}`,
      );
    }
    const rewrite = await runReview({
      client,
      cfg,
      store,
      gameId: exploreGameId,
      gameIndex: exploreGameIndex,
      seed: exploreSeed,
      profit: exploreProfit,
      finalText: exploreFinalText,
      excerptState: exploreExcerptState,
      reviewTerrain: exploreReviewTerrain,
      maxCandidates: 1,
      rewriteHint: `上一条假设未通过防作弊：${anti.reasons.join("；")}。请提出可迁移策略：不要坐标/种子/单图路径；可以保留与地图无关的行为或数字经验（如 N 辆马车、资金阈值）。claim 与说明用中文。只输出 1 条候选。`,
    });
    const rewritten = rewrite.items.find((entry) => entry.hypothesis)?.hypothesis;
    if (rewritten) {
      candidate = rewritten;
      kind = rewritten.validationSpec ? "proposed" : "backlog";
      const rewriteDup = findDuplicate(
        candidate.claim,
        candidate.topicKey,
        store.list(),
        candidate.id,
      );
      if (rewriteDup) {
        if (kind === "proposed" || kind === "backlog") {
          store.dropCandidate(candidate.id);
        } else {
          store.markBacklog(
            candidate.id,
            `duplicate_of:${rewriteDup.hypothesisId}`,
          );
        }
        gameLog.appendIteration({
          ts: new Date().toISOString(),
          type: "review_item_dropped",
          gameId: exploreGameId,
          hypothesisId: candidate.id,
          batchRank: item.batchRank,
          reason: `rewrite_duplicate_of:${rewriteDup.hypothesisId}`,
        });
        return "dropped";
      }
      anti = await runAntiCheat({ client, cfg, hypothesis: candidate });
      store.setAntiCheat(candidate.id, anti.record);
      exploreLog.writeText(
        `anticheat-rewrite-${candidate.id}.json`,
        JSON.stringify({ review: rewrite.raw, anti }, null, 2),
      );
    } else {
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "review_item_dropped",
        gameId: exploreGameId,
        batchRank: item.batchRank,
        reason: "anticheat_rewrite_none",
      });
      return "dropped";
    }
  }

  if (anti.verdict === "fail") {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "anticheat_fail",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      reasons: anti.reasons,
      batchRank: item.batchRank,
    });
    if (kind === "proposed" || kind === "backlog") {
      store.dropCandidate(candidate.id);
    } else {
      store.markBacklog(
        candidate.id,
        `anticheat_failed:${anti.reasons.join(";")}`,
      );
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "review_item_dropped",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      batchRank: item.batchRank,
      reason: "anticheat_failed",
    });
    return "dropped";
  }

  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "anticheat_pass",
    gameId: exploreGameId,
    hypothesisId: candidate.id,
    batchRank: item.batchRank,
  });

  if (!candidate.validationSpec || candidate.status === "backlog") {
    store.markBacklog(candidate.id, "validator_not_available");
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_backlogged",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      topicKey: candidate.topicKey,
      batchRank: item.batchRank,
    });
    return "backlogged";
  }

  const headroom = checkMetricHeadroom(
    exploreExcerptState,
    candidate.validationSpec,
  );
  if (!headroom.ok) {
    store.markInconclusive(candidate.id, null, {
      reason: headroom.reason,
    });
    persistExperimentOutcome(store, candidate.id, "no_headroom", {
      reason: "no_headroom",
      attribution: {
        baseline: {
          [candidate.validationSpec.primaryMetric.name]: headroom.baseline,
        },
        retest: {},
        deltas: {},
      },
    });
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_skipped_no_headroom",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      metric: candidate.validationSpec.primaryMetric.name,
      baseline: headroom.baseline,
      reason: headroom.reason,
      batchRank: item.batchRank,
    });
    return "dropped";
  }

  const queued = store.queueInitialValidation(candidate.id, {
    baselineMetrics: extractMetrics(exploreExcerptState),
    baselineTrajectory: exploreTrajectory,
  });
  if (!queued) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_skipped_lifetime_cap",
      gameId: exploreGameId,
      hypothesisId: candidate.id,
      validateAttemptCount: candidate.experiment.validateAttemptCount,
      maxValidateAttempts: candidate.experiment.maxValidateAttempts,
      batchRank: item.batchRank,
    });
    return "dropped";
  }

  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "candidate_queued",
    gameId: exploreGameId,
    hypothesisId: queued.id,
    batchRank: item.batchRank,
    seed: queued.validation.seed,
    baselineProfit: queued.validation.baselineProfit,
  });
  return "queued";
}

async function runCrossSeedConfirmation(opts: {
  candidate: Hypothesis;
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  store: HypothesisStore;
  gameLog: GameLog;
  playGoal: string;
  shouldStop: () => boolean;
  seedRegistry?: SeedRegistry;
  hiddenStability?: Record<string, number>;
}): Promise<boolean> {
  const {
    candidate,
    client,
    ops,
    cfg,
    store,
    gameLog,
    playGoal,
    shouldStop,
    seedRegistry,
    hiddenStability,
  } = opts;
  const scheduled = store.scheduleCrossSeedConfirm(candidate.id);
  if (!scheduled) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_retry_exhausted",
      hypothesisId: candidate.id,
      phase: "cross_seed",
    });
    return false;
  }
  const sourceSeed = scheduled.validation.seed;
  let boot = await bootIntoOilField({
    ops,
    mode: "random",
    timeoutMs: cfg.agentBootTimeoutMs,
  });
  if (boot.ok && boot.seed === sourceSeed) {
    await ensureMenu(ops, cfg.agentBootTimeoutMs);
    boot = await bootIntoOilField({
      ops,
      mode: "random",
      timeoutMs: cfg.agentBootTimeoutMs,
    });
  }
  if (!boot.ok || !boot.seed || boot.seed === sourceSeed) {
    const reason = `cross_seed_boot_failed:${boot.error ?? "same_or_missing_seed"}`;
    store.markInconclusive(scheduled.id, null, { reason });
    const current = store.get(scheduled.id);
    if (current) {
      current.experiment.nextAction = "archive";
      current.experiment.evidence.crossSeed = {
        sourceSeed,
        reason,
      };
      store.setExperiment(current.id, current.experiment);
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "cross_seed_confirm_inconclusive",
      hypothesisId: scheduled.id,
      reason,
      sourceSeed,
    });
    return false;
  }

  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "cross_seed_confirm_started",
    hypothesisId: scheduled.id,
    sourceSeed,
    confirmSeed: boot.seed,
    attempt: scheduled.experiment.crossSeedAttemptCount,
  });

  const injection = buildHypothesisInjection({
    validated: store.validated(),
    active: store.get(scheduled.id),
    budgetChars: cfg.agentHypothesisBudgetChars,
    hiddenStability,
  });
  const confirm = await playOneGame({
    client,
    ops,
    cfg,
    mode: "cross_seed_confirm",
    memoryContext: injection.text,
    injectedIds: injection.injectedIds,
    activeCandidateId: scheduled.id,
    activeHypothesis: store.get(scheduled.id),
    knownSeed: boot.seed,
    userGoal: playGoal,
    shouldStop,
  });
  const gameId = gameIdFromRun(confirm.log.runId, "cross_seed_confirm");
  const gameRow = gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId,
    mode: "cross_seed_confirm",
    seed: boot.seed,
    sourceSeed,
    area: confirm.area,
    profit: confirm.profit,
    stopReason: confirm.stopReason,
    runId: confirm.log.runId,
    runDir: confirm.log.runDir,
    hypothesisIdsInjected: injection.injectedIds,
    activeCandidateId: scheduled.id,
  });
  store.recordGameTouch(scheduled.id, gameRow.gameIndex);
  await ensureMenu(ops, cfg.agentBootTimeoutMs);

  const compliance = confirm.supervisorReport.compliance;
  const decision = decideCrossSeedConfirmation({
    compliance,
    reviewReady: confirm.reviewReady,
    abandoned: confirm.stopReason === "abandoned",
  });
  const crossSeed = {
    sourceSeed,
    confirmSeed: boot.seed,
    compliance,
    trajectory: confirm.supervisorReport.trajectory,
    reason: decision.reason,
  };

  if (decision.decision === "accepted") {
    const promoted = store.promoteValidated(scheduled.id, crossSeed);
    if (seedRegistry) {
      for (const seed of promoted?.experiment.evidence.selectionSeeds ?? []) {
        seedRegistry.observeSelection(seed);
      }
      seedRegistry.observeSelection(sourceSeed);
      seedRegistry.observeSelection(boot.seed);
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "hypothesis_cross_seed_confirmed",
      gameId,
      hypothesisId: scheduled.id,
      sourceSeed,
      confirmSeed: boot.seed,
      reason: decision.reason,
      compliance,
      selectionSeeds: promoted?.experiment.evidence.selectionSeeds ?? [],
    });
    console.log(
      `[autoplay] VALIDATED ${scheduled.id} via cross-seed ${boot.seed}`,
    );
    return true;
  }

  const current = store.get(scheduled.id);
  if (current) {
    current.experiment.evidence.crossSeed = crossSeed;
    current.experiment.nextAction =
      decision.reason === "strategy_not_exercised"
        ? "await_retry_review"
        : "archive";
    if (decision.reason !== "strategy_not_exercised") {
      current.status = "inconclusive";
      current.validation.decision = "inconclusive";
      current.validation.reason = decision.reason;
    }
    store.upsert(current);
  }
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "cross_seed_confirm_inconclusive",
    gameId,
    hypothesisId: scheduled.id,
    sourceSeed,
    confirmSeed: boot.seed,
    reason: decision.reason,
    compliance,
  });
  console.log(
    `[autoplay] CROSS-SEED INCONCLUSIVE ${scheduled.id} (${decision.reason})`,
  );
  if (decision.reason === "strategy_not_exercised") {
    await runRetryReviewDecision({
      client,
      cfg,
      store,
      gameLog,
      hypothesisId: scheduled.id,
      phase: "cross_seed",
      gameId,
    });
  }
  return true;
}

async function runScheduledTipValidation(opts: {
  manifest: TipValidationManifest;
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  hypothesisStore: HypothesisStore;
  tipStore: TipStore;
  manifestStore: TipManifestStore;
  gameLog: GameLog;
  playGoal: string;
  shouldStop: () => boolean;
  fixedSeedRefinement?: boolean;
  hiddenStability?: Record<string, number>;
}): Promise<boolean> {
  const {
    client,
    ops,
    cfg,
    hypothesisStore,
    tipStore,
    manifestStore,
    gameLog,
    playGoal,
    shouldStop,
    fixedSeedRefinement = false,
    hiddenStability,
  } = opts;
  let manifest = opts.manifest;
  const pendingRun = manifest.runs.find((run) => !run.completedGameId);
  if (!pendingRun) return false;
  let boot = await bootIntoOilField({
    ops,
    mode: "fixed",
    fixedSeed: pendingRun.seed,
    timeoutMs: cfg.agentBootTimeoutMs,
  });
  if (!boot.ok || !boot.seed) {
    await ensureMenu(ops, cfg.agentBootTimeoutMs).catch(() => undefined);
    boot = await bootIntoOilField({
      ops,
      mode: "fixed",
      fixedSeed: pendingRun.seed,
      timeoutMs: cfg.agentBootTimeoutMs,
    });
  }
  if (!boot.ok || !boot.seed) {
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "boot_failed",
      mode: "tip_validate",
      batchId: manifest.batchId,
      run: pendingRun.run,
      error: boot.error ?? "no_seed",
    });
    return false;
  }

  const hypothesisInjection = buildHypothesisInjection({
    validated: hypothesisStore.validated(),
    budgetChars: Math.floor(cfg.agentHypothesisBudgetChars * 0.5),
    hiddenStability,
  });
  const bundleTips = manifest.members
    .map((member) => tipStore.get(member.tipId))
    .filter((tip): tip is NonNullable<typeof tip> => Boolean(tip));
  const tipInjection = buildTipInjection({
    tips: [...tipStore.active(), ...bundleTips],
    experimentalTipIds: pendingRun.enabledTipIds,
    budgetChars: Math.floor(cfg.agentHypothesisBudgetChars * 0.5),
    riskBudgetRatio: manifest.riskBudgetRatio,
    minimumCashGuardrail: manifest.minimumCashGuardrail,
  });
  const memoryContext = [hypothesisInjection.text, tipInjection.text]
    .filter(Boolean)
    .join("\n\n");
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "tip_validation_started",
    batchId: manifest.batchId,
    run: pendingRun.run,
    role: pendingRun.role,
    tipIds: pendingRun.enabledTipIds,
    fixedSeedRefinement,
  });
  const result = await playOneGame({
    client,
    ops,
    cfg,
    mode: "tip_validate",
    memoryContext,
    injectedIds: hypothesisInjection.injectedIds,
    knownSeed: boot.seed,
    userGoal: playGoal,
    tipValidationGuardrail: {
      minimumCash: manifest.minimumCashGuardrail,
      deadlockGuardrail: manifest.deadlockGuardrail,
    },
    tipDefinitions: [...tipStore.active(), ...bundleTips],
    shouldStop,
  });
  const gameId = gameIdFromRun(result.log.runId, "tip_validate");
  const gameRow = gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId,
    mode: "tip_validate",
    seed: boot.seed,
    area: result.area,
    profit: result.profit,
    stopReason: result.stopReason,
    runId: result.log.runId,
    runDir: result.log.runDir,
    hypothesisIdsInjected: hypothesisInjection.injectedIds,
    tipIdsInjected: tipInjection.injectedIds,
    tipBatchId: manifest.batchId,
    tipRun: pendingRun.run,
    fixedSeedRefinement,
  });
  await ensureMenu(ops, cfg.agentBootTimeoutMs);

  if (pendingRun.run !== "A") {
    const quality =
      pendingRun.run === "C" ? "discriminator" : "ab_treatment";
    for (const member of manifest.members) {
      const tipResult = result.tipEconomicReport.tips.find(
        (entry) => entry.tipId === member.tipId,
      );
      tipStore.applyEvidence(
        member.tipId,
        {
          gameIndex: gameRow.gameIndex,
          opportunities: tipResult?.opportunityCount ?? 0,
          executions: tipResult?.executionCount ?? 0,
          utilizations: tipResult?.utilizationCount ?? 0,
          netValues:
            tipResult?.localNetValue == null ? [] : [tipResult.localNetValue],
          positiveOutcomes:
            tipResult?.localNetValue != null && tipResult.localNetValue > 0
              ? 1
              : 0,
          negativeOutcomes:
            tipResult?.localNetValue != null && tipResult.localNetValue < 0
              ? 1
              : 0,
          quality,
        },
        {
          passive: false,
          context: {
            actor: "tip_validation",
            reason: `batch_${pendingRun.run.toLowerCase()}_settlement`,
            gameId,
            batchId: manifest.batchId,
          },
        },
      );
    }
  }

  manifest = updateManifestRun(manifest, pendingRun.run, {
    gameId,
    profit: result.profit,
  });
  if (pendingRun.run === "B") {
    const control = manifest.runs.find((run) => run.run === "A")?.profit;
    const treatment = manifest.runs.find((run) => run.run === "B")?.profit;
    const delta =
      control != null && treatment != null ? treatment - control : null;
    const cashflow = result.tipEconomicReport.analyzers.find(
      (entry) => entry.analyzer === "cashflow",
    );
    const minimumCash = cashflow?.metrics.minimumCash;
    const guardrailBreached =
      (control != null &&
        treatment != null &&
        treatment < control * (1 - manifest.riskBudgetRatio)) ||
      (minimumCash != null && minimumCash < manifest.minimumCashGuardrail) ||
      result.stopReason === "abandoned";
    manifest = planAdaptiveRunC(manifest, {
      treatmentDelta: delta,
      guardrailBreached,
      confounded: !result.reviewReady,
      ambiguousTipIds: result.tipEconomicReport.tips
        .filter(
          (entry) =>
            entry.localNetValue == null || entry.executionCount === 0,
        )
        .map((entry) => entry.tipId),
    });
  } else if (pendingRun.run === "C") {
    const control = manifest.runs.find((run) => run.run === "A")?.profit;
    const discriminator = manifest.runs.find((run) => run.run === "C")?.profit;
    manifest = settleAfterRunC(manifest, {
      discriminatorDelta:
        control != null && discriminator != null
          ? discriminator - control
          : null,
      guardrailBreached:
        control != null &&
        discriminator != null &&
        discriminator < control * (1 - manifest.riskBudgetRatio),
    });
  }

  if (manifest.status === "complete" || manifest.status === "uncertain") {
    for (const member of manifest.members) {
      if (manifest.decision === "positive") {
        tipStore.promoteValidated(member.tipId, false, {
          actor: "tip_validation",
          reason: manifest.decisionReason ?? "bundle_positive",
          batchId: manifest.batchId,
        });
      } else if (manifest.decision === "negative") {
        tipStore.changeStatus(member.tipId, "shadow", {
          actor: "tip_validation",
          reason: manifest.decisionReason ?? "bundle_negative",
          batchId: manifest.batchId,
        });
      } else {
        tipStore.changeStatus(member.tipId, "uncertain", {
          actor: "tip_validation",
          reason: "three_run_limit_unclear",
          batchId: manifest.batchId,
        });
      }
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type:
        manifest.status === "uncertain"
          ? "tip_validation_uncertain"
          : "tip_validation_settled",
      batchId: manifest.batchId,
      decision: manifest.decision,
      reason: manifest.decisionReason,
    });
  }
  manifestStore.upsert(manifest);
  return true;
}

/** Host-only playbook evaluation on a held-out seed (never injected into prompts). */
async function runScheduledHiddenEval(opts: {
  client: OpenAI;
  ops: GameOps;
  cfg: AppConfig;
  store: HypothesisStore;
  tipStore: TipStore;
  memoryDir: string;
  registry: SeedRegistry;
  hiddenStore: HiddenEvalStore;
  gameLog: GameLog;
  playGoal: string;
  shouldStop: () => boolean;
  nonGeneralization: boolean;
}): Promise<boolean> {
  const seed = opts.hiddenStore.nextSeed(opts.registry);
  if (!seed) return false;
  opts.gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "hidden_eval_started",
    seed,
    nonGeneralization: opts.nonGeneralization,
  });
  let boot = await bootIntoOilField({
    ops: opts.ops,
    mode: "fixed",
    fixedSeed: seed,
    timeoutMs: opts.cfg.agentBootTimeoutMs,
  });
  if (!boot.ok || !boot.seed) {
    await ensureMenu(opts.ops, opts.cfg.agentBootTimeoutMs).catch(() => undefined);
    boot = await bootIntoOilField({
      ops: opts.ops,
      mode: "fixed",
      fixedSeed: seed,
      timeoutMs: opts.cfg.agentBootTimeoutMs,
    });
  }
  if (!boot.ok || !boot.seed) {
    opts.gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "boot_failed",
      mode: "hidden_eval",
      seed,
      error: boot.error ?? "no_seed",
    });
    return false;
  }

  const stability = opts.hiddenStore.summarize().hypothesisStability;
  // Playbook-only: best_skill when present; never inject active candidates.
  const playbook = buildPlaybookInjection({
    memoryDir: opts.memoryDir,
    validated: opts.store.validated(),
    tips: opts.tipStore.active(),
    budgetChars: opts.cfg.agentHypothesisBudgetChars,
    hiddenStability: stability,
    injectBestSkill: opts.cfg.agentSkilloptInjectBest,
    maxTipsWithSkill: opts.cfg.agentSkilloptMaxTipsWithSkill,
  });
  const result = await playOneGame({
    client: opts.client,
    ops: opts.ops,
    cfg: opts.cfg,
    mode: "hidden_eval",
    memoryContext: playbook.text,
    injectedIds: playbook.injectedIds,
    knownSeed: boot.seed,
    userGoal: opts.playGoal,
    tipDefinitions: opts.tipStore.active(),
    shouldStop: opts.shouldStop,
  });
  const gameId = gameIdFromRun(result.log.runId, "hidden_eval");
  const gameRow = opts.gameLog.appendGame({
    ts: new Date().toISOString(),
    gameId,
    mode: "hidden_eval",
    seed: boot.seed,
    area: result.area,
    profit: result.profit,
    stopReason: result.stopReason,
    runId: result.log.runId,
    runDir: result.log.runDir,
    hypothesisIdsInjected: playbook.injectedIds,
    tipIdsInjected: playbook.tipIds,
    nonGeneralization: opts.nonGeneralization,
    seedRole: "hidden",
  });
  await ensureMenu(opts.ops, opts.cfg.agentBootTimeoutMs);
  opts.hiddenStore.append({
    ts: new Date().toISOString(),
    gameId,
    gameIndex: gameRow.gameIndex,
    seed: boot.seed,
    profit: result.profit,
    stopReason: result.stopReason,
    runId: result.log.runId,
    runDir: result.log.runDir,
    hypothesisIdsInjected: playbook.injectedIds,
    tipIdsInjected: playbook.tipIds,
    nonGeneralization: opts.nonGeneralization,
  });
  opts.registry.advanceHiddenCursor();
  const summary = opts.hiddenStore.writeSummary();
  opts.gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "hidden_eval_settled",
    gameId,
    seed: boot.seed,
    profit: result.profit,
    hiddenMeanProfit: summary.meanProfit,
    hiddenCount: summary.count,
    // Host-only: do not put summary into any agent-facing channel.
    hostOnly: true,
  });
  console.log(
    `[autoplay] HIDDEN_EVAL seed=${boot.seed} profit=${
      result.profit ?? "?"
    } mean=${summary.meanProfit?.toFixed?.(1) ?? "?"} (host-only)`,
  );
  return true;
}

function recordCurvePoint(opts: {
  curve: LearningCurve;
  gameLog: GameLog;
  store: HypothesisStore;
  tipStore: TipStore;
  hiddenStore: HiddenEvalStore;
  gameRow: { gameIndex: number; mode: string; seed: string; profit: number | null };
  tipStarvationGames: number;
  nonGeneralization: boolean;
  sPeakHiddenMean: { value: number | null };
  printTerminal?: boolean;
  terminalWidth?: number;
  terminalHeight?: number;
}): void {
  const games = opts.gameLog.readGames();
  const game = games.find((g) => g.gameIndex === opts.gameRow.gameIndex);
  if (!game) return;
  const hiddenSummary = opts.hiddenStore.summarize();
  const point = opts.curve.buildPoint({
    game,
    games,
    hypotheses: opts.store.list(),
    tipActiveCount: opts.tipStore.active().length,
    hiddenSummary,
    tipStarvationGames: opts.tipStarvationGames,
    nonGeneralization: opts.nonGeneralization,
    sPeakHiddenMean: opts.sPeakHiddenMean.value,
  });
  opts.curve.append(point);
  if (point.sPeakHiddenMean != null) {
    opts.sPeakHiddenMean.value = point.sPeakHiddenMean;
  }
  opts.curve.export();
  if (opts.printTerminal !== false) {
    printLearningCurveTerminal(opts.curve.read(), {
      width: opts.terminalWidth,
      height: opts.terminalHeight,
    });
  }
}

async function runAutoplay(): Promise<void> {
  const cfg = config;
  const cli = parseMemoryCliArgs(process.argv.slice(2));
  const session = await resolveMemorySession(cfg.agentMemoryDir, cli);
  /** When set, explore + Tip A/B/C use this seed; Hypothesis validate/cross-seed unchanged. */
  const requestedSeed = cli.seed ?? null;
  const nonGeneralization = Boolean(requestedSeed);
  if (requestedSeed) {
    markSessionNonGeneralization(session.dir, requestedSeed);
  }

  const ops = new HttpGameOps(cfg);
  const client = createLlmClient(cfg);
  const store = new HypothesisStore(session.dir);
  const tipStore = new TipStore(session.dir);
  const tipManifestStore = new TipManifestStore(session.dir);
  const gameLog = new GameLog(session.dir);
  const seedRegistry = new SeedRegistry(session.dir, {
    hiddenSeedsEnv: cfg.agentHiddenSeeds,
    selectionSeedsEnv: cfg.agentSelectionSeeds,
  });
  const hiddenStore = new HiddenEvalStore(session.dir);
  const learningCurve = new LearningCurve(session.dir);
  const sPeakHiddenMean = {
    value: hiddenStore.summarize().peakProfit,
  };
  const sessionStartedAtMs = Date.now();
  const replayCheck = replayMemory(session.dir);
  if (
    replayCheck.duplicateEventIds.length === 0 &&
    replayCheck.invalidEvents.length === 0 &&
    (!replayCheck.snapshotMatches.hypotheses ||
      !replayCheck.snapshotMatches.tips)
  ) {
    replayMemory(session.dir, { repair: true });
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "memory_snapshot_recovered",
      before: replayCheck.snapshotMatches,
    });
  }

  let stopping = false;
  let forceExitArmed = false;
  const shouldStop = () => stopping;
  const onSig = (signal: NodeJS.Signals) => {
    if (forceExitArmed) {
      console.error(`\n[autoplay] force exit on second ${signal}`);
      process.exit(130);
    }
    forceExitArmed = true;
    stopping = true;
    console.log(
      `\n[autoplay] stop requested (${signal}) — finishing current step…`,
    );
    console.log("[autoplay] press Ctrl+C again to force exit");
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  // Windows Ctrl+Break
  process.on("SIGBREAK", onSig);

  console.log(`[autoplay] memorySession=${session.id} (${session.isNew ? "new" : "continue"})`);
  console.log(`[autoplay] memoryDir=${session.dir}`);
  console.log(`[autoplay] maxGames=${cfg.agentMaxGames || "infinite"}`);
  console.log(
    `[autoplay] timeBudgetHours=${cfg.agentTimeBudgetHours || "infinite"}`,
  );
  console.log(
    `[autoplay] hiddenSeeds=${seedRegistry.hiddenSeeds().length}` +
      ` selectionSeeds=${seedRegistry.load().selection.length}` +
      ` hiddenEvalEveryN=${cfg.agentHiddenEvalEveryN}` +
      ` hiddenEvalEnabled=${cfg.agentHiddenEvalEnabled}`,
  );
  if (requestedSeed) {
    const seedSummary = summarizeSessionSeeds(gameLog.readGames(), requestedSeed);
    console.log(`[autoplay] mode=single_seed_refinement seed=${requestedSeed}`);
    console.warn(
      `[autoplay] NON-GENERALIZATION: --seed refinement disables hidden_eval scoring`,
    );
    console.log(
      `[autoplay] sessionSeeds distinct=${seedSummary.distinctSeeds.length}` +
        ` matching=${seedSummary.matchingGameCount}` +
        ` other=${seedSummary.otherGameCount}`,
    );
    if (seedSummary.otherSeeds.length > 0) {
      console.warn(
        `[autoplay] WARNING: this session already contains other seeds ` +
          `(${seedSummary.otherSeeds.slice(0, 8).join(", ")}` +
          `${seedSummary.otherSeeds.length > 8 ? ", …" : ""}). ` +
          `Continuing with --seed ${requestedSeed}; explore/Tip validation will use the requested seed. ` +
          `Hypothesis same-seed validate still uses each hypothesis source seed; ` +
          `legacy cross-seed confirm may temporarily leave this seed.`,
      );
    }
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "seed_mode_started",
      seed: requestedSeed,
      nonGeneralization: true,
      distinctSeeds: seedSummary.distinctSeeds,
      otherSeeds: seedSummary.otherSeeds,
      matchingGameCount: seedSummary.matchingGameCount,
      otherGameCount: seedSummary.otherGameCount,
    });
  } else {
    console.log("[autoplay] mode=random_explore");
  }

  const recovered = recoverStrandedValidations(store, gameLog);
  for (const row of recovered) {
    console.log(
      `[autoplay] recovered validating ${row.hypothesisId}: ${row.action} ` +
        `validate ${row.before.validateAttemptCount}→${row.after.validateAttemptCount} ` +
        `policy ${row.before.policyRetryCount}→${row.after.policyRetryCount} ` +
        `(${row.reason})`,
    );
  }

  try {
    const health = await ops.health();
    if (!health.ok) {
      throw new Error(`Game health not ok: ${JSON.stringify(health)}`);
    }
  } catch (err) {
    console.error("[autoplay] game health failed:", err);
    throw err;
  }

  let gamesPlayed = 0;
  /** Consecutive tip_validate games since last hypothesis work (fairness). */
  let tipGamesSinceHypothesis = 0;
  const playGoal =
    "进行一局高质量的 Turmoil 单人油田经营。用 get_state 与 submit_actions 尽量提高利润。若注入了已验证假设请优先遵循。若局面明显死局（没钱、无法再产生收入），提交 abandon_level 并简短说明。关卡结束（LevelExcerpt）时停止并用中文简要总结。全程用中文思考与回复。";

  const hiddenStabilityOf = () =>
    hiddenStore.summarize().hypothesisStability;

  const noteFinishedGame = (opts: {
    observeTrain?: boolean;
    tipStarvationGames: number;
  }) => {
    const last = gameLog.readGames().at(-1);
    if (!last) return;
    if (opts.observeTrain) seedRegistry.observeTrain(last.seed);
    recordCurvePoint({
      curve: learningCurve,
      gameLog,
      store,
      tipStore,
      hiddenStore,
      gameRow: last,
      tipStarvationGames: opts.tipStarvationGames,
      nonGeneralization,
      sPeakHiddenMean,
      printTerminal: cfg.agentTerminalCurve,
      terminalWidth: cfg.agentTerminalCurveWidth,
      terminalHeight: cfg.agentTerminalCurveHeight,
    });
  };

  while (!stopping) {
    const budget = budgetExceeded({
      startedAtMs: sessionStartedAtMs,
      timeBudgetHours: cfg.agentTimeBudgetHours,
      gamesPlayed,
      maxGames: cfg.agentMaxGames,
    });
    if (budget.exceeded) {
      console.log(`[autoplay] budget exhausted: ${budget.reason}`);
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "budget_exhausted",
        reason: budget.reason,
        gamesPlayed,
      });
      const exported = learningCurve.export();
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "learning_curve_exported",
        jsonPath: exported.jsonPath,
        csvPath: exported.csvPath,
        points: exported.points.length,
      });
      break;
    }

    let activeTipManifest = tipManifestStore.active();
    if (!activeTipManifest && tipStore.candidates().length > 0) {
      const tipBundleSeed = resolveTipBundleSeed({
        requestedSeed,
        lastGameSeed: gameLog.readGames().at(-1)?.seed,
      });
      if (tipBundleSeed) {
        const planned = planTipValidationBundle(tipStore.candidates(), {
          seed: tipBundleSeed,
          riskBudgetRatio: cfg.agentTipRiskBudgetRatio,
          minimumCashGuardrail: cfg.agentTipMinimumCash,
          minLocalTips: cfg.agentTipMinLocalTips,
        });
        if (planned) {
          for (const member of planned.members) {
            tipStore.changeStatus(member.tipId, "experimental", {
              actor: "bundle_planner",
              reason: `selected_for:${planned.batchId}`,
              batchId: planned.batchId,
            });
          }
          tipManifestStore.upsert(planned);
          gameLog.appendIteration({
            ts: new Date().toISOString(),
            type: "tip_bundle_planned",
            batchId: planned.batchId,
            seed: planned.seed,
            tipIds: planned.members.map((member) => member.tipId),
            estimatedRiskRatio: planned.estimatedRiskRatio,
            fixedSeedRefinement: Boolean(requestedSeed),
          });
          activeTipManifest = planned;
        }
      }
    }
    if (activeTipManifest) {
      const deferTipForHypothesis =
        cfg.agentSchedFairness &&
        tipGamesSinceHypothesis >= cfg.agentSchedTipGamesBeforeHypothesis &&
        hasPendingHypothesisWork(store);
      if (deferTipForHypothesis) {
        gameLog.appendIteration({
          ts: new Date().toISOString(),
          type: "tip_deferred_for_hypothesis",
          batchId: activeTipManifest.batchId,
          tipGamesSinceHypothesis,
          threshold: cfg.agentSchedTipGamesBeforeHypothesis,
        });
        // Fall through to hypothesis scheduling; tip manifest stays active.
        // Counter resets only after a hypothesis/explore game actually runs.
      } else {
        const ran = await runScheduledTipValidation({
          manifest: activeTipManifest,
          client,
          ops,
          cfg,
          hypothesisStore: store,
          tipStore,
          manifestStore: tipManifestStore,
          gameLog,
          playGoal,
          shouldStop,
          fixedSeedRefinement: Boolean(
            requestedSeed && activeTipManifest.seed === requestedSeed,
          ),
          hiddenStability: hiddenStabilityOf(),
        });
        if (ran) {
          gamesPlayed += 1;
          tipGamesSinceHypothesis += 1;
          noteFinishedGame({
            observeTrain: true,
            tipStarvationGames: tipGamesSinceHypothesis,
          });
        }
        await sleep(cfg.agentInterGameDelayMs);
        continue;
      }
    }

    const agenda = buildResearchAgenda(store.list());
    // Resume gap: if we exited after writing await_retry_review but before
    // Retry Reviewer finished, drain those decisions before any new explore.
    if (agenda.retryReviewCandidates.length > 0) {
      for (const candidate of agenda.retryReviewCandidates) {
        if (stopping) break;
        const phase = inferRetryReviewPhase(candidate);
        console.log(
          `[autoplay] resume Retry Reviewer ${candidate.id} (${phase})`,
        );
        await runRetryReviewDecision({
          client,
          cfg,
          store,
          gameLog,
          hypothesisId: candidate.id,
          phase,
        });
      }
      continue;
    }
    if (agenda.nextRetry) {
      const ran = await runScheduledRetry({
        candidate: agenda.nextRetry,
        client,
        ops,
        cfg,
        store,
        gameLog,
        playGoal,
        shouldStop,
        seedRegistry,
        hiddenStability: hiddenStabilityOf(),
      });
      if (ran) {
        gamesPlayed += 1;
        tipGamesSinceHypothesis = 0;
        noteFinishedGame({ observeTrain: true, tipStarvationGames: 0 });
      }
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }
    if (agenda.nextCrossSeed) {
      const ran = await runCrossSeedConfirmation({
        candidate: agenda.nextCrossSeed,
        client,
        ops,
        cfg,
        store,
        gameLog,
        playGoal,
        shouldStop,
        seedRegistry,
        hiddenStability: hiddenStabilityOf(),
      });
      if (ran) {
        gamesPlayed += 1;
        tipGamesSinceHypothesis = 0;
        noteFinishedGame({ observeTrain: true, tipStarvationGames: 0 });
      }
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }
    if (agenda.nextPendingValidate) {
      const ran = await runScheduledInitialValidation({
        candidate: agenda.nextPendingValidate,
        client,
        ops,
        cfg,
        store,
        gameLog,
        playGoal,
        shouldStop,
        seedRegistry,
        hiddenStability: hiddenStabilityOf(),
      });
      if (ran) {
        gamesPlayed += 1;
        tipGamesSinceHypothesis = 0;
        noteFinishedGame({ observeTrain: true, tipStarvationGames: 0 });
      }
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }

    // --- HIDDEN EVAL (host-only; never before agenda drained) ---
    if (
      hiddenStore.shouldRun({
        registry: seedRegistry,
        gamesPlayed,
        everyN: cfg.agentHiddenEvalEveryN,
        nonGeneralization,
        enabled: cfg.agentHiddenEvalEnabled,
      })
    ) {
      const ran = await runScheduledHiddenEval({
        client,
        ops,
        cfg,
        store,
        tipStore,
        memoryDir: session.dir,
        registry: seedRegistry,
        hiddenStore,
        gameLog,
        playGoal,
        shouldStop,
        nonGeneralization,
      });
      if (ran) {
        gamesPlayed += 1;
        noteFinishedGame({ observeTrain: false, tipStarvationGames: tipGamesSinceHypothesis });
      } else {
        gameLog.appendIteration({
          ts: new Date().toISOString(),
          type: "hidden_eval_skipped",
          reason: "no_hidden_seed_or_boot_failed",
          gamesPlayed,
        });
      }
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }

    // --- EXPLORE ---
    const exploreBoot = resolveExploreBoot({ requestedSeed });
    const boot = await bootIntoOilField({
      ops,
      ...exploreBoot,
      timeoutMs: cfg.agentBootTimeoutMs,
    });
    if (!boot.ok || !boot.seed) {
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "boot_failed",
        mode: "explore",
        error: boot.error ?? "no_seed",
        steps: boot.steps,
        fixedSeedRefinement: Boolean(requestedSeed),
        seed: requestedSeed ?? undefined,
      });
      console.error("[autoplay] explore boot failed:", boot.error, boot.steps);
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }

    const validated = store.validated();
    const playbook = buildPlaybookInjection({
      memoryDir: session.dir,
      validated,
      tips: tipStore.active(),
      budgetChars: cfg.agentHypothesisBudgetChars,
      includeRejectedAntiExample: pickRejectedAntiExample(store),
      hiddenStability: hiddenStabilityOf(),
      injectBestSkill: cfg.agentSkilloptInjectBest,
      maxTipsWithSkill: cfg.agentSkilloptMaxTipsWithSkill,
    });

    const explore = await playOneGame({
      client,
      ops,
      cfg,
      mode: "explore",
      memoryContext: playbook.text,
      injectedIds: playbook.injectedIds,
      knownSeed: boot.seed,
      userGoal: playGoal,
      tipDefinitions: tipStore.active(),
      shouldStop,
    });
    gamesPlayed += 1;
    tipGamesSinceHypothesis = 0;

    if (stopping) break;

    const exploreGameId = gameIdFromRun(explore.log.runId, "explore");
    const exploreSeed = boot.seed;
    const exploreProfit = explore.profit ?? 0;
    const abandonedExplore = explore.stopReason === "abandoned";

    const exploreGame = gameLog.appendGame({
      ts: new Date().toISOString(),
      gameId: exploreGameId,
      mode: "explore",
      seed: exploreSeed,
      area: explore.area,
      profit: explore.profit,
      stopReason: explore.stopReason,
      runId: explore.log.runId,
      runDir: explore.log.runDir,
      hypothesisIdsInjected: playbook.injectedIds,
      tipIdsInjected: playbook.tipIds,
      fixedSeedRefinement: Boolean(requestedSeed),
      nonGeneralization,
      seedRole: seedRegistry.roleOf(exploreSeed) === "hidden"
        ? "hidden"
        : "train",
    });
    noteFinishedGame({ observeTrain: true, tipStarvationGames: 0 });
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: abandonedExplore ? "game_abandoned" : "game_recorded",
      gameId: exploreGameId,
      gameIndex: exploreGame.gameIndex,
      mode: "explore",
      seed: exploreSeed,
      profit: explore.profit,
      stopReason: explore.stopReason,
      fixedSeedRefinement: Boolean(requestedSeed),
      nonGeneralization,
      playbookSource: playbook.source,
    });

    await ensureMenu(ops, cfg.agentBootTimeoutMs);

    for (const tipResult of explore.tipEconomicReport.tips) {
      if (!playbook.tipIds.includes(tipResult.tipId)) continue;
      tipStore.applyEvidence(
        tipResult.tipId,
        {
          gameIndex: exploreGame.gameIndex,
          opportunities: tipResult.opportunityCount,
          executions: tipResult.executionCount,
          utilizations: tipResult.utilizationCount,
          netValues:
            tipResult.localNetValue == null ? [] : [tipResult.localNetValue],
          positiveOutcomes:
            tipResult.localNetValue != null && tipResult.localNetValue > 0
              ? 1
              : 0,
          negativeOutcomes:
            tipResult.localNetValue != null && tipResult.localNetValue < 0
              ? 1
              : 0,
          eligibleWithoutUse:
            tipResult.opportunityCount > 0 && tipResult.utilizationCount === 0
              ? 1
              : 0,
          quality: "passive",
        },
        {
          passive: true,
          context: {
            actor: "explore_passive_evidence",
            gameId: exploreGameId,
            reason: "ordinary_game_passive_only",
          },
        },
      );
    }

    if (stopping) break;
    if (!explore.reviewReady) {
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "review_incomplete",
        gameId: exploreGameId,
        mode: "explore",
        reason: "terminal_state_not_finalized",
      });
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }

    // Abandoned explores still allow review (learn from failure).
    // --- REVIEW (batch) → queue; validate runs on later loop iterations ---
    const review: ReviewResult = await runReview({
      client,
      cfg,
      store,
      gameId: exploreGameId,
      gameIndex: exploreGame.gameIndex,
      seed: exploreSeed,
      profit: exploreProfit,
      finalText: explore.finalText,
      excerptState: explore.excerptState,
      reviewTerrain: explore.reviewTerrain,
      tipStore,
      tipEconomicReport: explore.tipEconomicReport,
    });

    if (
      review.kind === "none" ||
      (review.items.length === 0 && review.tips.length === 0)
    ) {
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "review_none",
        gameId: exploreGameId,
        rawPreview: review.raw.slice(0, 400),
      });
      explore.log.writeText(
        "review.json",
        JSON.stringify({ kind: "none", raw: review.raw }, null, 2),
      );
      await sleep(cfg.agentInterGameDelayMs);
      continue;
    }

    explore.log.writeText(
      "review.json",
      JSON.stringify(
        {
          kind: review.kind,
          items: review.items.map((entry) => ({
            kind: entry.kind,
            batchRank: entry.batchRank,
            rejectReason: entry.rejectReason,
            hypothesis: entry.hypothesis,
          })),
          tips: review.tips,
          raw: review.raw,
        },
        null,
        2,
      ),
    );

    let queuedCount = 0;
    let backloggedCount = 0;
    let droppedCount = 0;
    const queuedIds: string[] = [];
    for (const item of review.items) {
      if (stopping) break;
      const outcome = await processReviewItem({
        item,
        client,
        cfg,
        store,
        gameLog,
        exploreGameId,
        exploreGameIndex: exploreGame.gameIndex,
        exploreSeed,
        exploreProfit,
        exploreExcerptState: explore.excerptState,
        exploreTrajectory: explore.supervisorReport.trajectory,
        exploreFinalText: explore.finalText,
        exploreReviewTerrain: explore.reviewTerrain,
        exploreLog: explore.log,
      });
      if (outcome === "queued") {
        queuedCount += 1;
        if (item.hypothesis) queuedIds.push(item.hypothesis.id);
      } else if (outcome === "backlogged") {
        backloggedCount += 1;
      } else {
        droppedCount += 1;
      }
    }

    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "review_batch_proposed",
      gameId: exploreGameId,
      gameIndex: exploreGame.gameIndex,
      seed: exploreSeed,
      itemCount: review.items.length,
      queuedCount,
      backloggedCount,
      droppedCount,
      candidateIds: queuedIds,
    });

    await sleep(cfg.agentInterGameDelayMs);
  }

  const exported = learningCurve.export();
  gameLog.appendIteration({
    ts: new Date().toISOString(),
    type: "learning_curve_exported",
    jsonPath: exported.jsonPath,
    csvPath: exported.csvPath,
    points: exported.points.length,
  });
  console.log(
    `[autoplay] done — learning curve points=${exported.points.length}` +
      ` csv=${exported.csvPath}`,
  );
  console.log(
    `[autoplay] offline SkillOpt: npm run skillopt:offline -- --memory ${session.id}` +
      `  (triggerGames=${cfg.agentSkilloptTriggerGames}` +
      ` minFailures=${cfg.agentSkilloptMinFailures})`,
  );
}

runAutoplay().catch((err) => {
  console.error(err);
  process.exit(1);
});
