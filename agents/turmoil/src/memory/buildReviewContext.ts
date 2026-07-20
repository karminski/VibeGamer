import type { Hypothesis } from "./hypothesisStore.js";
import type { MemoryAuditEvent } from "./memoryAudit.js";
import { buildResearchAgenda } from "./researchAgenda.js";
import type { Tip } from "./tipStore.js";

export function buildReviewContext(
  hypotheses: Hypothesis[],
  budgetChars = 9000,
  tips: Tip[] = [],
  auditEvents: MemoryAuditEvent[] = [],
): string {
  const agenda = buildResearchAgenda(hypotheses);
  const lines: string[] = ["## 实验记忆账本"];
  const validated = hypotheses.filter((h) => h.status === "validated");
  const provisional = hypotheses.filter(
    (h) => h.status === "provisionally_validated",
  );
  lines.push("### 已验证 Playbook");
  lines.push(
    validated.length
      ? validated.map((h) => compactLine(h)).join("\n")
      : "（暂无）",
  );

  lines.push("### 待跨 Seed 确认");
  lines.push(
    provisional.length
      ? provisional.map((h) => compactLine(h)).join("\n")
      : "（暂无）",
  );

  lines.push("### 最近实验及淘汰原因");
  const recent = [...hypotheses]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 16);
  lines.push(recent.length ? recent.map(compactLine).join("\n") : "（暂无）");

  lines.push("### Topic 研究议程");
  lines.push(
    agenda.topics.length
      ? agenda.topics
          .map(
            (topic) =>
              `- ${topic.topicKey}: attempts=${topic.attempts}, recent=${topic.recentOutcomes.join(",") || "none"}, cooldown=${topic.coolingDown}`,
          )
          .join("\n")
      : "（暂无）",
  );
  lines.push("### 等待 Retry Reviewer");
  lines.push(
    agenda.retryReviewCandidates.length
      ? agenda.retryReviewCandidates
          .slice(0, 5)
          .map(
            (h) =>
              `- ${h.id}: ${h.topicKey}, outcome=${h.experiment.outcomeClass}, policyRetries=${h.experiment.policyRetryCount}/${h.experiment.maxPolicyRetries}`,
          )
          .join("\n")
      : "（暂无）",
  );
  lines.push("### 已授权同 Seed 重试");
  lines.push(
    agenda.retryCandidates.length
      ? agenda.retryCandidates
          .slice(0, 5)
          .map(
            (h) =>
              `- ${h.id}: ${h.topicKey}, outcome=${h.experiment.outcomeClass}, policyRetries=${h.experiment.policyRetryCount}/${h.experiment.maxPolicyRetries}`,
          )
          .join("\n")
      : "（暂无）",
  );
  lines.push("### 等待首次验证");
  lines.push(
    agenda.pendingValidateCandidates.length
      ? agenda.pendingValidateCandidates
          .slice(0, 8)
          .map(
            (h) =>
              `- ${h.id}: ${h.topicKey}, review@G${h.reviewGameIndex}#${h.reviewBatchRank}, seed=${h.validation.seed}, validates=${h.experiment.validateAttemptCount}/${h.experiment.maxValidateAttempts}; claim=${h.claim}`,
          )
          .join("\n")
      : "（暂无）",
  );
  lines.push("### 跨 Seed 确认队列");
  lines.push(
    agenda.crossSeedCandidates.length
      ? agenda.crossSeedCandidates
          .slice(0, 5)
          .map(
            (h) =>
              `- ${h.id}: source=${h.validation.seed}, attempts=${h.experiment.crossSeedAttemptCount}/${h.experiment.maxCrossSeedAttempts}`,
          )
          .join("\n")
      : "（暂无）",
  );
  lines.push("### Active / Contextual Tips");
  const activeTips = tips.filter(
    (tip) => tip.status === "active" || tip.status === "contextual",
  );
  lines.push(
    activeTips.length
      ? activeTips.map(compactTipLine).join("\n")
      : "（暂无）",
  );
  lines.push("### Tip competitors / recent demotions");
  const relevantTips = [...tips]
    .filter(
      (tip) =>
        tip.status === "experimental" ||
        tip.status === "shadow" ||
        tip.status === "uncertain" ||
        tip.competitorIds.length > 0,
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 16);
  lines.push(
    relevantTips.length ? relevantTips.map(compactTipLine).join("\n") : "（暂无）",
  );
  lines.push("### 最近 Memory/Tip 版本链");
  const recentEvents = [...auditEvents]
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, 12);
  lines.push(
    recentEvents.length
      ? recentEvents
          .map(
            (event) =>
              `- ${event.entityKind}/${event.entityId}: ${event.action}; reason=${event.reason}; supersedes=${event.supersedesIds?.join(",") || "none"}`,
          )
          .join("\n")
      : "（暂无）",
  );
  return lines.join("\n").slice(0, budgetChars);
}

function compactLine(hypothesis: Hypothesis): string {
  const experiment = hypothesis.experiment;
  const metric = hypothesis.validationSpec?.primaryMetric.name;
  const delta = metric ? experiment.evidence.deltas?.[metric] : null;
  const decision = experiment.evidence.retryDecision;
  const reason =
    experiment.evidence.infraReason ??
    decision?.reason ??
    hypothesis.validation.reason ??
    experiment.lessons.at(-1) ??
    "none";
  const budgets =
    `policy=${experiment.policyRetryCount}/${experiment.maxPolicyRetries}` +
    `,infra=${experiment.infraRetryCount}/${experiment.maxInfraRetries}` +
    `,cross=${experiment.crossSeedAttemptCount}/${experiment.maxCrossSeedAttempts}` +
    `,validate=${experiment.validateAttemptCount}/${experiment.maxValidateAttempts}`;
  return `- ${hypothesis.id} [${hypothesis.status}/${hypothesis.topicKey}] born@G${hypothesis.bornAtGameIndex}, games=${hypothesis.gameCount}, last=G${hypothesis.lastGameIndex}, outcome=${experiment.outcomeClass}, next=${experiment.nextAction}, budgets=${budgets}, primaryDelta=${delta ?? "unknown"}, reason=${reason}; claim=${hypothesis.claim}`;
}

function compactTipLine(tip: Tip): string {
  return `- ${tip.id} [${tip.status}/${tip.decisionKey}] confidence=${tip.evidence.confidence.toFixed(3)}, opportunities=${tip.evidence.opportunityCount}, executions=${tip.evidence.executionCount}, utilization=${tip.evidence.utilizationCount}, ewma=${tip.evidence.recentNetValueEwma.toFixed(1)}, competitors=${tip.competitorIds.join(",") || "none"}; tip=${tip.tip}`;
}
