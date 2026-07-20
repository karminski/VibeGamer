import fs from "node:fs";
import path from "node:path";
import { GameLog } from "../src/memory/gameLog.js";
import {
  HypothesisStore,
  type Hypothesis,
} from "../src/memory/hypothesisStore.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const sessionArg = args.find((arg) => !arg.startsWith("--")) ?? "turn-2";
const sessionDir = path.resolve("memory/sessions", sessionArg);
const store = new HypothesisStore(sessionDir);
const gameLog = new GameLog(sessionDir);
const games = gameLog.readGames();
const gameIndexById = new Map(
  games.map((game) => [game.gameId, game.gameIndex] as const),
);

const hypotheses = store.list().map((hypothesis) =>
  backfillLifecycle(hypothesis, games, gameIndexById),
);

const report = hypotheses.map((hypothesis) => ({
  id: hypothesis.id,
  topicKey: hypothesis.topicKey,
  status: hypothesis.status,
  bornAtGameIndex: hypothesis.bornAtGameIndex,
  gameCount: hypothesis.gameCount,
  lastGameIndex: hypothesis.lastGameIndex,
  outcomeClass: hypothesis.experiment.outcomeClass,
  nextAction: hypothesis.experiment.nextAction,
  policyRetryCount: hypothesis.experiment.policyRetryCount,
  infraRetryCount: hypothesis.experiment.infraRetryCount,
  crossSeedAttemptCount: hypothesis.experiment.crossSeedAttemptCount,
  validateAttemptCount: hypothesis.experiment.validateAttemptCount,
  maxValidateAttempts: hypothesis.experiment.maxValidateAttempts,
  seed: hypothesis.validation.seed,
  seedReconstructed:
    hypothesis.experiment.evidence.seedReconstructed ?? false,
  primaryDelta: hypothesis.validationSpec
    ? hypothesis.experiment.evidence.deltas?.[
        hypothesis.validationSpec.primaryMetric.name
      ]
    : null,
}));

if (apply) {
  store.save({ version: 4, hypotheses });
  // Persist inferred gameIndex onto historical games.jsonl rows.
  if (games.length > 0) {
    fs.writeFileSync(
      gameLog.gamesPath,
      games.map((game) => JSON.stringify(game)).join("\n") + "\n",
      "utf8",
    );
  }
}
console.log(
  JSON.stringify(
    {
      session: sessionArg,
      mode: apply ? "apply" : "dry-run",
      sessionGames: games.length,
      report,
    },
    null,
    2,
  ),
);

function backfillLifecycle(
  hypothesis: Hypothesis,
  allGames: ReturnType<GameLog["readGames"]>,
  indexById: Map<string, number>,
): Hypothesis {
  const bornFromSource = indexById.get(hypothesis.sourceGameId) ?? 0;
  const bornAtGameIndex =
    hypothesis.bornAtGameIndex > 0
      ? hypothesis.bornAtGameIndex
      : bornFromSource;
  const touched = allGames.filter(
    (game) =>
      game.gameId === hypothesis.sourceGameId ||
      game.activeCandidateId === hypothesis.id,
  );
  const indices = touched.map((game) => game.gameIndex);
  const gameCount =
    hypothesis.gameCount > 0
      ? Math.max(hypothesis.gameCount, indices.length || (bornAtGameIndex > 0 ? 1 : 0))
      : indices.length || (bornAtGameIndex > 0 ? 1 : 0);
  const lastGameIndex =
    indices.length > 0
      ? Math.max(...indices)
      : hypothesis.lastGameIndex > 0
        ? hypothesis.lastGameIndex
        : bornAtGameIndex;
  const validateGames = allGames.filter(
    (game) =>
      game.activeCandidateId === hypothesis.id && game.mode === "validate",
  ).length;
  const maxValidateAttempts = hypothesis.experiment.maxValidateAttempts ?? 2;
  const validateAttemptCount = Math.max(
    hypothesis.experiment.validateAttemptCount ?? 0,
    Math.min(validateGames, maxValidateAttempts),
  );
  // If already at/over lifetime cap and still waiting to retry/revise-validate,
  // archive so resume does not schedule another same-seed validate.
  let nextAction = hypothesis.experiment.nextAction;
  if (
    validateAttemptCount >= maxValidateAttempts &&
    ["retry_same", "await_retry_review", "revise"].includes(nextAction) &&
    hypothesis.status !== "validated" &&
    hypothesis.status !== "provisionally_validated"
  ) {
    nextAction = "archive";
  }
  return {
    ...hypothesis,
    bornAtGameIndex,
    gameCount,
    lastGameIndex,
    experiment: {
      ...hypothesis.experiment,
      validateAttemptCount,
      maxValidateAttempts,
      nextAction,
    },
  };
}
