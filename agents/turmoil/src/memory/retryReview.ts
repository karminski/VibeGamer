import type OpenAI from "openai";
import type { AppConfig } from "../config.js";
import type { Hypothesis } from "./hypothesisStore.js";

export type RetryReviewAction =
  | "retry_same"
  | "switch_seed"
  | "revise"
  | "archive";
export type RetryReviewPhase = "same_seed" | "cross_seed";

export interface RetryReviewDecision {
  action: RetryReviewAction;
  reasonCode:
    | "execution_failure"
    | "confounded"
    | "trigger_missing"
    | "low_information_gain"
    | "budget_exhausted";
  reason: string;
  expectedInformationGain: "high" | "medium" | "low";
}

const RETRY_REVIEW_SYSTEM = `你是独立的 Turmoil 实验重试审查员，不是刚才执行策略的 Gameplay Agent。
你只能根据结构化实验证据决定是否值得继续，不得为失败执行找借口。

只输出严格 JSON：
{"action":"retry_same"|"switch_seed"|"revise"|"archive","reasonCode":"execution_failure"|"confounded"|"trigger_missing"|"low_information_gain"|"budget_exhausted","reason":"中文理由","expectedInformationGain":"high"|"medium"|"low"}

规则：
- same_seed 阶段：只有执行不合规或混杂、且重试预算可用时才能 retry_same。
- cross_seed 阶段：策略未触发时可 switch_seed 换一个确认地图；不得 retry_same。
- no_headroom、clean negative、clean positive 禁止重试。
- revise 表示保留经验但等待下一局建立新 baseline；archive 表示停止当前实验。
- reason 必须简短、具体、使用中文。`;

export async function runRetryReview(input: {
  client: OpenAI;
  cfg: AppConfig;
  hypothesis: Hypothesis;
  phase: RetryReviewPhase;
}): Promise<{ decision: RetryReviewDecision; raw: string }> {
  const allowed = eligibleRetryActions(input.hypothesis, input.phase);
  const evidence = input.hypothesis.experiment.evidence;
  const user = JSON.stringify(
    {
      phase: input.phase,
      hypothesisId: input.hypothesis.id,
      claim: input.hypothesis.claim,
      constraints: input.hypothesis.constraints,
      outcomeClass: input.hypothesis.experiment.outcomeClass,
      nextAction: input.hypothesis.experiment.nextAction,
      allowedActions: allowed,
      budgets: {
        policy:
          `${input.hypothesis.experiment.policyRetryCount}/` +
          `${input.hypothesis.experiment.maxPolicyRetries}`,
        crossSeed:
          `${input.hypothesis.experiment.crossSeedAttemptCount}/` +
          `${input.hypothesis.experiment.maxCrossSeedAttempts}`,
      },
      compliance: evidence.compliance,
      deltas: evidence.deltas,
      confounded: evidence.confounded,
      violations: evidence.violations,
      lessons: input.hypothesis.experiment.lessons,
      crossSeed: evidence.crossSeed,
    },
    null,
    2,
  );
  const response = await input.client.chat.completions.create({
    model: input.cfg.openaiModel,
    messages: [
      { role: "system", content: RETRY_REVIEW_SYSTEM },
      { role: "user", content: user },
    ],
  });
  const raw = response.choices[0]?.message?.content ?? "";
  const parsed = parseRetryDecision(raw);
  if (parsed && allowed.includes(parsed.action)) {
    return { decision: parsed, raw };
  }
  return {
    decision: {
      action: "archive",
      reasonCode: allowed.length
        ? "low_information_gain"
        : "budget_exhausted",
      reason: parsed
        ? "审查结果超出框架允许范围，实验归档。"
        : "审查输出无效，实验安全归档。",
      expectedInformationGain: "low",
    },
    raw,
  };
}

/** Infer which reviewer phase a stranded await_retry_review belongs to. */
export function inferRetryReviewPhase(
  hypothesis: Hypothesis,
): RetryReviewPhase {
  return hypothesis.status === "provisionally_validated"
    ? "cross_seed"
    : "same_seed";
}

export function eligibleRetryActions(
  hypothesis: Hypothesis,
  phase: RetryReviewPhase,
): RetryReviewAction[] {
  const actions: RetryReviewAction[] = ["revise", "archive"];
  if (
    phase === "same_seed" &&
    hypothesis.experiment.nextAction === "await_retry_review" &&
    ["confounded", "noncompliant"].includes(
      hypothesis.experiment.outcomeClass,
    ) &&
    hypothesis.experiment.policyRetryCount <
      hypothesis.experiment.maxPolicyRetries &&
    hypothesis.experiment.validateAttemptCount <
      hypothesis.experiment.maxValidateAttempts &&
    Boolean(hypothesis.validationSpec)
  ) {
    actions.unshift("retry_same", "switch_seed");
  }
  if (
    phase === "cross_seed" &&
    hypothesis.status === "provisionally_validated" &&
    hypothesis.experiment.crossSeedAttemptCount <
      hypothesis.experiment.maxCrossSeedAttempts
  ) {
    actions.unshift("switch_seed");
  }
  return actions;
}

export function applyRetryDecision(
  hypothesis: Hypothesis,
  decision: RetryReviewDecision,
  phase: RetryReviewPhase,
): Hypothesis {
  const next = {
    ...hypothesis,
    experiment: {
      ...hypothesis.experiment,
      evidence: {
        ...hypothesis.experiment.evidence,
        retryDecision: {
          action: decision.action,
          reasonCode: decision.reasonCode,
          reason: decision.reason,
          expectedInformationGain: decision.expectedInformationGain,
          at: new Date().toISOString(),
        },
      },
      lessons: [
        ...hypothesis.experiment.lessons,
        `retry_review:${decision.action}:${decision.reasonCode}`,
      ].slice(-12),
    },
  };
  if (decision.action === "retry_same" && phase === "same_seed") {
    next.experiment.nextAction = "retry_same";
    return next;
  }
  if (decision.action === "switch_seed") {
    if (phase === "cross_seed") {
      next.experiment.nextAction = "confirm_cross_seed";
    } else {
      next.status = "inconclusive";
      next.experiment.nextAction = "switch_seed";
    }
    return next;
  }
  if (decision.action === "revise") {
    next.status = "inconclusive";
    next.experiment.nextAction = "revise";
    return next;
  }
  next.status = "inconclusive";
  next.experiment.nextAction = "archive";
  return next;
}

function parseRetryDecision(raw: string): RetryReviewDecision | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    const actions = new Set<RetryReviewAction>([
      "retry_same",
      "switch_seed",
      "revise",
      "archive",
    ]);
    const reasonCodes = new Set<RetryReviewDecision["reasonCode"]>([
      "execution_failure",
      "confounded",
      "trigger_missing",
      "low_information_gain",
      "budget_exhausted",
    ]);
    const gains = new Set<RetryReviewDecision["expectedInformationGain"]>([
      "high",
      "medium",
      "low",
    ]);
    if (
      !actions.has(value.action as RetryReviewAction) ||
      !reasonCodes.has(value.reasonCode as RetryReviewDecision["reasonCode"]) ||
      typeof value.reason !== "string" ||
      !gains.has(
        value.expectedInformationGain as RetryReviewDecision["expectedInformationGain"],
      )
    ) {
      return null;
    }
    return value as unknown as RetryReviewDecision;
  } catch {
    return null;
  }
}
