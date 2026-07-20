import type OpenAI from "openai";
import type { AppConfig } from "../config.js";
import {
  isSupportedValidationSpec,
  type Hypothesis,
  type HypothesisAntiCheat,
} from "./hypothesisStore.js";
import { ensureChineseList } from "./zh.js";

export interface AntiCheatResult {
  verdict: "pass" | "fail";
  reasons: string[];
  raw: string;
  record: HypothesisAntiCheat;
}

const ANTICHEAT_SYSTEM = `你是 Turmoil 策略假设的独立防作弊审核员。

唯一任务：判断 claim 是可迁移策略，还是种子/地图背板。

判定 fail（地图/种子背板）若假设等价于：
- 硬编码绝对井坐标（把某局的 x/depth 当地图事实）
- 绑定某个具体 seed 字符串，或「在 seed X 上先做 Y」
- 只对某一张生成图有效的固定钻探路径 / 井序号当地图事实
- 要求回忆该种子上一局的迷雾/井位

判定 pass（可迁移策略）若假设：
- 是通用经营原则（资金、探测、卖油侧、升级时机）
- 使用相对条件（价差、资金阈值、清雾规则）
- 含与地图无关的行为/数字经验——这是允许的，例如「开局先买 2 辆马车」「先放 2 个 dowser」「现金低于钻机价停升级」「油价差超过 0.2 时全派高价侧」
- 换一张随机图也能执行，无需背该局地图

重要：不要因为出现具体数字（N 辆车、N 个探测器、价格阈值）就判 fail；只有数字绑定到具体坐标/种子/单图路径时才 fail。

只输出严格 JSON：
{"verdict":"pass"|"fail","reasons":["..."]}
【强制】reasons 数组每条必须用中文，禁止英文句子。`;

export async function runAntiCheat(opts: {
  client: OpenAI;
  cfg: AppConfig;
  hypothesis: Hypothesis;
}): Promise<AntiCheatResult> {
  const { hypothesis } = opts;
  if (
    hypothesis.validationSpec !== undefined &&
    !isSupportedValidationSpec(hypothesis.validationSpec)
  ) {
    const record: HypothesisAntiCheat = {
      verdict: "fail",
      reasons: ["验证契约包含框架不支持的触发器、合规检查或指标"],
      at: new Date().toISOString(),
    };
    return {
      verdict: "fail",
      reasons: record.reasons,
      raw: "",
      record,
    };
  }
  const user = [
    `假设 id：${hypothesis.id}`,
    `主张：${hypothesis.claim}`,
    `适用条件：${hypothesis.constraints || "（无）"}`,
    `依据：${hypothesis.rationale || "（无）"}`,
    `来源种子（仅上下文——假设不得依赖背这个种子）：${hypothesis.validation.seed}`,
  ].join("\n");

  const response = await opts.client.chat.completions.create({
    model: opts.cfg.openaiModel,
    messages: [
      { role: "system", content: ANTICHEAT_SYSTEM },
      { role: "user", content: user },
    ],
  });

  const raw = response.choices[0]?.message?.content ?? "";
  const parsed = parseAntiCheatJson(raw);
  const verdict: "pass" | "fail" =
    parsed?.verdict === "pass" || parsed?.verdict === "fail"
      ? parsed.verdict
      : heuristicFail(hypothesis)
        ? "fail"
        : "fail"; // ambiguous parse → fail closed
  const reasonsRaw =
    parsed?.reasons && parsed.reasons.length > 0
      ? parsed.reasons
      : ["无法解析或缺少 verdict"];

  const reasons = await ensureChineseList({
    client: opts.client,
    cfg: opts.cfg,
    items: reasonsRaw,
  });

  // Override: deterministic coordinate / seed-script heuristics
  if (heuristicFail(hypothesis) && verdict === "pass") {
    const record: HypothesisAntiCheat = {
      verdict: "fail",
      reasons: [...reasons, "启发式：疑似种子/坐标背板"],
      at: new Date().toISOString(),
    };
    return { verdict: "fail", reasons: record.reasons, raw, record };
  }

  const record: HypothesisAntiCheat = {
    verdict,
    reasons,
    at: new Date().toISOString(),
  };
  return { verdict, reasons, raw, record };
}

function parseAntiCheatJson(raw: string): {
  verdict?: string;
  reasons?: string[];
} | null {
  const text = raw.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as {
      verdict?: string;
      reasons?: string[];
    };
  } catch {
    return null;
  }
}

/** Cheap closed-form red flags for 背板. */
export function heuristicFail(h: Hypothesis): boolean {
  const text = `${h.claim}\n${h.constraints}\n${h.rationale}`;
  if (/seed\s*[=:#]?\s*\d{6,}/i.test(text)) return true;
  if (/在\s*seed/i.test(text)) return true;
  // Multiple absolute-looking coordinate pairs
  const coordPairs = text.match(
    /(?:x\s*[=:]\s*-?\d+(?:\.\d+)?[^\n]{0,20}depth\s*[=:]\s*-?\d+(?:\.\d+)?)|(?:\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\))/gi,
  );
  if (coordPairs && coordPairs.length >= 2) return true;
  if (/井\s*#?\s*\d+\s*[在于].{0,12}(-?\d+)/.test(text)) return true;
  return false;
}
