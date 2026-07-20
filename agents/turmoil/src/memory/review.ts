import type OpenAI from "openai";
import type { AppConfig } from "../config.js";
import {
  isSupportedValidationSpec,
  type Hypothesis,
  type HypothesisStore,
  type ValidationSpec,
} from "./hypothesisStore.js";
import { ensureChineseText } from "./zh.js";
import { buildReviewContext } from "./buildReviewContext.js";
import type { TopicKey } from "./hypothesisStore.js";
import type { Tip, TipPhase, TipStore, TrajectoryImpact } from "./tipStore.js";
import type { TerminalEconomicReport } from "../validation/tips/economicAnalyzers.js";

export const MAX_REVIEW_CANDIDATES = 3;

export interface ReviewInput {
  client: OpenAI;
  cfg: AppConfig;
  store: HypothesisStore;
  gameId: string;
  /** 1-based session game index of the explore that produced this review. */
  gameIndex: number;
  seed: string;
  profit: number;
  finalText: string;
  excerptState: unknown;
  reviewTerrain: unknown;
  tipStore?: TipStore;
  tipEconomicReport?: TerminalEconomicReport;
  rewriteHint?: string;
  /** Cap candidates persisted from this call (default 3; use 1 for per-item rewrite). */
  maxCandidates?: number;
}

export interface ReviewCandidateDraft {
  action: "propose" | "revise";
  targetHypothesisId?: string;
  topicKey: TopicKey;
  claim: string;
  constraints: string;
  rationale: string;
  lessons?: string[];
  validationSpec?: ValidationSpec;
}

export interface ReviewItemResult {
  kind: "proposed" | "revised" | "backlog" | "rejected";
  hypothesis?: Hypothesis;
  draft?: ReviewCandidateDraft;
  rejectReason?: string;
  batchRank: number;
}

export interface ReviewResult {
  kind: "none" | "partial" | "batch";
  items: ReviewItemResult[];
  raw: string;
  tips: Tip[];
  /** Convenience: first successfully persisted hypothesis (legacy callers). */
  hypothesis?: Hypothesis;
}

const REVIEW_SYSTEM = `你是 Turmoil（石油钻探经营）的策略复盘员。在一局结束后，提出 0~3 条可迁移到其他随机种子的假设，按预期信息增益从高到低排序，用于提升未来收益。

规则：
- 只输出严格 JSON，不要 markdown 代码块。
- Schema：
  {"candidates":[{"action":"propose"|"revise","targetHypothesisId":"仅 revise","topicKey":"...","claim":"...","constraints":"...","rationale":"...","lessons":["..."],"validationSpec":{...}|null}],"tips":[{"reviewAction":"propose|revise|merge|split","targetTipId":"revise/merge/split 必填","mergeTipIds":["merge 时被覆盖的 IDs"],"reason":"非 propose 必填的结构化原因","decisionKey":"稳定的决策槽英文键","title":"中文短标题","tip":"中文技巧","trigger":"中文触发条件","action":"可执行动作","controlAction":"对照动作","expectedEffect":"预期经济效果","phase":"opening|exploration|production|selling|any","conditions":["适用条件"],"excludes":["排除条件"],"primaryMetric":{"name":"指标","direction":"increase|decrease"},"guardrails":[{"name":"profit","maxRegressionRatio":0.1}],"resources":["cash"],"actions":["buy_silo"],"metrics":["profit"],"trajectoryImpact":"local|global","estimatedRiskRatio":0.02}]}
- candidates 长度 0~3；没有扎实新内容时输出空数组。禁止为凑满 3 条而写弱假设或重复 claim。
- tips 长度 0~3。Tip 是小型、上下文明确、可在一次决策窗口验证的技巧；大范围整局政策仍写 hypothesis。没有确定性经济分析支撑时不要提出。
- 【强制中文】claim、constraints、rationale 三个字段必须全部使用中文撰写，禁止英文句子。
- topicKey 取 logistics_capacity、pricing_timing、exploration_coverage、investment_gate、cashflow_safety、pipe_efficiency、other。
- 当前可自动验证两类：
  1. logistics_capacity：{"category":"logistics_capacity","triggers":["capacity_increased","spill_risk"],"complianceChecks":["logistics_response"],"primaryMetric":{"name":"spillageFine","direction":"decrease"},"guardrail":{"name":"profit","maxRegressionRatio":0.1}}
  2. pricing_timing：{"category":"pricing_timing","triggers":["price_spread"],"complianceChecks":["assign_higher_price"],"minPriceSpread":0.2,"primaryMetric":{"name":"income","direction":"increase"},"guardrail":{"name":"profit","maxRegressionRatio":0.1}}
- 其他 topic 可以 propose/revise，但 validationSpec 必须为 null，它们会进入 backlog，不能伪装成物流策略。
- 同 seed 重试与跨 seed 确认由独立 Retry Reviewer / 框架调度，不要输出 retry。
- 必须先阅读实验记忆账本：优先 revise 已有相似假设或切换研究 topic；同 topic 冷却时必须切换方向或不要再提案该 topic。
- 同批内 claim 不得高度相似；尽量覆盖不同改进方向。
- claim 只能是一条可执行的通用策略（勘探、现金流、卖油、升级时机、开局节奏等）。
- 禁止地图背板：种子专属坐标、把井序号当固定地图事实、「在 seed X 上先做 Y」、只对单图有效的钻探路径。
- 允许行为/数字经验：与地图无关的可迁移启发式可以写进 claim——例如「开局优先买 2 辆马车」「先放 2 个 dowser 再钻」「产油后马车数至少覆盖当前产量」。具体数字只要不绑定坐标/种子即可。
- 终局地形只用于诊断本局：beforeRevealExact=true 时，exploredBeforeReveal 才是玩家在自动揭雾前掌握的区域；false 时该范围不可用于判断玩家当时是否看见目标。allRevealed/features 是终局真值，destroyed_rock 表示本局曾炸毁的岩石。可据此判断漏探油田、见到边缘后未继续、空钻方向和岩石绕行；禁止把其中坐标、井序号或形状写入 claim/constraints/rationale。
- 优先修订或对比已有已验证假设，避免重复。`;

export async function runReview(input: ReviewInput): Promise<ReviewResult> {
  const maxCandidates = Math.max(
    1,
    Math.min(MAX_REVIEW_CANDIDATES, input.maxCandidates ?? MAX_REVIEW_CANDIDATES),
  );
  const ledgerContext = buildReviewContext(
    input.store.list(),
    Math.max(4000, input.cfg.agentHypothesisBudgetChars),
    input.tipStore?.list() ?? [],
    input.tipStore?.audit.read() ?? [],
  );

  // Keep review input bounded — large terrain dumps dominate latency more than value.
  const excerptJson = safeExcerptJson(input.excerptState, 4000);
  const reviewTerrainJson = safeReviewTerrainJson(input.reviewTerrain, 8000);
  const finalText = input.finalText.slice(0, 1500);
  const user = [
    `对局 id：${input.gameId}`,
    `种子：${input.seed}`,
    `利润：${input.profit}`,
    `本批最多候选数：${maxCandidates}`,
    ``,
    ledgerContext,
    ``,
    `玩家终局摘要：`,
    finalText,
    ``,
    `结算/终局状态（JSON，已截断）：`,
    excerptJson,
    ``,
    `终局地形复盘（压缩 JSON；仅用于本局归因，禁止记忆坐标）：`,
    reviewTerrainJson,
    ``,
    `确定性 Tip 经济分析（代码计算；LLM 只能解释混杂和提出 scope，不得改写数值）：`,
    input.tipEconomicReport
      ? JSON.stringify(input.tipEconomicReport).slice(0, 8000)
      : "（不可用）",
    input.rewriteHint ? `\n需要重写：${input.rewriteHint}` : "",
  ].join("\n");

  const systemChars = REVIEW_SYSTEM.length;
  const userChars = user.length;
  console.log(
    `[${new Date().toISOString()}] INFO review_prompt_size ${JSON.stringify({
      gameId: input.gameId,
      systemChars,
      userChars,
      totalChars: systemChars + userChars,
      ledgerChars: ledgerContext.length,
      excerptChars: excerptJson.length,
      terrainChars: reviewTerrainJson.length,
      finalTextChars: finalText.length,
      timeoutMs: input.cfg.llmRequestTimeoutMs,
    })}`,
  );

  const response = await input.client.chat.completions.create({
    model: input.cfg.openaiModel,
    messages: [
      { role: "system", content: REVIEW_SYSTEM },
      { role: "user", content: user },
    ],
  });

  const raw = response.choices[0]?.message?.content ?? "";
  const drafts = parseReviewCandidates(raw).slice(0, maxCandidates);
  const tipDrafts = parseReviewTips(raw).slice(0, maxCandidates);
  if (drafts.length === 0 && tipDrafts.length === 0) {
    return { kind: "none", items: [], raw, tips: [] };
  }

  const items: ReviewItemResult[] = [];
  const seenReviseTargets = new Set<string>();

  for (let rank = 0; rank < drafts.length; rank += 1) {
    const draft = drafts[rank]!;
    if (draft.action === "revise") {
      const target = draft.targetHypothesisId?.trim();
      if (!target) {
        items.push({
          kind: "rejected",
          draft,
          batchRank: rank,
          rejectReason: "revise_missing_target",
        });
        continue;
      }
      if (seenReviseTargets.has(target)) {
        items.push({
          kind: "rejected",
          draft,
          batchRank: rank,
          rejectReason: "duplicate_revise_target",
        });
        continue;
      }
      seenReviseTargets.add(target);
    }

    const zh = await ensureChineseText({
      client: input.client,
      cfg: input.cfg,
      fields: {
        claim: draft.claim,
        rationale: draft.rationale,
        constraints: draft.constraints,
      },
    });
    const claim = (zh.claim ?? draft.claim).trim();
    const rationale = (zh.rationale ?? draft.rationale).trim();
    const constraints = (zh.constraints ?? draft.constraints).trim();
    if (!claim) {
      items.push({
        kind: "rejected",
        draft,
        batchRank: rank,
        rejectReason: "empty_claim",
      });
      continue;
    }

    if (draft.action === "revise" && draft.targetHypothesisId) {
      const revised = input.store.revise(draft.targetHypothesisId, {
        claim,
        rationale,
        constraints,
        topicKey: draft.topicKey,
        validationSpec: draft.validationSpec,
        lessons: draft.lessons,
        sourceGameId: input.gameId,
        seed: input.seed,
        baselineProfit: input.profit,
        reviewGameIndex: input.gameIndex,
        reviewBatchRank: rank,
      });
      if (!revised) {
        items.push({
          kind: "rejected",
          draft,
          batchRank: rank,
          rejectReason: "revise_failed",
        });
        continue;
      }
      items.push({
        kind: revised.validationSpec ? "revised" : "backlog",
        hypothesis: revised,
        draft,
        batchRank: rank,
      });
      continue;
    }

    const hypothesis = input.store.createCandidate({
      claim,
      rationale,
      constraints,
      sourceGameId: input.gameId,
      bornAtGameIndex: input.gameIndex,
      reviewGameIndex: input.gameIndex,
      reviewBatchRank: rank,
      seed: input.seed,
      baselineProfit: input.profit,
      topicKey: draft.topicKey,
      validationSpec: draft.validationSpec,
      lessons: draft.lessons,
    });
    items.push({
      kind: hypothesis.validationSpec ? "proposed" : "backlog",
      hypothesis,
      draft,
      batchRank: rank,
    });
  }

  const kept = items.filter((item) => item.hypothesis);
  const tips = input.tipStore
    ? tipDrafts
        .map((draft) =>
          persistReviewTipDraft(input.tipStore!, draft, input.gameId),
        )
        .filter((tip): tip is Tip => Boolean(tip))
    : [];
  return {
    kind:
      kept.length === 0 && tips.length === 0
        ? "none"
        : kept.length === drafts.length
          ? "batch"
          : "partial",
    items,
    raw,
    tips,
    hypothesis: kept[0]?.hypothesis,
  };
}

type TipEntityDraft = Omit<
  Tip,
  | "id"
  | "status"
  | "evidence"
  | "competitorIds"
  | "createdAt"
  | "updatedAt"
  | "sourceGameId"
  | "sourceHypothesisId"
  | "supersededBy"
>;

interface ReviewTipDraft extends TipEntityDraft {
  reviewAction: "propose" | "revise" | "merge" | "split";
  targetTipId?: string;
  mergeTipIds?: string[];
  reason?: string;
}

export function parseReviewTips(raw: string): ReviewTipDraft[] {
  const parsed = parseReviewJson(raw);
  if (!parsed || !Array.isArray(parsed.tips)) return [];
  const out: ReviewTipDraft[] = [];
  for (const row of parsed.tips) {
    if (!row || typeof row !== "object") continue;
    const text = (key: string) =>
      typeof row[key] === "string" ? String(row[key]).trim() : "";
    const decisionKey = text("decisionKey");
    const tip = text("tip");
    const reviewAction =
      row.reviewAction === "revise" ||
      row.reviewAction === "merge" ||
      row.reviewAction === "split"
        ? row.reviewAction
        : "propose";
    const targetTipId = text("targetTipId") || undefined;
    const reason = text("reason") || undefined;
    const phase = parseTipPhase(row.phase);
    const trajectoryImpact = parseTrajectoryImpact(row.trajectoryImpact);
    const metric = object(row.primaryMetric);
    const direction = metric.direction;
    if (
      !decisionKey ||
      !tip ||
      !phase ||
      !trajectoryImpact ||
      typeof metric.name !== "string" ||
      (direction !== "increase" && direction !== "decrease")
    ) {
      continue;
    }
    if (
      reviewAction !== "propose" &&
      (!targetTipId || !reason)
    ) {
      continue;
    }
    out.push({
      reviewAction,
      targetTipId,
      mergeTipIds: strings(row.mergeTipIds),
      reason,
      decisionKey,
      title: text("title") || decisionKey,
      tip,
      trigger: text("trigger"),
      action: text("action"),
      controlAction: text("controlAction") || undefined,
      expectedEffect: text("expectedEffect"),
      scope: {
        phase,
        conditions: strings(row.conditions),
        excludes: strings(row.excludes),
      },
      primaryMetric: {
        name: metric.name,
        direction,
      },
      guardrails: Array.isArray(row.guardrails)
        ? row.guardrails
            .map(object)
            .filter((guardrail) => typeof guardrail.name === "string")
            .map((guardrail) => ({
              name: String(guardrail.name),
              maxRegressionRatio:
                typeof guardrail.maxRegressionRatio === "number"
                  ? Math.max(0, Math.min(1, guardrail.maxRegressionRatio))
                  : undefined,
              minimum:
                typeof guardrail.minimum === "number"
                  ? guardrail.minimum
                  : undefined,
            }))
        : [],
      impact: {
        phase,
        resources: strings(row.resources),
        actions: strings(row.actions),
        metrics: strings(row.metrics),
        trajectoryImpact,
        estimatedRiskRatio:
          typeof row.estimatedRiskRatio === "number"
            ? Math.max(0, Math.min(1, row.estimatedRiskRatio))
            : 0.02,
      },
    });
  }
  return out;
}

function persistReviewTipDraft(
  store: TipStore,
  draft: ReviewTipDraft,
  gameId: string,
): Tip | undefined {
  const {
    reviewAction,
    targetTipId,
    mergeTipIds,
    reason,
    ...entity
  } = draft;
  const context = {
    actor: "terminal_review",
    reason: reason ?? "review_tip_candidate",
    gameId,
  };
  if (reviewAction === "propose") {
    return store.create({ ...entity, sourceGameId: gameId }, context);
  }
  if (reviewAction === "split") {
    return store.create(
      {
        ...entity,
        sourceGameId: gameId,
        competitorIds: targetTipId ? [targetTipId] : [],
      },
      context,
    );
  }
  if (!targetTipId) return undefined;
  const revised = store.revise(
    targetTipId,
    {
      decisionKey: entity.decisionKey,
      title: entity.title,
      tip: entity.tip,
      trigger: entity.trigger,
      action: entity.action,
      controlAction: entity.controlAction,
      expectedEffect: entity.expectedEffect,
      scope: entity.scope,
      primaryMetric: entity.primaryMetric,
      guardrails: entity.guardrails,
      impact: entity.impact,
    },
    context,
  );
  if (reviewAction === "merge" && revised) {
    for (const mergedId of mergeTipIds ?? []) {
      if (mergedId !== revised.id) {
        store.supersede(mergedId, revised.id, {
          ...context,
          supersedesIds: [mergedId],
        });
      }
    }
  }
  return revised;
}

/** Parse review JSON into normalized drafts (batch or legacy single object). */
export function parseReviewCandidates(raw: string): ReviewCandidateDraft[] {
  const parsed = parseReviewJson(raw);
  if (!parsed) return [];
  const rows = Array.isArray(parsed.candidates)
    ? parsed.candidates
    : parsed.action && parsed.action !== "none"
      ? [parsed]
      : [];
  const drafts: ReviewCandidateDraft[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const action = row.action;
    if (action !== "propose" && action !== "revise") continue;
    const topicKey = parseTopicKey(row.topicKey);
    const claim = typeof row.claim === "string" ? row.claim.trim() : "";
    if (!topicKey || !claim) continue;
    const validationSpec = isSupportedValidationSpec(row.validationSpec)
      ? row.validationSpec
      : undefined;
    if (row.validationSpec != null && !validationSpec) continue;
    if (validationSpec && validationSpec.category !== topicKey) continue;
    drafts.push({
      action,
      targetHypothesisId:
        typeof row.targetHypothesisId === "string"
          ? row.targetHypothesisId
          : undefined,
      topicKey,
      claim,
      constraints:
        typeof row.constraints === "string" ? row.constraints.trim() : "",
      rationale: typeof row.rationale === "string" ? row.rationale.trim() : "",
      lessons: Array.isArray(row.lessons)
        ? row.lessons.filter((item): item is string => typeof item === "string")
        : undefined,
      validationSpec,
    });
  }
  return drafts;
}

function parseReviewJson(raw: string): {
  action?: string;
  claim?: string;
  constraints?: string;
  rationale?: string;
  targetHypothesisId?: string;
  topicKey?: string;
  lessons?: string[];
  validationSpec?: ValidationSpec | null;
  candidates?: Array<Record<string, unknown>>;
  tips?: Array<Record<string, unknown>>;
} | null {
  const text = raw.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as {
      action?: string;
      claim?: string;
      constraints?: string;
      rationale?: string;
      targetHypothesisId?: string;
      topicKey?: string;
      lessons?: string[];
      validationSpec?: ValidationSpec | null;
      candidates?: Array<Record<string, unknown>>;
      tips?: Array<Record<string, unknown>>;
    };
  } catch {
    return null;
  }
}

function parseTipPhase(value: unknown): TipPhase | null {
  return value === "opening" ||
    value === "exploration" ||
    value === "production" ||
    value === "selling" ||
    value === "any"
    ? value
    : null;
}

function parseTrajectoryImpact(value: unknown): TrajectoryImpact | null {
  return value === "local" || value === "global" ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function parseTopicKey(value: unknown): TopicKey | null {
  const topics = new Set<TopicKey>([
    "logistics_capacity",
    "pricing_timing",
    "exploration_coverage",
    "investment_gate",
    "cashflow_safety",
    "pipe_efficiency",
    "other",
  ]);
  return typeof value === "string" && topics.has(value as TopicKey)
    ? (value as TopicKey)
    : null;
}

function safeExcerptJson(value: unknown, max: number): string {
  try {
    const full = JSON.stringify(value);
    if (full.length <= max) return full;

    const root =
      value && typeof value === "object"
        ? (value as Record<string, unknown>)
        : {};
    const values =
      root.values && typeof root.values === "object"
        ? (root.values as Record<string, unknown>)
        : {};
    const excerpt =
      values.excerpt && typeof values.excerpt === "object"
        ? (values.excerpt as Record<string, unknown>)
        : {};
    const compactExcerpt: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(excerpt)) {
      compactExcerpt[key] = key === "graphs" ? summarizeGraphs(entry) : entry;
    }

    return JSON.stringify({
      screen: root.screen,
      terminal: root.terminal,
      values: { excerpt: compactExcerpt },
      truncated: true,
      originalChars: full.length,
    });
  } catch {
    return JSON.stringify({ unavailable: true, reason: "serialization_failed" });
  }
}

function summarizeGraphs(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(entry) || !entry.every((item) => typeof item === "number")) {
      result[key] = entry;
      continue;
    }
    const numbers = entry as number[];
    result[key] =
      numbers.length === 0
        ? { points: 0 }
        : {
            points: numbers.length,
            first: numbers[0],
            last: numbers[numbers.length - 1],
            min: Math.min(...numbers),
            max: Math.max(...numbers),
          };
  }
  return result;
}

function safeReviewTerrainJson(value: unknown, max: number): string {
  try {
    const full = JSON.stringify(value);
    if (full.length <= max) return full;

    const source =
      value && typeof value === "object"
        ? (value as Record<string, unknown>)
        : {};
    return JSON.stringify({
      encoding: source.encoding,
      grid: source.grid,
      beforeRevealExact: source.beforeRevealExact,
      allRevealed: source.allRevealed,
      stats: source.stats,
      exploredSummary: summarizeRangeTree(source.exploredBeforeReveal),
      featureSummary: summarizeRangeTree(source.features),
      truncated: true,
      originalChars: full.length,
      note: "Range details exceeded the review input budget; use aggregate statistics only.",
    });
  } catch {
    return JSON.stringify({ unavailable: true, reason: "serialization_failed" });
  }
}

function summarizeRangeTree(value: unknown): unknown {
  if (Array.isArray(value)) {
    const ranges = value.filter(
      (entry): entry is number[] =>
        Array.isArray(entry) &&
        entry.length === 4 &&
        entry.every((part) => typeof part === "number"),
    );
    if (ranges.length === 0) return { ranges: 0, panels: 0 };
    let panels = 0;
    let uMin = Number.POSITIVE_INFINITY;
    let vMin = Number.POSITIVE_INFINITY;
    let uMax = Number.NEGATIVE_INFINITY;
    let vMax = Number.NEGATIVE_INFINITY;
    for (const [u0, v0, u1, v1] of ranges) {
      panels += (u1 - u0 + 1) * (v1 - v0 + 1);
      uMin = Math.min(uMin, u0);
      vMin = Math.min(vMin, v0);
      uMax = Math.max(uMax, u1);
      vMax = Math.max(vMax, v1);
    }
    return { ranges: ranges.length, panels, bounds: [uMin, vMin, uMax, vMax] };
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      summarizeRangeTree(entry),
    ]),
  );
}
