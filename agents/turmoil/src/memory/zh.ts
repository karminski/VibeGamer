import type OpenAI from "openai";
import type { AppConfig } from "../config.js";

/** True if text is predominantly Latin letters (likely English prose). */
export function looksPredominantlyEnglish(text: string): boolean {
  const letters = text.replace(/[^a-zA-Z\u4e00-\u9fff]/g, "");
  if (letters.length < 8) return false;
  const ascii = (letters.match(/[a-zA-Z]/g) ?? []).length;
  return ascii / letters.length > 0.55;
}

/**
 * Translate memory text fields into Chinese when the model slipped into English.
 */
export async function ensureChineseText(opts: {
  client: OpenAI;
  cfg: AppConfig;
  fields: Record<string, string>;
}): Promise<Record<string, string>> {
  const need = Object.entries(opts.fields).filter(
    ([, v]) => v.trim() && looksPredominantlyEnglish(v),
  );
  if (need.length === 0) return opts.fields;

  const payload = Object.fromEntries(need);
  const response = await opts.client.chat.completions.create({
    model: opts.cfg.openaiModel,
    messages: [
      {
        role: "system",
        content:
          "你是翻译器。把 JSON 对象里每个字符串译成简洁自然的中文，保留原意与策略含义。只输出同结构 JSON，不要 markdown。专有名词（Turmoil、op 名、字段名）可保留英文。",
      },
      {
        role: "user",
        content: JSON.stringify(payload),
      },
    ],
  });
  const raw = response.choices[0]?.message?.content ?? "";
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return opts.fields;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, string>;
    return { ...opts.fields, ...parsed };
  } catch {
    return opts.fields;
  }
}

export async function ensureChineseList(opts: {
  client: OpenAI;
  cfg: AppConfig;
  items: string[];
}): Promise<string[]> {
  if (opts.items.length === 0) return opts.items;
  if (!opts.items.some(looksPredominantlyEnglish)) return opts.items;

  const response = await opts.client.chat.completions.create({
    model: opts.cfg.openaiModel,
    messages: [
      {
        role: "system",
        content:
          "把 JSON 字符串数组译成中文。只输出 JSON 数组，条目一一对应，不要 markdown。",
      },
      { role: "user", content: JSON.stringify(opts.items) },
    ],
  });
  const raw = response.choices[0]?.message?.content ?? "";
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return opts.items;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
      return parsed as string[];
    }
  } catch {
    // fall through
  }
  return opts.items;
}
