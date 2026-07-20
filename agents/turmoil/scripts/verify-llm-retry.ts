import assert from "node:assert/strict";
import {
  createRetryFetch,
  isRetryableHttpStatus,
  llmRetryBudgetMs,
} from "../src/llm/retry.js";

assert.equal(isRetryableHttpStatus(200), false);
assert.equal(isRetryableHttpStatus(400), true);
assert.equal(isRetryableHttpStatus(401), false);
assert.equal(isRetryableHttpStatus(403), false);
assert.equal(isRetryableHttpStatus(429), true);
assert.equal(isRetryableHttpStatus(500), true);
assert.equal(isRetryableHttpStatus(503), true);

assert.equal(
  llmRetryBudgetMs({
    requestTimeoutMs: 120_000,
    maxRetries: 2,
    intervalSec: 10,
  }),
  3 * 120_000 + 2 * 10_000,
);

let calls = 0;
const flaky: typeof fetch = async () => {
  calls += 1;
  if (calls < 3) {
    return new Response(
      JSON.stringify({
        error: { message: "overloaded", type: "engine_overloaded_error" },
      }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const fetchRetry = createRetryFetch({
  maxRetries: 5,
  intervalSec: 0,
  requestTimeoutMs: 5_000,
  baseFetch: flaky,
});

const res = await fetchRetry("https://example.test/v1/chat/completions", {
  method: "POST",
  body: "{}",
});
assert.equal(res.status, 200);
assert.equal(calls, 3);

calls = 0;
const alwaysFail: typeof fetch = async () => {
  calls += 1;
  return new Response("nope", { status: 500 });
};
const fetchFail = createRetryFetch({
  maxRetries: 2,
  intervalSec: 0,
  requestTimeoutMs: 5_000,
  baseFetch: alwaysFail,
});
const failed = await fetchFail("https://example.test/v1/chat/completions");
assert.equal(failed.status, 500);
assert.equal(calls, 3); // 1 + 2 retries

// Per-attempt timeout should retry, not exit on first AbortError.
calls = 0;
const slowThenOk: typeof fetch = async (_input, init) => {
  calls += 1;
  if (calls < 3) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 200);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        reject(err);
      });
    });
    // Should not reach here — aborted by per-attempt timeout.
    return new Response("late", { status: 200 });
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const fetchTimeoutRetry = createRetryFetch({
  maxRetries: 5,
  intervalSec: 0,
  requestTimeoutMs: 50,
  baseFetch: slowThenOk,
});
const timed = await fetchTimeoutRetry("https://example.test/v1/chat/completions");
assert.equal(timed.status, 200);
assert.equal(calls, 3);

// External abort must not be retried.
calls = 0;
const external = new AbortController();
external.abort();
const fetchExternalAbort = createRetryFetch({
  maxRetries: 5,
  intervalSec: 0,
  requestTimeoutMs: 5_000,
  baseFetch: async () => {
    calls += 1;
    return new Response("ok", { status: 200 });
  },
});
await assert.rejects(
  () =>
    fetchExternalAbort("https://example.test/v1/chat/completions", {
      signal: external.signal,
    }),
  (err: unknown) => err instanceof Error && err.name === "AbortError",
);
assert.equal(calls, 0);

console.log("verify-llm-retry: ok");
