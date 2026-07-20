import type { Hypothesis, TopicKey } from "./hypothesisStore.js";

export interface DuplicateMatch {
  hypothesisId: string;
  similarity: number;
}

export function findDuplicate(
  claim: string,
  topicKey: TopicKey,
  hypotheses: Hypothesis[],
  excludeId?: string,
  threshold = 0.62,
): DuplicateMatch | null {
  let best: DuplicateMatch | null = null;
  for (const hypothesis of hypotheses) {
    if (hypothesis.id === excludeId || hypothesis.topicKey !== topicKey) continue;
    const similarity = claimSimilarity(claim, hypothesis.claim);
    if (
      similarity >= threshold &&
      (!best || similarity > best.similarity)
    ) {
      best = { hypothesisId: hypothesis.id, similarity };
    }
  }
  return best;
}

export function claimSimilarity(a: string, b: string): number {
  return Math.max(ngramJaccard(a, b), conceptJaccard(a, b));
}

export function ngramJaccard(a: string, b: string, width = 2): number {
  const left = ngrams(normalizeClaim(a), width);
  const right = ngrams(normalizeClaim(b), width);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) {
    if (right.has(item)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

function conceptJaccard(a: string, b: string): number {
  const left = concepts(a);
  const right = concepts(b);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const concept of left) {
    if (right.has(concept)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

function concepts(value: string): Set<string> {
  const patterns: Array<[string, RegExp]> = [
    ["production_increase", /新井|投产|产量|扩产|管道升级|管道扩能/],
    ["wagon_capacity", /马车|运力|外运|运输/],
    ["storage", /储罐|储油|囤油|缓冲/],
    ["spill", /溢出|溢油|罚款/],
    ["immediate_response", /立即|立刻|同步|及时|当次/],
    ["price", /油价|高价|低价|买家|价差/],
    ["exploration", /探油|勘探|迷雾|探测/],
    ["cashflow", /现金|债务|资金|预留/],
    ["investment", /投资|回本|升级成本/],
  ];
  return new Set(
    patterns
      .filter(([, pattern]) => pattern.test(value))
      .map(([concept]) => concept),
  );
}

function normalizeClaim(value: string): string {
  return value
    .toLowerCase()
    .replace(/[0-9０-９]+(?:\.[0-9０-９]+)?/g, "#")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function ngrams(value: string, width: number): Set<string> {
  const result = new Set<string>();
  if (value.length <= width) {
    if (value) result.add(value);
    return result;
  }
  for (let i = 0; i <= value.length - width; i++) {
    result.add(value.slice(i, i + width));
  }
  return result;
}
