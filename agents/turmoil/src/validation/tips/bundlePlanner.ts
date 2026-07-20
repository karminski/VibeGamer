import type { Tip } from "../../memory/tipStore.js";

export type TipRunRole = "control" | "treatment" | "discriminator";
export type TipBatchStatus =
  | "planned"
  | "run_a_complete"
  | "run_b_complete"
  | "run_c_planned"
  | "complete"
  | "uncertain";

export interface TipBundleMember {
  tipId: string;
  decisionKey: string;
  trajectoryImpact: "local" | "global";
  estimatedRiskRatio: number;
}

export interface TipBundleRun {
  run: "A" | "B" | "C";
  role: TipRunRole;
  seed: string;
  enabledTipIds: string[];
  purpose: string;
  completedGameId?: string;
  profit?: number | null;
}

export interface TipValidationManifest {
  version: 1;
  batchId: string;
  createdAt: string;
  updatedAt: string;
  status: TipBatchStatus;
  seed: string;
  riskBudgetRatio: number;
  estimatedRiskRatio: number;
  minimumCashGuardrail: number;
  deadlockGuardrail: true;
  members: TipBundleMember[];
  conflicts: Array<[string, string]>;
  runs: TipBundleRun[];
  decision?: "positive" | "negative" | "uncertain";
  decisionReason?: string;
}

export interface BundlePlanOptions {
  seed: string;
  riskBudgetRatio?: number;
  minimumCashGuardrail?: number;
  minLocalTips?: number;
  maxLocalTips?: number;
}

export function buildTipConflictGraph(tips: Tip[]): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const tip of tips) graph.set(tip.id, new Set());
  for (let i = 0; i < tips.length; i += 1) {
    for (let j = i + 1; j < tips.length; j += 1) {
      const left = tips[i]!;
      const right = tips[j]!;
      if (!tipsConflict(left, right)) continue;
      graph.get(left.id)!.add(right.id);
      graph.get(right.id)!.add(left.id);
    }
  }
  return graph;
}

export function planTipValidationBundle(
  candidates: Tip[],
  options: BundlePlanOptions,
): TipValidationManifest | null {
  const eligible = candidates
    .filter(
      (tip) =>
        tip.status === "candidate" ||
        tip.status === "experimental" ||
        tip.status === "shadow" ||
        tip.status === "uncertain",
    )
    .sort((a, b) => informationScore(b) - informationScore(a));
  if (eligible.length === 0) return null;
  const graph = buildTipConflictGraph(eligible);
  const budget = clamp(options.riskBudgetRatio ?? 0.1, 0, 0.5);
  const minLocal = Math.max(1, Math.min(6, options.minLocalTips ?? 1));
  const maxLocal = Math.max(1, Math.min(6, options.maxLocalTips ?? 6));
  const selected: Tip[] = [];
  let risk = 0;
  let globalCount = 0;
  let localCount = 0;

  for (const tip of eligible) {
    const isGlobal = tip.impact.trajectoryImpact === "global";
    if (isGlobal && globalCount >= 1) continue;
    if (!isGlobal && localCount >= maxLocal) continue;
    if (selected.some((chosen) => graph.get(tip.id)?.has(chosen.id))) continue;
    const tipRisk = clamp(tip.impact.estimatedRiskRatio ?? 0.02, 0, 1);
    if (risk + tipRisk > budget) continue;
    selected.push(tip);
    risk += tipRisk;
    if (isGlobal) globalCount += 1;
    else localCount += 1;
  }
  if (selected.length === 0 || localCount < minLocal) return null;

  const now = new Date().toISOString();
  const batchId = `tv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  return {
    version: 1,
    batchId,
    createdAt: now,
    updatedAt: now,
    status: "planned",
    seed: options.seed,
    riskBudgetRatio: budget,
    estimatedRiskRatio: risk,
    minimumCashGuardrail: options.minimumCashGuardrail ?? 100,
    deadlockGuardrail: true,
    members: selected.map((tip) => ({
      tipId: tip.id,
      decisionKey: tip.decisionKey,
      trajectoryImpact: tip.impact.trajectoryImpact,
      estimatedRiskRatio: clamp(tip.impact.estimatedRiskRatio ?? 0.02, 0, 1),
    })),
    conflicts: selected.flatMap((left, index) =>
      selected
        .slice(index + 1)
        .filter((right) => graph.get(left.id)?.has(right.id))
        .map((right) => [left.id, right.id] as [string, string]),
    ),
    runs: [
      {
        run: "A",
        role: "control",
        seed: options.seed,
        enabledTipIds: [],
        purpose: "Same-seed control without experimental tips.",
      },
      {
        run: "B",
        role: "treatment",
        seed: options.seed,
        enabledTipIds: selected.map((tip) => tip.id),
        purpose: "Same-seed treatment with compatible tip bundle.",
      },
    ],
  };
}

export function updateManifestRun(
  manifest: TipValidationManifest,
  run: "A" | "B" | "C",
  result: { gameId: string; profit: number | null },
): TipValidationManifest {
  const runs = manifest.runs.map((entry) =>
    entry.run === run
      ? {
          ...entry,
          completedGameId: result.gameId,
          profit: result.profit,
        }
      : entry,
  );
  const status: TipBatchStatus =
    run === "A"
      ? "run_a_complete"
      : run === "B"
        ? "run_b_complete"
        : "complete";
  return { ...manifest, runs, status, updatedAt: new Date().toISOString() };
}

export function planAdaptiveRunC(
  manifest: TipValidationManifest,
  evidence: {
    treatmentDelta: number | null;
    guardrailBreached: boolean;
    confounded: boolean;
    ambiguousTipIds?: string[];
  },
): TipValidationManifest {
  if (manifest.runs.some((run) => run.run === "C")) return manifest;
  if (
    evidence.treatmentDelta != null &&
    !evidence.guardrailBreached &&
    !evidence.confounded &&
    Math.abs(evidence.treatmentDelta) >= 50
  ) {
    return {
      ...manifest,
      status: "complete",
      decision: evidence.treatmentDelta > 0 ? "positive" : "negative",
      decisionReason: "clear_same_seed_delta",
      updatedAt: new Date().toISOString(),
    };
  }

  const ambiguous = new Set(
    evidence.ambiguousTipIds?.length
      ? evidence.ambiguousTipIds
      : manifest.members.map((member) => member.tipId),
  );
  const global = manifest.members.find(
    (member) =>
      member.trajectoryImpact === "global" && ambiguous.has(member.tipId),
  );
  const enabledTipIds = global
    ? [global.tipId]
    : manifest.members
        .filter((member) => ambiguous.has(member.tipId))
        .slice(0, Math.max(1, Math.ceil(ambiguous.size / 2)))
        .map((member) => member.tipId);
  return {
    ...manifest,
    status: "run_c_planned",
    updatedAt: new Date().toISOString(),
    runs: [
      ...manifest.runs,
      {
        run: "C",
        role: "discriminator",
        seed: manifest.seed,
        enabledTipIds,
        purpose: global
          ? "Isolate the global trajectory tip."
          : "Discriminate the ambiguous compatible subset.",
      },
    ],
  };
}

export function settleAfterRunC(
  manifest: TipValidationManifest,
  evidence: { discriminatorDelta: number | null; guardrailBreached: boolean },
): TipValidationManifest {
  const clear =
    evidence.discriminatorDelta != null &&
    Math.abs(evidence.discriminatorDelta) >= 50;
  return {
    ...manifest,
    status: clear ? "complete" : "uncertain",
    decision: clear
      ? evidence.guardrailBreached || evidence.discriminatorDelta! < 0
        ? "negative"
        : "positive"
      : "uncertain",
    decisionReason: clear ? "run_c_discriminator" : "three_run_limit_unclear",
    updatedAt: new Date().toISOString(),
  };
}

function tipsConflict(left: Tip, right: Tip): boolean {
  if (left.decisionKey === right.decisionKey) return true;
  if (
    left.impact.trajectoryImpact === "global" &&
    right.impact.trajectoryImpact === "global"
  ) {
    return true;
  }
  if (
    left.impact.phase !== "any" &&
    right.impact.phase !== "any" &&
    left.impact.phase !== right.impact.phase
  ) {
    return false;
  }
  return (
    hardResourceConflict(left.impact.resources, right.impact.resources) ||
    intersects(left.impact.actions, right.impact.actions) ||
    contradicts(left, right)
  );
}

function hardResourceConflict(left: string[], right: string[]): boolean {
  const shared = left.filter((resource) => right.includes(resource));
  return shared.some(
    (resource) =>
      resource !== "cash" &&
      resource !== "time" &&
      resource !== "attention" &&
      resource !== "profit",
  );
}

function contradicts(left: Tip, right: Tip): boolean {
  const leftAction = `${left.action} ${left.controlAction ?? ""}`.toLowerCase();
  const rightAction = `${right.action} ${right.controlAction ?? ""}`.toLowerCase();
  return (
    (leftAction.includes("avoid") && rightAction.includes("buy")) ||
    (rightAction.includes("avoid") && leftAction.includes("buy"))
  );
}

function informationScore(tip: Tip): number {
  const uncertainty = 1 - tip.evidence.confidence;
  const opportunities = Math.log2(tip.evidence.opportunityCount + 2);
  const risk = clamp(tip.impact.estimatedRiskRatio ?? 0.02, 0.005, 1);
  return (uncertainty * opportunities) / risk;
}

function intersects(left: string[], right: string[]): boolean {
  const set = new Set(left);
  return right.some((value) => set.has(value));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
