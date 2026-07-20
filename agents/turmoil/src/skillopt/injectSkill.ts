import type { Hypothesis } from "../memory/hypothesisStore.js";
import type { Tip } from "../memory/tipStore.js";
import { SkillArtifactStore } from "../memory/skillArtifact.js";
import { buildHypothesisInjection, buildTipInjection } from "../memory/inject.js";

/**
 * Prefer compact best_skill.md; fall back to hypothesis ledger injection.
 */
export function buildPlaybookInjection(opts: {
  memoryDir: string;
  validated: Hypothesis[];
  active?: Hypothesis | null;
  tips: Tip[];
  budgetChars: number;
  includeRejectedAntiExample?: Hypothesis | null;
  hiddenStability?: Record<string, number>;
  /** When false, always use legacy hypothesis injection. */
  injectBestSkill: boolean;
  /** Max tips to append alongside best skill. */
  maxTipsWithSkill?: number;
}): {
  text: string;
  injectedIds: string[];
  tipIds: string[];
  source: "best_skill" | "hypotheses";
} {
  const tipBudget = Math.floor(opts.budgetChars * 0.35);
  const playbookBudget = opts.budgetChars - tipBudget;

  if (opts.injectBestSkill) {
    const store = new SkillArtifactStore(opts.memoryDir);
    const best = store.readBest();
    if (best && best.trim()) {
      const parts: string[] = [
        "## 跨局技能（best_skill）",
        "以下为压缩后的可迁移技能文档。禁止地图背板；允许行为与数字经验。",
        best.trim().slice(0, Math.max(500, playbookBudget - 200)),
      ];
      const injectedIds: string[] = [];
      if (opts.active) {
        parts.push("### 本局待验假设");
        parts.push(
          `- **${opts.active.id}**：${opts.active.claim}`,
        );
        injectedIds.push(opts.active.id);
      }
      if (opts.includeRejectedAntiExample) {
        const r = opts.includeRejectedAntiExample;
        parts.push("### 近期否决（反例）");
        parts.push(`- [${r.id}] 不要遵循：${r.claim}`);
      }
      const tipInject = buildTipInjection({
        tips: opts.tips
          .slice()
          .sort((a, b) => b.evidence.confidence - a.evidence.confidence)
          .slice(0, opts.maxTipsWithSkill ?? 2),
        budgetChars: tipBudget,
      });
      const text = [parts.join("\n\n"), tipInject.text]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, opts.budgetChars);
      return {
        text,
        injectedIds,
        tipIds: tipInject.injectedIds,
        source: "best_skill",
      };
    }
  }

  const hyp = buildHypothesisInjection({
    validated: opts.validated,
    active: opts.active,
    budgetChars: playbookBudget,
    includeRejectedAntiExample: opts.includeRejectedAntiExample,
    hiddenStability: opts.hiddenStability,
  });
  const tipInject = buildTipInjection({
    tips: opts.tips,
    budgetChars: tipBudget,
  });
  return {
    text: [hyp.text, tipInject.text].filter(Boolean).join("\n\n"),
    injectedIds: hyp.injectedIds,
    tipIds: tipInject.injectedIds,
    source: "hypotheses",
  };
}
