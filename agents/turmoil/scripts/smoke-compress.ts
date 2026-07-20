import {
  estimateTokens,
  findSoftCutIndex,
  shouldCompressContext,
  softSplitText,
  splitMessagesIntoSegments,
  takeLastCompleteTurns,
} from "../src/agent/contextCompress.js";

const msgs = [
  { role: "system", content: "s" },
  { role: "user", content: "goal" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "a1", type: "function", function: { name: "get_state", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: "a1", content: '{"v":1}' },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "a2", type: "function", function: { name: "submit_actions", arguments: "{}" } },
    ],
  },
  { role: "tool", tool_call_id: "a2", content: '{"ok":true}' },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "a3", type: "function", function: { name: "get_state", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: "a3", content: '{"v":3}' },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "a4", type: "function", function: { name: "get_state", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: "a4", content: '{"v":4}' },
];

const rest = msgs.slice(2);
const kept = takeLastCompleteTurns(rest, 2);
console.log(
  "kept roles",
  kept.map((m) => m.role + (m.tool_call_id ? ":" + m.tool_call_id : "")),
);
if (kept.length !== 4) {
  console.error("FAIL expected 4 messages, got", kept.length);
  process.exit(1);
}
if (kept[0].role !== "assistant" || kept[1].tool_call_id !== "a3") {
  console.error("FAIL expected last 2 turns starting at a3");
  process.exit(1);
}
if (!shouldCompressContext(0, msgs, 1)) {
  console.error("FAIL estimate trigger");
  process.exit(1);
}
if (shouldCompressContext(100, msgs, 64000)) {
  console.error("FAIL should not compress at 100 when estimate is tiny");
  process.exit(1);
}
if (!shouldCompressContext(64000, msgs, 64000)) {
  console.error("FAIL should compress at measured threshold");
  process.exit(1);
}
// Estimate-over-trigger should compress even when lastPromptTokens is below trigger.
const fatMsgs = [
  ...msgs,
  {
    role: "tool",
    tool_call_id: "a4",
    content: "x".repeat(8_000),
  },
];
if (!shouldCompressContext(100, fatMsgs, 1000)) {
  console.error("FAIL should compress when estimate exceeds trigger");
  process.exit(1);
}

const segSource = [
  { role: "assistant", content: "a1", tool_calls: [{ id: "1" }] },
  { role: "tool", tool_call_id: "1", content: "t1-".repeat(400) },
  { role: "assistant", content: "a2", tool_calls: [{ id: "2" }] },
  { role: "tool", tool_call_id: "2", content: "t2-".repeat(400) },
  { role: "assistant", content: "a3", tool_calls: [{ id: "3" }] },
  { role: "tool", tool_call_id: "3", content: "t3-".repeat(400) },
];
const segs = splitMessagesIntoSegments(segSource, 200);
if (segs.length < 2) {
  console.error("FAIL expected multiple compress segments, got", segs.length);
  process.exit(1);
}
for (const seg of segs) {
  if (seg[0]?.role !== "assistant") {
    console.error("FAIL segment should start on assistant turn");
    process.exit(1);
  }
}

// Soft boundary: cut near newline / sentence end, not mid-token chaos.
const softText =
  "第一段完整句子。\n\n第二段也完整。\n第三行继续说明。" + "填充内容".repeat(80);
const cut = findSoftCutIndex(softText, 40);
const left = softText.slice(0, cut);
if (!/[。\n]\s*$/.test(left) && !left.endsWith("。") && !left.endsWith("\n")) {
  // Allow whitespace soft-break as fallback, but prefer punctuation/newline.
  if (!/\s$/.test(left)) {
    console.error("FAIL soft cut should land on boundary, cut=", cut, JSON.stringify(left.slice(-20)));
    process.exit(1);
  }
}
const softParts = softSplitText(softText, 40);
const rejoined = softParts.join("").replace(/\s+/g, "");
const originalCompact = softText.replace(/\s+/g, "");
if (rejoined !== originalCompact) {
  console.error("FAIL softSplitText must preserve content");
  process.exit(1);
}

// Oversized tool payload: still keep all content across parts.
const huge = {
  role: "tool" as const,
  tool_call_id: "x",
  content: Array.from({ length: 40 }, (_, i) => `行${i}：状态更新完毕。`).join("\n"),
};
const hugeSegs = splitMessagesIntoSegments(
  [
    { role: "assistant", content: "observe", tool_calls: [{ id: "x" }] },
    huge,
  ],
  80,
);
const hugeText = hugeSegs
  .flat()
  .map((m) => (typeof m.content === "string" ? m.content.replace(/^\[part \d+\/\d+\]\n/, "") : ""))
  .join("");
if (!hugeText.includes("行0：") || !hugeText.includes("行39：")) {
  console.error("FAIL oversized turn soft-split dropped content");
  process.exit(1);
}

console.log("estimate", estimateTokens(msgs));
console.log("segments", segs.length, segs.map((s) => s.length));
console.log("softParts", softParts.length, "hugeSegs", hugeSegs.length);
console.log("OK");
