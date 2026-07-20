import type { Hypothesis } from "./hypothesisStore.js";
import type { Tip } from "./tipStore.js";

/**
 * Build prompt injection for explore / validate play modes.
 */
export function buildHypothesisInjection(opts: {
  validated: Hypothesis[];
  active?: Hypothesis | null;
  budgetChars: number;
  includeRejectedAntiExample?: Hypothesis | null;
  /**
   * Host-only hidden-eval stability scores (higher = more consistent on
   * held-out seeds). Never stringify this map into the prompt.
   */
  hiddenStability?: Record<string, number>;
}): { text: string; injectedIds: string[] } {
  const parts: string[] = [];
  const injectedIds: string[] = [];
  parts.push("## 跨局假设");
  parts.push(
    "以下为可迁移的策略原则（中文）。禁止地图背板（种子井位/坐标/单图路径）；允许行为与数字经验（如开局 N 辆马车、资金阈值）。",
  );

  if (opts.validated.length === 0 && !opts.active) {
    parts.push("（暂无已验证假设——请自由探索，以稳健油田经营为主。）");
  }

  const stability = opts.hiddenStability ?? {};
  // Prefer hidden stability (when present), then high delta, then recent.
  const ranked = [...opts.validated].sort((a, b) => {
    const sa = stability[a.id] ?? 0;
    const sb = stability[b.id] ?? 0;
    if (sb !== sa) return sb - sa;
    const da = a.validation.delta ?? 0;
    const db = b.validation.delta ?? 0;
    if (db !== da) return db - da;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  if (ranked.length > 0) {
    parts.push("### 已验证");
    for (const h of ranked) {
      const block = formatHypothesis(h, false);
      parts.push(block);
      injectedIds.push(h.id);
    }
  }

  if (opts.active) {
    const crossSeed = opts.active.status === "provisionally_validated";
    parts.push(crossSeed ? "### 本局跨种子确认假设" : "### 本局待验假设");
    parts.push(
      crossSeed
        ? "本局在新随机地图上确认该假设能否被合规执行；不要与上一张地图比较利润。"
        : "本局正在验证该假设。相关时请优先执行，并观察是否提升收益。",
    );
    parts.push(formatHypothesis(opts.active, true));
    injectedIds.push(opts.active.id);
  }

  if (opts.includeRejectedAntiExample) {
    const r = opts.includeRejectedAntiExample;
    parts.push("### 近期否决（反例）");
    parts.push(`- [${r.id}] 不要遵循：${r.claim}`);
  }

  let text = parts.join("\n\n");
  if (text.length > opts.budgetChars) {
    // Drop oldest validated first (keep active)
    const keepActive = opts.active ? formatHypothesis(opts.active, true) : "";
    const header = [
      "## 跨局假设",
      "以下为可迁移的策略原则。禁止地图背板（种子井位/坐标/单图路径）；允许行为与数字经验（如开局 N 辆马车、资金阈值）。",
      "### 已验证",
    ];
    let body = "";
    const ids: string[] = [];
    for (const h of ranked) {
      const block = formatHypothesis(h, false);
      const next = [...header, body, block].join("\n\n");
      const withActive = opts.active
        ? `${next}\n\n### 本局待验假设\n\n${keepActive}`
        : next;
      if (withActive.length > opts.budgetChars && ids.length > 0) {
        break;
      }
      body = body ? `${body}\n\n${block}` : block;
      ids.push(h.id);
    }
    const rebuilt = [...header, body];
    if (opts.active) {
      rebuilt.push("### 本局待验假设");
      rebuilt.push("本局正在验证该假设。相关时请优先执行，并观察是否提升收益。");
      rebuilt.push(keepActive);
      ids.push(opts.active.id);
    }
    text = rebuilt.filter(Boolean).join("\n\n").slice(0, opts.budgetChars);
    return { text, injectedIds: ids };
  }

  return { text, injectedIds };
}

export function buildTipInjection(opts: {
  tips: Tip[];
  experimentalTipIds?: string[];
  budgetChars: number;
  riskBudgetRatio?: number;
  minimumCashGuardrail?: number;
}): { text: string; injectedIds: string[] } {
  const experimentalIds = new Set(opts.experimentalTipIds ?? []);
  const selected = opts.tips
    .filter(
      (tip) =>
        tip.status === "active" ||
        tip.status === "contextual" ||
        experimentalIds.has(tip.id),
    )
    .sort((a, b) => b.evidence.confidence - a.evidence.confidence);
  if (selected.length === 0) return { text: "", injectedIds: [] };
  const lines = [
    "## 局部决策 Tips",
    "Tips 是上下文启发式，不覆盖现金安全和死局护栏。仅在 trigger/scope 成立时执行。",
    "当某条 Tip 直接触发 action 时附带 tipAttribution:{tipId,decisionKey,role:\"shadow\"} 供宿主记账；实验局按下方要求改用 treatment。",
  ];
  if (experimentalIds.size > 0) {
    lines.push(
      `本局为 Tip 验证 treatment/discriminator；实验总风险预算 ${(100 * (opts.riskBudgetRatio ?? 0.1)).toFixed(0)}%，现金不得低于 ${opts.minimumCashGuardrail ?? 100}。`,
      "执行实验 Tip 的 action 时，在该 action 中附带 tipAttribution:{tipId,decisionKey,role:\"treatment\"}；该字段仅供宿主记账，不会发送到游戏。",
    );
  }
  const injectedIds: string[] = [];
  for (const tip of selected) {
    const experimental = experimentalIds.has(tip.id);
    lines.push(
      `- [${tip.id}]${experimental ? "（实验）" : ""} ${tip.title}`,
      `  - decisionKey: ${tip.decisionKey}`,
      `  - trigger: ${tip.trigger}`,
      `  - action: ${tip.action}`,
      `  - scope: ${tip.scope.phase}; ${tip.scope.conditions.join("；") || "通用"}`,
      `  - expected: ${tip.expectedEffect}; metric=${tip.primaryMetric.name}/${tip.primaryMetric.direction}`,
      `  - confidence: ${tip.evidence.confidence.toFixed(3)}`,
    );
    injectedIds.push(tip.id);
  }
  return {
    text: lines.join("\n").slice(0, opts.budgetChars),
    injectedIds,
  };
}

function formatHypothesis(h: Hypothesis, active: boolean): string {
  const lines = [
    `- **${h.id}**${active ? "（验证中）" : ""}：${h.claim}`,
    `  - 适用条件：${h.constraints || "（无）"}`,
    `  - 依据：${h.rationale || "（无）"}`,
  ];
  if (h.validation.delta != null && h.status === "validated") {
    lines.push(`  - 验证收益差：${h.validation.delta.toFixed(1)}`);
  }
  return lines.join("\n");
}
