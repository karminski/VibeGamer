import fs from "node:fs";
import path from "node:path";
import {
  atomicWriteJson,
  MemoryAuditLog,
  snapshotHash,
  type AuditContext,
  type MemoryAuditAction,
} from "./memoryAudit.js";

export type TipStatus =
  | "candidate"
  | "experimental"
  | "active"
  | "contextual"
  | "shadow"
  | "uncertain"
  | "rejected"
  | "superseded";

export type TipPhase =
  | "opening"
  | "exploration"
  | "production"
  | "selling"
  | "any";
export type TrajectoryImpact = "local" | "global";
export type TipEvidenceQuality =
  | "shadow"
  | "passive"
  | "ab_control"
  | "ab_treatment"
  | "discriminator";

export interface TipScope {
  phase: TipPhase;
  conditions: string[];
  excludes?: string[];
}

export interface TipMetricSpec {
  name: string;
  direction: "increase" | "decrease";
  weight?: number;
}

export interface TipGuardrail {
  name: string;
  maxRegressionRatio?: number;
  minimum?: number;
}

export interface TipImpact {
  phase: TipPhase;
  resources: string[];
  actions: string[];
  metrics: string[];
  trajectoryImpact: TrajectoryImpact;
  expectedOpportunities?: number;
  estimatedRiskRatio?: number;
}

export interface TipEvidence {
  opportunityCount: number;
  executionCount: number;
  utilizationCount: number;
  positiveOutcomeCount: number;
  negativeOutcomeCount: number;
  netValueCount: number;
  netValueSum: number;
  netValueSquaredSum: number;
  netValueMean: number;
  netValueVariance: number;
  recentNetValueEwma: number;
  recentEligibleWithoutUse: number;
  evidenceQuality: TipEvidenceQuality;
  confidence: number;
  lastOpportunityGameIndex?: number;
  lastUsefulGameIndex?: number;
  lastUpdatedGameIndex?: number;
}

export interface Tip {
  id: string;
  decisionKey: string;
  status: TipStatus;
  title: string;
  tip: string;
  trigger: string;
  action: string;
  controlAction?: string;
  expectedEffect: string;
  scope: TipScope;
  primaryMetric: TipMetricSpec;
  guardrails: TipGuardrail[];
  impact: TipImpact;
  sourceGameId: string;
  sourceHypothesisId?: string;
  competitorIds: string[];
  supersededBy?: string;
  evidence: TipEvidence;
  createdAt: string;
  updatedAt: string;
}

export interface TipEvidenceDelta {
  opportunities?: number;
  executions?: number;
  utilizations?: number;
  positiveOutcomes?: number;
  negativeOutcomes?: number;
  netValues?: number[];
  eligibleWithoutUse?: number;
  quality?: TipEvidenceQuality;
  gameIndex: number;
}

export interface TipStoreFile {
  version: 1;
  tips: Tip[];
}

const QUALITY_WEIGHT: Record<TipEvidenceQuality, number> = {
  shadow: 0.2,
  passive: 0.4,
  ab_control: 0.75,
  ab_treatment: 0.85,
  discriminator: 1,
};

const MAX_EXPERIMENTAL_PER_DECISION = 2;
const MAX_SHADOW_PER_DECISION = 3;

export class TipStore {
  readonly filePath: string;
  readonly audit: MemoryAuditLog;

  constructor(memoryDir: string) {
    fs.mkdirSync(memoryDir, { recursive: true });
    this.filePath = path.join(memoryDir, "tips.json");
    this.audit = new MemoryAuditLog(memoryDir);
    if (!fs.existsSync(this.filePath)) {
      atomicWriteJson(this.filePath, { version: 1, tips: [] } satisfies TipStoreFile);
    }
    this.ensureBaselineAudit();
  }

  list(): Tip[] {
    return this.load().tips;
  }

  get(id: string): Tip | undefined {
    return this.list().find((tip) => tip.id === id);
  }

  active(): Tip[] {
    return this.list().filter(
      (tip) => tip.status === "active" || tip.status === "contextual",
    );
  }

  candidates(): Tip[] {
    return this.list().filter(
      (tip) =>
        tip.status === "candidate" ||
        tip.status === "experimental",
    );
  }

  create(
    input: Omit<
      Tip,
      "id" | "status" | "evidence" | "competitorIds" | "createdAt" | "updatedAt"
    > & {
      status?: TipStatus;
      evidence?: Partial<TipEvidence>;
      competitorIds?: string[];
    },
    context: AuditContext = {},
  ): Tip {
    const duplicate = this.findSimilar(input.decisionKey, input.tip);
    if (duplicate) {
      return this.mergeEvidence(
        duplicate.id,
        input.evidence ?? {},
        {
          ...context,
          reason: context.reason ?? `duplicate_merged:${duplicate.id}`,
        },
      )!;
    }
    const now = new Date().toISOString();
    const tip: Tip = {
      ...input,
      id: newTipId(),
      status: input.status ?? "candidate",
      competitorIds: unique(input.competitorIds ?? []),
      evidence: normalizeEvidence(input.evidence),
      createdAt: now,
      updatedAt: now,
    };
    this.enforceSlotCapacity(tip);
    this.persistEntity(undefined, tip, "created", context);
    return tip;
  }

  revise(
    id: string,
    patch: Partial<
      Pick<
        Tip,
        | "decisionKey"
        | "title"
        | "tip"
        | "trigger"
        | "action"
        | "controlAction"
        | "expectedEffect"
        | "scope"
        | "primaryMetric"
        | "guardrails"
        | "impact"
        | "competitorIds"
      >
    >,
    context: AuditContext = {},
  ): Tip | undefined {
    const current = this.get(id);
    if (!current || terminalTip(current.status)) return undefined;
    const revised: Tip = {
      ...current,
      ...patch,
      competitorIds: unique(patch.competitorIds ?? current.competitorIds),
      updatedAt: new Date().toISOString(),
    };
    this.enforceSlotCapacity(revised, id);
    this.persistEntity(current, revised, "semantic_revised", context);
    return revised;
  }

  applyEvidence(
    id: string,
    delta: TipEvidenceDelta,
    opts: { passive: boolean; context?: AuditContext },
  ): Tip | undefined {
    const current = this.get(id);
    if (!current || terminalTip(current.status)) return undefined;
    const evidence = applyTipEvidenceDelta(current.evidence, delta);
    let status = current.status;
    if (opts.passive) {
      status = passiveDemotion(status, evidence);
    }
    const updated: Tip = {
      ...current,
      status,
      evidence,
      updatedAt: new Date().toISOString(),
    };
    this.persistEntity(
      current,
      updated,
      status === current.status ? "evidence_updated" : "status_changed",
      {
        ...opts.context,
        reason:
          opts.context?.reason ??
          (status === current.status
            ? "evidence_updated"
            : `passive_demotion:${current.status}->${status}`),
      },
      {
        gameIndex: delta.gameIndex,
        delta,
        confidence: evidence.confidence,
      },
    );
    return updated;
  }

  promoteValidated(
    id: string,
    contextual: boolean,
    context: AuditContext = {},
  ): Tip | undefined {
    const current = this.get(id);
    if (!current || terminalTip(current.status)) return undefined;
    const target: TipStatus = contextual ? "contextual" : "active";
    if (target === "active") {
      for (const other of this.list()) {
        if (
          other.id !== id &&
          other.decisionKey === current.decisionKey &&
          other.status === "active"
        ) {
          this.changeStatus(other.id, "experimental", {
            ...context,
            reason: `displaced_by:${id}`,
          });
        }
      }
    }
    return this.changeStatus(id, target, {
      ...context,
      reason: context.reason ?? "validated_promotion",
    });
  }

  changeStatus(
    id: string,
    status: TipStatus,
    context: AuditContext = {},
  ): Tip | undefined {
    const current = this.get(id);
    if (!current || current.status === status) return current;
    const updated = {
      ...current,
      status,
      updatedAt: new Date().toISOString(),
    };
    this.enforceSlotCapacity(updated, id);
    this.persistEntity(current, updated, "status_changed", context);
    return updated;
  }

  supersede(
    id: string,
    replacementId: string,
    context: AuditContext = {},
  ): Tip | undefined {
    const current = this.get(id);
    const replacement = this.get(replacementId);
    if (!current || !replacement || id === replacementId) return undefined;
    const updated: Tip = {
      ...current,
      status: "superseded",
      supersededBy: replacementId,
      updatedAt: new Date().toISOString(),
    };
    this.persistEntity(current, updated, "superseded", {
      ...context,
      supersedesIds: [id],
      reason: context.reason ?? `superseded_by:${replacementId}`,
    });
    return updated;
  }

  reject(id: string, context: AuditContext = {}): Tip | undefined {
    return this.changeStatus(id, "rejected", {
      ...context,
      reason: context.reason ?? "economic_validation_negative",
    });
  }

  verifySnapshot(): { ok: boolean; hash: string; duplicateIds: string[] } {
    const file = this.load();
    const ids = new Set<string>();
    const duplicates = new Set<string>();
    for (const tip of file.tips) {
      if (ids.has(tip.id)) duplicates.add(tip.id);
      ids.add(tip.id);
    }
    return {
      ok: duplicates.size === 0,
      hash: snapshotHash(file),
      duplicateIds: [...duplicates],
    };
  }

  private mergeEvidence(
    id: string,
    incoming: Partial<TipEvidence>,
    context: AuditContext,
  ): Tip | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const netValueCount =
      current.evidence.netValueCount + finiteInt(incoming.netValueCount);
    const netValueSum =
      current.evidence.netValueSum + finite(incoming.netValueSum);
    const netValueSquaredSum =
      current.evidence.netValueSquaredSum +
      finite(incoming.netValueSquaredSum);
    const netValueMean =
      netValueCount > 0 ? netValueSum / netValueCount : 0;
    const netValueVariance =
      netValueCount > 1
        ? Math.max(
            0,
            (netValueSquaredSum -
              (netValueSum * netValueSum) / netValueCount) /
              (netValueCount - 1),
          )
        : 0;
    const updated: Tip = {
      ...current,
      evidence: normalizeEvidence({
        ...current.evidence,
        opportunityCount:
          current.evidence.opportunityCount + finiteInt(incoming.opportunityCount),
        executionCount:
          current.evidence.executionCount + finiteInt(incoming.executionCount),
        utilizationCount:
          current.evidence.utilizationCount + finiteInt(incoming.utilizationCount),
        positiveOutcomeCount:
          current.evidence.positiveOutcomeCount +
          finiteInt(incoming.positiveOutcomeCount),
        negativeOutcomeCount:
          current.evidence.negativeOutcomeCount +
          finiteInt(incoming.negativeOutcomeCount),
        netValueCount,
        netValueSum,
        netValueSquaredSum,
        netValueMean,
        netValueVariance,
        recentNetValueEwma:
          incoming.lastUpdatedGameIndex != null &&
          (current.evidence.lastUpdatedGameIndex == null ||
            incoming.lastUpdatedGameIndex >=
              current.evidence.lastUpdatedGameIndex)
            ? finite(incoming.recentNetValueEwma)
            : current.evidence.recentNetValueEwma,
        evidenceQuality: strongerQuality(
          current.evidence.evidenceQuality,
          incoming.evidenceQuality,
        ),
        lastOpportunityGameIndex: maxOptional(
          current.evidence.lastOpportunityGameIndex,
          incoming.lastOpportunityGameIndex,
        ),
        lastUsefulGameIndex: maxOptional(
          current.evidence.lastUsefulGameIndex,
          incoming.lastUsefulGameIndex,
        ),
        lastUpdatedGameIndex: maxOptional(
          current.evidence.lastUpdatedGameIndex,
          incoming.lastUpdatedGameIndex,
        ),
      }),
      updatedAt: new Date().toISOString(),
    };
    this.persistEntity(current, updated, "merged", context);
    return updated;
  }

  private findSimilar(decisionKey: string, text: string): Tip | undefined {
    return this.list().find(
      (tip) =>
        tip.decisionKey === decisionKey &&
        textSimilarity(tip.tip, text) >= 0.82 &&
        !terminalTip(tip.status),
    );
  }

  private enforceSlotCapacity(candidate: Tip, replacingId?: string): void {
    const peers = this.list().filter(
      (tip) =>
        tip.id !== replacingId &&
        tip.decisionKey === candidate.decisionKey &&
        !terminalTip(tip.status),
    );
    const activeCount =
      peers.filter((tip) => tip.status === "active").length +
      (candidate.status === "active" ? 1 : 0);
    if (activeCount > 1) {
      throw new Error(`decisionKey ${candidate.decisionKey} already has active tip`);
    }
    const experimentalCount =
      peers.filter((tip) => tip.status === "experimental").length +
      (candidate.status === "experimental" ? 1 : 0);
    if (experimentalCount > MAX_EXPERIMENTAL_PER_DECISION) {
      throw new Error(`decisionKey ${candidate.decisionKey} experimental capacity exceeded`);
    }
    const shadowCount =
      peers.filter((tip) => tip.status === "shadow").length +
      (candidate.status === "shadow" ? 1 : 0);
    if (shadowCount > MAX_SHADOW_PER_DECISION) {
      throw new Error(`decisionKey ${candidate.decisionKey} shadow capacity exceeded`);
    }
  }

  private persistEntity(
    before: Tip | undefined,
    after: Tip,
    action: MemoryAuditAction,
    context: AuditContext,
    patch?: Record<string, unknown>,
  ): void {
    const file = this.load();
    const index = file.tips.findIndex((tip) => tip.id === after.id);
    const next: TipStoreFile = {
      ...file,
      tips:
        index >= 0
          ? file.tips.map((tip, i) => (i === index ? after : tip))
          : [...file.tips, after],
    };
    this.audit.append({
      entityKind: "tip",
      entityId: after.id,
      action,
      actor: context.actor ?? "tip_store",
      reason: context.reason ?? action,
      gameId: context.gameId,
      batchId: context.batchId,
      before:
        action === "semantic_revised" ||
        action === "status_changed" ||
        action === "superseded"
          ? before
          : undefined,
      after:
        action === "created" ||
        action === "semantic_revised" ||
        action === "status_changed" ||
        action === "superseded" ||
        action === "merged"
          ? after
          : undefined,
      patch,
      supersedesIds: context.supersedesIds,
      snapshotHash: snapshotHash(next),
    });
    atomicWriteJson(this.filePath, next);
  }

  private load(): TipStoreFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as TipStoreFile;
      return {
        version: 1,
        tips: Array.isArray(parsed.tips)
          ? parsed.tips.map((tip) => ({
              ...tip,
              evidence: normalizeEvidence(tip.evidence),
            }))
          : [],
      };
    } catch {
      return { version: 1, tips: [] };
    }
  }

  private ensureBaselineAudit(): void {
    const tips = this.load().tips;
    if (tips.length === 0) return;
    const auditedIds = new Set(
      this.audit
        .read()
        .filter((event) => event.entityKind === "tip")
        .map((event) => event.entityId),
    );
    for (const tip of tips) {
      if (auditedIds.has(tip.id)) continue;
      this.audit.append({
        entityKind: "tip",
        entityId: tip.id,
        action: "snapshot_imported",
        actor: "tip_store_boot",
        reason: "existing_snapshot_baseline",
        after: tip,
        snapshotHash: snapshotHash(this.load()),
      });
    }
  }
}

export function emptyTipEvidence(): TipEvidence {
  return normalizeEvidence({});
}

export function computeTipConfidence(evidence: TipEvidence): number {
  const outcomes = evidence.positiveOutcomeCount + evidence.negativeOutcomeCount;
  const positivePosterior = (evidence.positiveOutcomeCount + 1) / (outcomes + 2);
  const coverage = Math.min(1, Math.log2(evidence.opportunityCount + 1) / 4);
  const valueSignal =
    evidence.netValueCount > 0
      ? 1 / (1 + Math.exp(-evidence.recentNetValueEwma / 100))
      : 0.5;
  const recencyPenalty = Math.pow(0.9, evidence.recentEligibleWithoutUse);
  return clamp01(
    positivePosterior *
      coverage *
      valueSignal *
      QUALITY_WEIGHT[evidence.evidenceQuality] *
      recencyPenalty,
  );
}

export function applyTipEvidenceDelta(
  previous: TipEvidence,
  delta: TipEvidenceDelta,
): TipEvidence {
  const values = (delta.netValues ?? []).filter(Number.isFinite);
  const count = previous.netValueCount + values.length;
  const sum = previous.netValueSum + values.reduce((a, b) => a + b, 0);
  const sumSquares =
    previous.netValueSquaredSum + values.reduce((a, b) => a + b * b, 0);
  const mean = count > 0 ? sum / count : 0;
  const variance =
    count > 1 ? Math.max(0, (sumSquares - (sum * sum) / count) / (count - 1)) : 0;
  let ewma = previous.recentNetValueEwma;
  for (const value of values) ewma = previous.netValueCount === 0 ? value : 0.3 * value + 0.7 * ewma;
  return normalizeEvidence({
    ...previous,
    opportunityCount: previous.opportunityCount + finiteInt(delta.opportunities),
    executionCount: previous.executionCount + finiteInt(delta.executions),
    utilizationCount: previous.utilizationCount + finiteInt(delta.utilizations),
    positiveOutcomeCount:
      previous.positiveOutcomeCount + finiteInt(delta.positiveOutcomes),
    negativeOutcomeCount:
      previous.negativeOutcomeCount + finiteInt(delta.negativeOutcomes),
    netValueCount: count,
    netValueSum: sum,
    netValueSquaredSum: sumSquares,
    netValueMean: mean,
    netValueVariance: variance,
    recentNetValueEwma: ewma,
    recentEligibleWithoutUse:
      values.some((value) => value > 0) || finiteInt(delta.utilizations) > 0
        ? 0
        : previous.recentEligibleWithoutUse +
          finiteInt(delta.eligibleWithoutUse),
    evidenceQuality: strongerQuality(previous.evidenceQuality, delta.quality),
    lastOpportunityGameIndex:
      finiteInt(delta.opportunities) > 0
        ? delta.gameIndex
        : previous.lastOpportunityGameIndex,
    lastUsefulGameIndex:
      values.some((value) => value > 0) || finiteInt(delta.positiveOutcomes) > 0
        ? delta.gameIndex
        : previous.lastUsefulGameIndex,
    lastUpdatedGameIndex: delta.gameIndex,
  });
}

function normalizeEvidence(input: Partial<TipEvidence> | undefined): TipEvidence {
  const evidence: TipEvidence = {
    opportunityCount: finiteInt(input?.opportunityCount),
    executionCount: finiteInt(input?.executionCount),
    utilizationCount: finiteInt(input?.utilizationCount),
    positiveOutcomeCount: finiteInt(input?.positiveOutcomeCount),
    negativeOutcomeCount: finiteInt(input?.negativeOutcomeCount),
    netValueCount: finiteInt(input?.netValueCount),
    netValueSum: finite(input?.netValueSum),
    netValueSquaredSum: finite(input?.netValueSquaredSum),
    netValueMean: finite(input?.netValueMean),
    netValueVariance: Math.max(0, finite(input?.netValueVariance)),
    recentNetValueEwma: finite(input?.recentNetValueEwma),
    recentEligibleWithoutUse: finiteInt(input?.recentEligibleWithoutUse),
    evidenceQuality: input?.evidenceQuality ?? "shadow",
    confidence: 0,
    lastOpportunityGameIndex: input?.lastOpportunityGameIndex,
    lastUsefulGameIndex: input?.lastUsefulGameIndex,
    lastUpdatedGameIndex: input?.lastUpdatedGameIndex,
  };
  evidence.confidence = computeTipConfidence(evidence);
  return evidence;
}

function passiveDemotion(status: TipStatus, evidence: TipEvidence): TipStatus {
  const stale = evidence.recentEligibleWithoutUse >= 6;
  const negativeRecent =
    evidence.netValueCount >= 3 && evidence.recentNetValueEwma < 0;
  if (status === "active" && (stale || negativeRecent)) return "experimental";
  if (
    (status === "experimental" || status === "contextual") &&
    evidence.recentEligibleWithoutUse >= 10 &&
    evidence.confidence < 0.2
  ) {
    return "shadow";
  }
  return status;
}

function strongerQuality(
  a: TipEvidenceQuality,
  b: TipEvidenceQuality | undefined,
): TipEvidenceQuality {
  if (!b) return a;
  return QUALITY_WEIGHT[b] > QUALITY_WEIGHT[a] ? b : a;
}

function terminalTip(status: TipStatus): boolean {
  return status === "rejected" || status === "superseded";
}

function textSimilarity(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap += 1;
  return overlap / (left.size + right.size - overlap);
}

function tokens(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const out = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    out.add(normalized.slice(i, i + 2));
  }
  return out;
}

function newTipId(): string {
  return `t_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteInt(value: unknown): number {
  return Math.max(0, Math.floor(finite(value)));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function maxOptional(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  if (left == null) return right;
  if (right == null) return left;
  return Math.max(left, right);
}
