import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HypothesisStore } from "../src/memory/hypothesisStore.js";
import { buildResearchAgenda } from "../src/memory/researchAgenda.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const turn2 = path.resolve(dirname, "../memory/sessions/turn-2");
const hypotheses = new HypothesisStore(turn2).list();
const byId = (id: string) => {
  const found = hypotheses.find((hypothesis) => hypothesis.id === id);
  assert(found, `missing ${id}`);
  return found;
};

assert.equal(byId("h_20260716_250144").experiment.outcomeClass, "infra_failure");
assert.equal(byId("h_20260716_689961").experiment.outcomeClass, "infra_failure");
assert.equal(byId("h_20260716_192272").experiment.outcomeClass, "no_headroom");
assert.equal(byId("h_20260716_744821").experiment.outcomeClass, "no_headroom");
assert.equal(byId("h_20260716_567259").experiment.outcomeClass, "confounded");
assert.equal(
  byId("h_20260716_567259").experiment.nextAction,
  "await_retry_review",
);
assert(
  (byId("h_20260716_567259").experiment.evidence.deltas?.spillageFine ?? 0) <
    -5000,
);
assert.equal(byId("h_20260716_250144").validation.seed, "0866101210");
assert.equal(byId("h_20260716_250144").experiment.evidence.seedReconstructed, true);
const agenda = buildResearchAgenda(hypotheses);
assert.equal(agenda.nextRetry, null);
assert.equal(
  agenda.retryReviewCandidates.some((h) => h.id === "h_20260716_567259"),
  true,
);
assert.equal(
  agenda.topics.find((topic) => topic.topicKey === "logistics_capacity")
    ?.coolingDown,
  true,
);
console.log("ledger verification passed");
