import assert from "node:assert/strict";
import type OpenAI from "openai";
import type { AppConfig } from "../src/config.js";
import type { AgentLogger } from "../src/log/AgentLogger.js";
import { streamChatText } from "../src/llm/timedChat.js";
import {
  mergeCompressedSnapshot,
  shouldStartBackgroundCompression,
  updateTurnGrowthEwma,
} from "../src/agent/backgroundCompress.js";
import {
  compressMessagesDeterministic,
  type ChatMessage,
} from "../src/agent/contextCompress.js";

const a: ChatMessage = { role: "system", content: "system" };
const b: ChatMessage = { role: "user", content: "goal" };
const c: ChatMessage = { role: "assistant", content: null, tool_calls: [] };
const d: ChatMessage = { role: "tool", content: "old", tool_call_id: "old" };
const appended: ChatMessage = { role: "assistant", content: "new turn" };
const snapshot = { generation: 3, messages: [a, b, c, d] };
const compacted = [a, b, { role: "user", content: "summary" }];

assert.deepEqual(
  mergeCompressedSnapshot({
    current: [...snapshot.messages, appended],
    snapshot,
    compacted,
    generation: 3,
  }),
  [...compacted, appended],
);
assert.equal(
  mergeCompressedSnapshot({
    current: [a, b, { ...c }, d, appended],
    snapshot,
    compacted,
    generation: 3,
  }),
  null,
);
assert.equal(
  mergeCompressedSnapshot({
    current: [...snapshot.messages, appended],
    snapshot,
    compacted,
    generation: 4,
  }),
  null,
);

assert.equal(
  shouldStartBackgroundCompression({
    currentTokens: 30_000,
    triggerTokens: 48_000,
    averageTurnGrowth: 10_000,
    lookaheadTurns: 2,
    softRatio: 0.72,
  }),
  true,
);
assert.equal(
  shouldStartBackgroundCompression({
    currentTokens: 20_000,
    triggerTokens: 48_000,
    averageTurnGrowth: 1_000,
    lookaheadTurns: 2,
    softRatio: 0.72,
  }),
  false,
);
assert.equal(updateTurnGrowthEwma(1_000, 3_000, 0.5), 2_000);

const deterministicMessages: ChatMessage[] = [
  a,
  b,
  { role: "assistant", content: "old decision" },
  {
    role: "tool",
    tool_call_id: "state-old",
    content: JSON.stringify({
      screen: { id: "OilField" },
      values: { money: 900, day: 20, totalDays: 100, field: {} },
      pending: [],
    }),
  },
  { role: "assistant", content: "recent decision" },
  {
    role: "tool",
    tool_call_id: "state-recent",
    content: JSON.stringify({
      screen: { id: "OilField" },
      values: { money: 1200, day: 22, totalDays: 100, field: {} },
      pending: [],
    }),
  },
];
const log = {
  info: () => undefined,
  warn: () => undefined,
  writeText: () => undefined,
} as unknown as AgentLogger;
const deterministic = compressMessagesDeterministic({
  cfg: { agentCompressKeepTurns: 1 } as AppConfig,
  messages: deterministicMessages,
  log,
  step: 9,
  reason: "verification",
});
assert.equal(deterministic.length, 5);
assert.match(String(deterministic[2]?.content), /money: 1200/);
assert.equal(deterministic[3], deterministicMessages[4]);
assert.equal(deterministic[4], deterministicMessages[5]);

const sdkStreamController = new AbortController();
let sdkStreamAborted = false;
sdkStreamController.signal.addEventListener(
  "abort",
  () => {
    sdkStreamAborted = true;
  },
  { once: true },
);
const blockingStream = {
  controller: sdkStreamController,
  async *[Symbol.asyncIterator]() {
    if (sdkStreamController.signal.aborted) {
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      throw error;
    }
    await new Promise<void>((_resolve, reject) => {
      sdkStreamController.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("The operation was aborted.");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  },
};
const fakeClient = {
  chat: {
    completions: {
      create: async () => blockingStream,
    },
  },
} as unknown as OpenAI;
const externalController = new AbortController();
const streaming = streamChatText({
  client: fakeClient,
  model: "verification",
  messages: [{ role: "user", content: "wait" }],
  signal: externalController.signal,
});
externalController.abort();
await assert.rejects(streaming, /aborted/i);
assert.equal(sdkStreamAborted, true);

console.log("background compression verification passed");
