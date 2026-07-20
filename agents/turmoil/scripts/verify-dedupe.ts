import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claimSimilarity, findDuplicate } from "../src/memory/dedupe.js";
import { HypothesisStore } from "../src/memory/hypothesisStore.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const hypotheses = new HypothesisStore(
  path.resolve(dirname, "../memory/sessions/turn-2"),
).list();
assert.equal(
  new Set(hypotheses.map((hypothesis) => hypothesis.topicKey)).size,
  1,
);

const candidate = hypotheses.at(-1);
assert(candidate);
const duplicate = findDuplicate(
  candidate.claim,
  candidate.topicKey,
  hypotheses,
  candidate.id,
  0.45,
);
assert(duplicate, "expected repeated logistics hypothesis");
assert(duplicate.similarity >= 0.45);
assert(
  claimSimilarity("产量上升后立即补充马车避免溢出", "产量提升后立即增加马车避免溢出") >
    0.5,
);
console.log("dedupe verification passed");
