import type { GameLog, GameLogRow } from "./gameLog.js";
import type { Hypothesis, HypothesisStore } from "./hypothesisStore.js";

export type RecoverValidationResult = {
  hypothesisId: string;
  action: "requeued" | "incomplete_requeued" | "noop";
  before: {
    status: Hypothesis["status"];
    validateAttemptCount: number;
    policyRetryCount: number;
    hasActive: boolean;
  };
  after: {
    status: Hypothesis["status"];
    validateAttemptCount: number;
    policyRetryCount: number;
    nextAction: Hypothesis["experiment"]["nextAction"];
  };
  reason: string;
  attemptId?: string;
  gameId?: string;
};

/**
 * On autoplay boot, resolve stranded `validating` hypotheses:
 * - active intent + matching game row → requeue without charging lifetime budget
 *   (settlement was interrupted; do not burn maxValidateAttempts)
 * - active intent + no game row → clear intent and requeue (no charge)
 * - legacy validating without intent → rebuild counts from games.jsonl
 */
export function recoverStrandedValidations(
  store: HypothesisStore,
  gameLog: GameLog,
): RecoverValidationResult[] {
  const games = gameLog.readGames();
  const results: RecoverValidationResult[] = [];

  for (const hypothesis of store.list()) {
    if (hypothesis.status !== "validating") continue;
    const before = snapshot(hypothesis);
    const active = hypothesis.experiment.activeValidationAttempt;

    if (active) {
      const game = findAttemptGame(games, hypothesis.id, active.attemptId);
      if (game) {
        // P0.8: interrupted settlement must not charge validateAttemptCount.
        const requeued = store.requeueValidationAttempt(
          hypothesis.id,
          "validation_incomplete:settlement_interrupted",
        );
        if (!requeued) continue;
        results.push({
          hypothesisId: hypothesis.id,
          action: "incomplete_requeued",
          before,
          after: afterSnapshot(requeued),
          reason: "game_finished_settlement_missing",
          attemptId: active.attemptId,
          gameId: game.gameId,
        });
        gameLog.appendIteration({
          ts: new Date().toISOString(),
          type: "validation_attempt_incomplete",
          hypothesisId: hypothesis.id,
          attemptId: active.attemptId,
          gameId: game.gameId,
          validateAttemptCount: requeued.experiment.validateAttemptCount,
          policyRetryCount: requeued.experiment.policyRetryCount,
          charged: false,
        });
        continue;
      }

      const requeued = store.requeueValidationAttempt(
        hypothesis.id,
        "validation_attempt_requeued:no_completed_game",
      );
      if (!requeued) continue;
      results.push({
        hypothesisId: hypothesis.id,
        action: "requeued",
        before,
        after: afterSnapshot(requeued),
        reason: "active_attempt_without_game",
        attemptId: active.attemptId,
      });
      gameLog.appendIteration({
        ts: new Date().toISOString(),
        type: "validation_attempt_requeued",
        hypothesisId: hypothesis.id,
        attemptId: active.attemptId,
        reason: "active_attempt_without_game",
        validateAttemptCount: requeued.experiment.validateAttemptCount,
        policyRetryCount: requeued.experiment.policyRetryCount,
      });
      continue;
    }

    const repaired = store.repairLegacyValidating(hypothesis.id, games);
    if (!repaired) continue;
    results.push({
      hypothesisId: hypothesis.id,
      action: "requeued",
      before,
      after: afterSnapshot(repaired),
      reason: "legacy_validating_repaired_from_games",
    });
    gameLog.appendIteration({
      ts: new Date().toISOString(),
      type: "validation_attempt_requeued",
      hypothesisId: hypothesis.id,
      reason: "legacy_validating_repaired_from_games",
      validateAttemptCount: repaired.experiment.validateAttemptCount,
      policyRetryCount: repaired.experiment.policyRetryCount,
    });
  }

  return results;
}

function findAttemptGame(
  games: GameLogRow[],
  hypothesisId: string,
  attemptId: string,
): GameLogRow | undefined {
  return games.find(
    (g) =>
      g.mode === "validate" &&
      g.activeCandidateId === hypothesisId &&
      g.validationAttemptId === attemptId,
  );
}

function snapshot(h: Hypothesis) {
  return {
    status: h.status,
    validateAttemptCount: h.experiment.validateAttemptCount,
    policyRetryCount: h.experiment.policyRetryCount,
    hasActive: Boolean(h.experiment.activeValidationAttempt),
  };
}

function afterSnapshot(h: Hypothesis) {
  return {
    status: h.status,
    validateAttemptCount: h.experiment.validateAttemptCount,
    policyRetryCount: h.experiment.policyRetryCount,
    nextAction: h.experiment.nextAction,
  };
}
