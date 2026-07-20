import type OpenAI from "openai";
import type { AppConfig } from "../config.js";
import type { AgentLogger } from "../log/AgentLogger.js";
import { streamChatText } from "../llm/timedChat.js";
import { estimateMessagesTokens, estimateTextTokens } from "../llm/tokens.js";

/**
 * Treat every message as immutable after appending it to the conversation.
 * Background compression snapshots copy the array shallowly and rely on stable
 * object references to detect stale prefixes; never mutate an existing message.
 */
export type ChatMessage = Record<string, unknown>;

const SUMMARY_PREFIX = "## 会话摘要（已压缩）";
const COMPRESS_SYSTEM =
  "你负责把 Turmoil Agent 的会话历史压缩成后续游玩步骤可用的事实清单。只写事实与机制错误，不写高分策略。用中文输出。";

/**
 * Rough token estimate when API usage is unavailable (tiktoken cl100k_base).
 */
export function estimateTokens(messages: ChatMessage[]): number {
  return estimateMessagesTokens(messages);
}

/**
 * Keep the last `keepTurns` complete decision rounds.
 * A turn = one assistant message + its following tool replies (or a final assistant).
 * Never splits a tool_call group: every kept tool has its parent assistant in the window.
 */
export function takeLastCompleteTurns(
  messages: ChatMessage[],
  keepTurns: number,
): ChatMessage[] {
  if (keepTurns <= 0 || messages.length === 0) {
    return [];
  }

  // Walk from end; collect indices of assistant messages that start a turn.
  const assistantIndices: number[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      assistantIndices.push(i);
      if (assistantIndices.length >= keepTurns) {
        break;
      }
    }
  }

  if (assistantIndices.length === 0) {
    return [];
  }

  const start = Math.min(...assistantIndices);
  return messages.slice(start);
}

function stripReasoning(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (!m || typeof m !== "object") {
      return m;
    }
    if (!("reasoning_content" in m)) {
      return m;
    }
    const { reasoning_content: _r, ...rest } = m;
    return rest;
  });
}

function findPinnedPrefix(messages: ChatMessage[]): {
  pinned: ChatMessage[];
  restStart: number;
} {
  const pinned: ChatMessage[] = [];
  let i = 0;
  if (messages[0]?.role === "system") {
    pinned.push(messages[0]);
    i = 1;
  }
  if (messages[i]?.role === "user") {
    pinned.push(messages[i]);
    i += 1;
  }
  return { pinned, restStart: i };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function summarizeWellsKnown(wells: unknown): string {
  if (!Array.isArray(wells)) return "[]";
  const rows = wells.slice(0, 24).map((w) => {
    if (!isRecord(w)) return null;
    const bits: string[] = [`id=${w.id}`];
    if (w.lifecycle != null) bits.push(`lifecycle=${w.lifecycle}`);
    if (w.hit != null) bits.push(`hit=${w.hit}`);
    if (w.hasOil != null) bits.push(`hasOil=${w.hasOil}`);
    if (w.depleted != null) bits.push(`depleted=${w.depleted}`);
    if (w.precise != null) bits.push(`precise=${w.precise}`);
    if (w.readyToExtend != null) bits.push(`readyToExtend=${w.readyToExtend}`);
    if (w.readyToDrill != null) bits.push(`readyToDrill=${w.readyToDrill}`);
    if (w.hintX != null) bits.push(`hintX=${w.hintX}`);
    if (w.probe != null) bits.push(`probe=${w.probe}`);
    if (Array.isArray(w.contactPoints) && w.contactPoints.length > 0) {
      bits.push(`contacts=${w.contactPoints.length}`);
    }
    if (typeof w.visibleCellsCount === "number") {
      bits.push(`visibleCells=${w.visibleCellsCount}`);
    }
    if (w.precise === true) {
      bits.push(`x=${w.x}`, `depth=${w.depth}`, `oil=${w.oil}`);
    }
    return `{${bits.join(",")}}`;
  });
  return `[${rows.filter(Boolean).join("; ")}]`;
}

/**
 * Read-only deterministic snapshot from the latest get_state payload.
 * Facts only — no high-score strategy injection.
 */
export function buildDeterministicPlayFacts(
  state: unknown,
  extraLines: string[] = [],
): string {
  if (!isRecord(state) || (!state.values && !state.screen)) {
    return ["## 程序事实快照", ...extraLines].filter(Boolean).join("\n");
  }
  const values = (state.values ?? {}) as Record<string, unknown>;
  const field = (values.field ?? {}) as Record<string, unknown>;
  const opsSignals = (values.opsSignals ?? null) as Record<string, unknown> | null;
  const screen = state.screen as { id?: string } | undefined;
  const summary = isRecord(field.explorationSummary) ? field.explorationSummary : null;
  const lines = [
    "## 程序事实快照（只读；不得改写）",
    `- screen: ${screen?.id ?? "?"}`,
    `- terminal: ${state.terminal === true}`,
    `- money: ${values.money ?? "?"}`,
    `- day: ${values.day ?? "?"}/${values.totalDays ?? "?"}`,
    `- wagonCount: ${values.wagonCount ?? "?"}`,
    `- ownedRigs: ${values.ownedRigs ?? "?"}`,
    `- opsSignals: ${opsSignals ? JSON.stringify(opsSignals) : "unknown"}`,
    `- wellsKnown: ${summarizeWellsKnown(field.wellsKnown)}`,
    summary
      ? `- explorationSummary: live=${summary.liveKnownWellCount ?? "?"} depleted=${summary.depletedKnownWellCount ?? "?"} hints=${summary.dowserHintCount ?? "?"} emptyDrills=${summary.recentEmptyDrillCount ?? "?"} remainingDays=${summary.remainingDays ?? "?"}`
      : "- explorationSummary: unknown",
    `- pipeCorridorsCount: ${Array.isArray(field.pipeCorridors) ? field.pipeCorridors.length : "?"}`,
    `- pipeEstimatesCount: ${Array.isArray(field.pipeEstimates) ? field.pipeEstimates.length : "?"}`,
    `- companies: ${JSON.stringify(field.companies ?? [])}`,
    `- pending: ${JSON.stringify(state.pending ?? [])}`,
    "- note: hit=historical connection; producingWellCount/hasOil/lifecycle=current supply; no strategy advice",
    ...extraLines,
  ];
  return lines.join("\n");
}

function latestGameState(messages: ChatMessage[]): Record<string, unknown> | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "tool" || typeof m.content !== "string") {
      continue;
    }
    try {
      const parsed = JSON.parse(m.content) as Record<string, unknown>;
      if (!parsed.values && !parsed.screen) continue;
      return parsed;
    } catch {
      // keep scanning
    }
  }
  return null;
}

function latestGetStateStub(messages: ChatMessage[]): string | null {
  const state = latestGameState(messages);
  if (!state) return null;
  return buildDeterministicPlayFacts(state, [
    "- source: deterministic stub (summarizer failed)",
  ]);
}

function collectToolErrorLessons(messages: ChatMessage[]): string[] {
  const lessons: string[] = [];
  const seen = new Set<string>();
  for (const m of messages) {
    if (m?.role !== "tool" || typeof m.content !== "string") continue;
    try {
      const parsed = JSON.parse(m.content) as Record<string, unknown>;
      if (!Array.isArray(parsed.results)) continue;
      for (const r of parsed.results) {
        if (!isRecord(r) || r.ok) continue;
        const op = typeof r.op === "string" ? r.op : "?";
        const error = typeof r.error === "string" ? r.error : "unknown";
        const detail = typeof r.detail === "string" ? r.detail : "";
        const key = `${op}|${error}|${detail}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lessons.push(
          `- toolError: op=${op} error=${error}${detail ? ` detail=${detail}` : ""}`,
        );
        if (lessons.length >= 20) return lessons;
      }
    } catch {
      // ignore
    }
  }
  return lessons;
}

const SUMMARY_REQUIREMENTS = [
  "只输出紧凑的 Markdown 清单（不要开场白）。须包含：",
  "- 目标 / 当前界面 / 是否终局",
  "- 资金、天数 day/totalDays、债务（若有）",
  "- wellsKnown 事实：id、lifecycle、hit、hasOil、depleted、readyToExtend、hintX/readyToDrill、contactPoints、precise 时坐标与 oil",
  "- explorationSummary 计数（若有）：live/depleted/hints/emptyDrills/remainingDays",
  "- pipeCorridors：tip、clearedCount、tipFogged、tipHasOil（若有）",
  "- 已执行动作与明确失败原因（含 buy_pipe 细分错误）；工具语法教训（如 assign_wagon_company 的 delta/count）",
  "- 设施：rigs、pipes、wagons、油价",
  "- pending",
  "- 下一步意图（1–2 条，仅意图不写高分策略套路）",
  "只写事实；禁止总结或注入高分策略；省略迷雾格子与大段原始 JSON。缺失指标写未知。",
  "用中文撰写清单。",
].join("\n");

function buildSegmentUserContent(
  historyForModel: ChatMessage[],
  segmentIndex: number,
  segmentCount: number,
  deterministicFacts?: string,
): string {
  return [
    segmentCount > 1
      ? `这是分段压缩的第 ${segmentIndex + 1}/${segmentCount} 段。只总结本段对话事实，不要假设其他段内容。`
      : "请将这段 Turmoil Agent 对话压缩为后续继续游玩用的事实清单。",
    SUMMARY_REQUIREMENTS,
    deterministicFacts
      ? `以下程序生成事实优先级最高，不得改写或推翻：\n${deterministicFacts}`
      : "",
    "",
    "对话（已去掉 reasoning）：",
    JSON.stringify(historyForModel),
  ]
    .filter(Boolean)
    .join("\n");
}

function buildMergeUserContent(
  partialSummaries: string[],
  deterministicFacts?: string,
): string {
  return [
    "请将以下多段阶段性摘要合并为一段后续游玩可用的事实清单。",
    SUMMARY_REQUIREMENTS,
    "后段事实覆盖前段冲突项；不要重复罗列相同事件。",
    deterministicFacts
      ? `以下程序生成事实优先级最高，不得改写或推翻：\n${deterministicFacts}`
      : "",
    "",
    ...partialSummaries.map(
      (body, i) => `### 段 ${i + 1}\n${body}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Group messages into assistant+tool turns (plus orphan non-assistant messages).
 * Exported for unit tests.
 */
export function groupCompressTurns(messages: ChatMessage[]): ChatMessage[][] {
  const turns: ChatMessage[][] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      const turn: ChatMessage[] = [m];
      i += 1;
      while (i < messages.length && messages[i]?.role === "tool") {
        turn.push(messages[i]!);
        i += 1;
      }
      turns.push(turn);
      continue;
    }
    turns.push([m]);
    i += 1;
  }
  return turns;
}

/** Soft-break priorities: earlier = better (paragraph → line → sentence → clause → space). */
const SOFT_BREAK_RULES: Array<{ re: RegExp; priority: number }> = [
  { re: /\n\n/g, priority: 0 },
  { re: /\n/g, priority: 1 },
  { re: /[。！？]/g, priority: 2 },
  { re: /[.!?](?:\s|$)/g, priority: 3 },
  { re: /[；;]/g, priority: 4 },
  { re: /[，,]/g, priority: 5 },
  { re: /\s/g, priority: 6 },
];

/**
 * Find a cut index near the token budget that lands on a soft boundary.
 * Looks back (~25% of target) and slightly ahead (~10%) for `\n` / `。` / `.` etc.
 * Falls back to the largest prefix that still fits the budget (never mid-surrogate).
 */
export function findSoftCutIndex(text: string, maxTokens: number): number {
  if (!text || maxTokens <= 0) return 0;
  if (estimateTextTokens(text) <= maxTokens) return text.length;

  // Binary search the largest prefix under budget.
  let lo = 1;
  let hi = text.length;
  let bestFit = 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) {
      bestFit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const lookBack = Math.max(32, Math.floor(bestFit * 0.25));
  const lookAhead = Math.min(text.length, bestFit + Math.max(32, Math.floor(bestFit * 0.1)));
  const windowStart = Math.max(1, bestFit - lookBack);
  const window = text.slice(windowStart, lookAhead);

  type Candidate = { absIndex: number; priority: number; dist: number };
  const candidates: Candidate[] = [];
  for (const { re, priority } of SOFT_BREAK_RULES) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(window)) !== null) {
      const abs = windowStart + match.index + match[0].length;
      if (abs < 1 || abs >= text.length) continue;
      // Allow tiny budget overshoot when the soft boundary is just ahead.
      if (estimateTextTokens(text.slice(0, abs)) > maxTokens * 1.08) continue;
      candidates.push({
        absIndex: abs,
        priority,
        dist: Math.abs(abs - bestFit),
      });
    }
  }

  if (candidates.length === 0) {
    return bestFit;
  }
  candidates.sort((a, b) => a.priority - b.priority || a.dist - b.dist);
  return candidates[0]!.absIndex;
}

/**
 * Split text into chunks under maxTokens using soft boundaries (not hard mid-word cuts).
 */
export function softSplitText(text: string, maxTokens: number): string[] {
  const budget = Math.max(64, Math.floor(maxTokens));
  if (!text) return [];
  if (estimateTextTokens(text) <= budget) return [text];

  const parts: string[] = [];
  let remaining = text;
  let guard = 0;
  while (estimateTextTokens(remaining) > budget) {
    guard += 1;
    if (guard > 200) {
      // Safety: force progress rather than loop forever on pathological input.
      const force = Math.max(1, Math.floor(remaining.length / 2));
      parts.push(remaining.slice(0, force));
      remaining = remaining.slice(force);
      continue;
    }
    const cut = findSoftCutIndex(remaining, budget);
    if (cut <= 0) {
      const force = Math.max(1, Math.floor(remaining.length / 2));
      parts.push(remaining.slice(0, force));
      remaining = remaining.slice(force);
      continue;
    }
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\s+/, "");
  }
  if (remaining.length > 0) {
    parts.push(remaining);
  }
  return parts;
}

/**
 * If a turn exceeds the budget (usually a huge tool JSON), soft-split its largest
 * string payload into multiple turn clones. Never drops content.
 */
export function expandOversizedTurn(
  turn: ChatMessage[],
  budget: number,
): ChatMessage[][] {
  const turnTokens = estimateTokens(turn);
  if (turnTokens <= budget) {
    return [turn];
  }

  let splitIdx = -1;
  let splitLen = 0;
  for (let i = 0; i < turn.length; i++) {
    const content = turn[i]?.content;
    if (typeof content !== "string") continue;
    if (content.length > splitLen) {
      splitLen = content.length;
      splitIdx = i;
    }
  }

  if (splitIdx < 0 || typeof turn[splitIdx]?.content !== "string") {
    const raw = JSON.stringify(turn);
    return softSplitText(raw, budget).map((chunk, i, arr) => [
      {
        role: "user",
        content: `[compress fragment ${i + 1}/${arr.length} of oversized turn]\n${chunk}`,
      },
    ]);
  }

  const overhead = Math.max(
    64,
    estimateTokens(turn.filter((_, i) => i !== splitIdx)),
  );
  const contentBudget = Math.max(256, budget - overhead);
  const parts = softSplitText(String(turn[splitIdx]!.content), contentBudget);
  return parts.map((part, i) =>
    turn.map((m, idx) => {
      if (idx !== splitIdx) return m;
      return {
        ...m,
        content:
          parts.length > 1 ? `[part ${i + 1}/${parts.length}]\n${part}` : part,
      };
    }),
  );
}

/**
 * Pack turns into segments under an estimated token budget.
 * Prefers assistant/tool turn boundaries; oversized payloads are soft-split on
 * `\n` / sentence punctuation with look-ahead — never a silent hard truncate.
 */
export function splitMessagesIntoSegments(
  messages: ChatMessage[],
  maxSegmentTokens: number,
): ChatMessage[][] {
  const budget = Math.max(1_000, Math.floor(maxSegmentTokens));
  const turns = groupCompressTurns(messages);
  const segments: ChatMessage[][] = [];
  let current: ChatMessage[] = [];
  let currentTokens = 0;

  const flush = () => {
    if (current.length === 0) return;
    segments.push(current);
    current = [];
    currentTokens = 0;
  };

  for (const turn of turns) {
    const pieces = expandOversizedTurn(turn, budget);
    for (const piece of pieces) {
      const pieceTokens = Math.max(1, estimateTokens(piece));
      // Prefer cutting before the next turn/piece rather than overflowing mid-turn.
      if (current.length > 0 && currentTokens + pieceTokens > budget) {
        flush();
      }
      current.push(...piece);
      currentTokens += pieceTokens;
      if (currentTokens >= budget) {
        flush();
      }
    }
  }
  flush();
  return segments.length > 0 ? segments : [messages];
}

async function summarizeViaStream(opts: {
  client: OpenAI;
  model: string;
  userContent: string;
  signal?: AbortSignal;
}): Promise<{ text: string; ms: number; firstTokenMs: number | null }> {
  const result = await streamChatText({
    client: opts.client,
    model: opts.model,
    messages: [
      { role: "system", content: COMPRESS_SYSTEM },
      { role: "user", content: opts.userContent },
    ],
    signal: opts.signal,
  });
  if (!result.text) {
    throw new Error("empty_summary");
  }
  return result;
}

export async function compressMessages(opts: {
  client: OpenAI;
  cfg: AppConfig;
  messages: ChatMessage[];
  log: AgentLogger;
  step: number;
  deterministicFacts?: string;
  signal?: AbortSignal;
}): Promise<ChatMessage[]> {
  const { client, cfg, messages, log, step, deterministicFacts, signal } = opts;
  const beforeCount = messages.length;
  const beforeEstimate = estimateTokens(messages);

  const { pinned, restStart } = findPinnedPrefix(messages);
  if (pinned.length === 0) {
    log.warn("context_compress_skip", { step, reason: "no_pinned_prefix" });
    return messages;
  }

  const keepTurns = Math.max(1, cfg.agentCompressKeepTurns);
  const rest = messages.slice(restStart);
  const recent = takeLastCompleteTurns(rest, keepTurns);

  // Messages between pinned and recent (may include prior summary).
  let recentStartInRest = rest.length - recent.length;
  if (recentStartInRest < 0) {
    recentStartInRest = 0;
  }
  const toSummarize = rest.slice(0, recentStartInRest);

  if (toSummarize.length === 0) {
    log.info("context_compress_skip", {
      step,
      reason: "nothing_to_summarize",
      beforeCount,
      keepTurns,
    });
    return messages;
  }

  if (cfg.agentCompressDump) {
    log.writeText(
      `step-${String(step).padStart(2, "0")}-precompress-messages.json`,
      JSON.stringify(messages, null, 2),
    );
  }

  const historyForModel = stripReasoning([...pinned, ...toSummarize]);
  // Do not re-send the large system/user pin inside every segment body —
  // pinned context is already implied; summarize only the middle history.
  const middleHistory = stripReasoning(toSummarize);
  const latestState = latestGameState(messages);
  const toolLessons = collectToolErrorLessons(messages);
  const autoFacts = buildDeterministicPlayFacts(latestState, [
    ...toolLessons,
    ...(deterministicFacts ? [deterministicFacts] : []),
  ]);

  const segmentBudget = Math.max(1_000, cfg.agentCompressSegmentTokens);
  const segments = splitMessagesIntoSegments(middleHistory, segmentBudget);
  // Tiny middle: fall back to including pinned strip for single-shot quality.
  const effectiveSegments =
    segments.length === 1 && estimateTokens(middleHistory) < segmentBudget * 0.35
      ? [historyForModel]
      : segments;

  let summaryBody: string;
  let summarySource: "llm" | "stub" = "llm";
  let segmentMs: number[] = [];
  let firstTokenMsList: Array<number | null> = [];

  try {
    const partials: string[] = [];
    for (let i = 0; i < effectiveSegments.length; i++) {
      const segment = effectiveSegments[i]!;
      const streamed = await summarizeViaStream({
        client,
        model: cfg.openaiModel,
        userContent: buildSegmentUserContent(
          segment,
          i,
          effectiveSegments.length,
          autoFacts,
        ),
        signal,
      });
      partials.push(streamed.text);
      segmentMs.push(streamed.ms);
      firstTokenMsList.push(streamed.firstTokenMs);
      log.info("context_compress_segment", {
        step,
        segmentIndex: i,
        segmentCount: effectiveSegments.length,
        segmentMessages: segment.length,
        segmentEstimate: estimateTokens(segment),
        ms: streamed.ms,
        firstTokenMs: streamed.firstTokenMs,
        summaryChars: streamed.text.length,
      });
    }

    if (partials.length === 1) {
      summaryBody = partials[0]!;
    } else {
      const merged = await summarizeViaStream({
        client,
        model: cfg.openaiModel,
        userContent: buildMergeUserContent(partials, autoFacts),
        signal,
      });
      summaryBody = merged.text;
      segmentMs.push(merged.ms);
      firstTokenMsList.push(merged.firstTokenMs);
      log.info("context_compress_merge", {
        step,
        segmentCount: partials.length,
        ms: merged.ms,
        firstTokenMs: merged.firstTokenMs,
        summaryChars: merged.text.length,
      });
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    summarySource = "stub";
    const stub = latestGetStateStub(messages);
    summaryBody =
      stub ??
      `- 摘要失败：${err instanceof Error ? err.message : String(err)}\n- 仅根据最近若干轮继续`;
    log.warn("context_compress_fallback", {
      step,
      error: err instanceof Error ? err.message : String(err),
      segmentCount: effectiveSegments.length,
    });
  }

  // Always pin the deterministic snapshot above the LLM summary.
  summaryBody = `${autoFacts}\n\n${summaryBody}`;

  const summaryMessage: ChatMessage = {
    role: "user",
    content: `${SUMMARY_PREFIX}\n\n${summaryBody}`,
  };

  const rebuilt = [...pinned, summaryMessage, ...recent];

  log.writeText(`step-${String(step).padStart(2, "0")}-compress.md`, summaryBody);
  log.info("context_compress", {
    step,
    beforeCount,
    afterCount: rebuilt.length,
    summarizedCount: toSummarize.length,
    recentCount: recent.length,
    beforeEstimate,
    afterEstimate: estimateTokens(rebuilt),
    summaryChars: summaryBody.length,
    summarySource,
    mode: "stream_segmented",
    segmentCount: effectiveSegments.length,
    segmentBudget,
    segmentMs,
    firstTokenMsList,
    totalCompressMs: segmentMs.reduce((a, b) => a + b, 0),
  });

  return rebuilt;
}

/**
 * Emergency local compaction used when a background LLM summary has not
 * finished by the hard token limit. It keeps deterministic state, prior
 * summaries, and recent complete turns without making another LLM request.
 */
export function compressMessagesDeterministic(opts: {
  cfg: AppConfig;
  messages: ChatMessage[];
  log: AgentLogger;
  step: number;
  deterministicFacts?: string;
  reason: string;
}): ChatMessage[] {
  const { cfg, messages, log, step, deterministicFacts, reason } = opts;
  const beforeCount = messages.length;
  const beforeEstimate = estimateTokens(messages);
  const { pinned, restStart } = findPinnedPrefix(messages);
  if (pinned.length === 0) {
    log.warn("context_compress_skip", {
      step,
      reason: "deterministic_no_pinned_prefix",
    });
    return messages;
  }

  const rest = messages.slice(restStart);
  const recent = takeLastCompleteTurns(
    rest,
    Math.max(1, cfg.agentCompressKeepTurns),
  );
  const recentStartInRest = Math.max(0, rest.length - recent.length);
  const toSummarize = rest.slice(0, recentStartInRest);
  if (toSummarize.length === 0) {
    log.info("context_compress_skip", {
      step,
      reason: "deterministic_nothing_to_summarize",
      beforeCount,
    });
    return messages;
  }

  const latestState = latestGameState(messages);
  const autoFacts = buildDeterministicPlayFacts(latestState, [
    ...collectToolErrorLessons(messages),
    ...(deterministicFacts ? [deterministicFacts] : []),
  ]);
  const priorSummary = [...toSummarize]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith(SUMMARY_PREFIX),
    );
  const retainedSummary =
    priorSummary && typeof priorSummary.content === "string"
      ? `\n\n## 上一次压缩摘要\n${priorSummary.content.slice(0, 6_000)}`
      : "";
  const summaryBody = [
    autoFacts,
    retainedSummary,
    `\n- 本次使用确定性紧急压缩：${reason}`,
    "- 未完成的旧对话细节不得臆测；根据以上事实和保留的最近回合继续。",
  ].join("\n");
  const rebuilt: ChatMessage[] = [
    ...pinned,
    {
      role: "user",
      content: `${SUMMARY_PREFIX}\n\n${summaryBody}`,
    },
    ...recent,
  ];

  log.writeText(`step-${String(step).padStart(2, "0")}-compress.md`, summaryBody);
  log.warn("context_compress_deterministic", {
    step,
    reason,
    beforeCount,
    afterCount: rebuilt.length,
    summarizedCount: toSummarize.length,
    recentCount: recent.length,
    beforeEstimate,
    afterEstimate: estimateTokens(rebuilt),
  });
  return rebuilt;
}

export function shouldCompressContext(
  lastPromptTokens: number,
  messages: ChatMessage[],
  triggerTokens: number,
): boolean {
  if (triggerTokens <= 0) {
    return false;
  }
  // Use BOTH last measured prompt tokens and a fresh estimate.
  // Late-game turns often sit just under the trigger on lastPromptTokens while
  // the next tool reply already pushes estimate well over — that used to skip
  // compress and then time out on a 50k+ DeepSeek call.
  if (lastPromptTokens >= triggerTokens) {
    return true;
  }
  return estimateTokens(messages) >= triggerTokens;
}
