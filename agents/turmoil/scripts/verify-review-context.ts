import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReviewContext } from "../src/memory/buildReviewContext.js";
import { HypothesisStore } from "../src/memory/hypothesisStore.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const hypotheses = new HypothesisStore(
  path.resolve(dirname, "../memory/sessions/turn-2"),
).list();
const context = buildReviewContext(hypotheses, 20000);

assert.match(context, /暂无/);
assert.match(context, /infra_failure/);
assert.match(context, /no_headroom/);
assert.match(context, /confounded/);
assert.match(context, /await_retry_review/);
assert.match(context, /等待 Retry Reviewer/);
assert.match(context, /logistics_capacity: attempts=5/);
assert.match(context, /h_20260716_567259/);
console.log("review context verification passed");
