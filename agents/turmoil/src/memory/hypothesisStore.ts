import fs from "node:fs";
import path from "node:path";
import {
  atomicWriteJson,
  MemoryAuditLog,
  snapshotHash,
  type MemoryAuditAction,
} from "./memoryAudit.js";

export type HypothesisStatus =
  | "candidate"
  | "backlog"
  | "validating"
  | "provisionally_validated"
  | "validated"
  | "rejected"
  | "inconclusive"
  | "abandoned";

export type TopicKey =
  | "logistics_capacity"
  | "pricing_timing"
  | "exploration_coverage"
  | "investment_gate"
  | "cashflow_safety"
  | "pipe_efficiency"
  | "other";
export type OutcomeClass =
  | "pending"
  | "provisional_positive"
  | "positive"
  | "negative"
  | "confounded"
  | "noncompliant"
  | "no_headroom"
  | "infra_failure";
export type NextAction =
  | "accept"
  | "retry_same"
  | "await_retry_review"
  | "await_validate"
  | "confirm_cross_seed"
  | "switch_seed"
  | "revise"
  | "switch_topic"
  | "archive";

export type ValidationTrigger =
  | "capacity_increased"
  | "spill_risk"
  | "price_spread";
export type ComplianceCheck =
  | "logistics_response"
  | "assign_higher_price";
export type ValidationMetric =
  | "profit"
  | "spillageFine"
  | "income"
  | "spendings"
  | "oilDepletedBonus"
  | "allOilSoldBonus";

interface BaseValidationSpec {
  primaryMetric: {
    name: ValidationMetric;
    direction: "increase" | "decrease";
  };
  guardrail?: {
    name: "profit";
    maxRegressionRatio: number;
  };
}

export interface LogisticsValidationSpec extends BaseValidationSpec {
  category: "logistics_capacity";
  triggers: Array<"capacity_increased" | "spill_risk">;
  complianceChecks: ["logistics_response"];
}

export interface PricingValidationSpec extends BaseValidationSpec {
  category: "pricing_timing";
  triggers: ["price_spread"];
  complianceChecks: ["assign_higher_price"];
  minPriceSpread: number;
}

export type ValidationSpec = LogisticsValidationSpec | PricingValidationSpec;

export function isSupportedValidationSpec(value: unknown): value is ValidationSpec {
  if (!value || typeof value !== "object") return false;
  const spec = value as Record<string, unknown>;
  const logistics =
    spec.category === "logistics_capacity" &&
    Array.isArray(spec.triggers) &&
    spec.triggers.length > 0 &&
    spec.triggers.every(
      (item) => item === "capacity_increased" || item === "spill_risk",
    ) &&
    Array.isArray(spec.complianceChecks) &&
    spec.complianceChecks.length === 1 &&
    spec.complianceChecks[0] === "logistics_response";
  const pricing =
    spec.category === "pricing_timing" &&
    Array.isArray(spec.triggers) &&
    spec.triggers.length === 1 &&
    spec.triggers[0] === "price_spread" &&
    Array.isArray(spec.complianceChecks) &&
    spec.complianceChecks.length === 1 &&
    spec.complianceChecks[0] === "assign_higher_price" &&
    typeof spec.minPriceSpread === "number" &&
    spec.minPriceSpread > 0;
  if (!logistics && !pricing) return false;
  const metric = spec.primaryMetric as Record<string, unknown> | undefined;
  if (
    !metric ||
    !VALIDATION_METRICS.has(String(metric.name) as ValidationMetric) ||
    (metric.direction !== "increase" && metric.direction !== "decrease")
  ) {
    return false;
  }
  if (
    (logistics &&
      (metric.name !== "spillageFine" || metric.direction !== "decrease")) ||
    (pricing && (metric.name !== "income" || metric.direction !== "increase"))
  ) {
    return false;
  }
  const guardrail = spec.guardrail as Record<string, unknown> | undefined;
  return (
    !guardrail ||
    (guardrail.name === "profit" &&
      typeof guardrail.maxRegressionRatio === "number" &&
      guardrail.maxRegressionRatio >= 0 &&
      guardrail.maxRegressionRatio <= 1)
  );
}

const VALIDATION_METRICS = new Set<ValidationMetric>([
  "profit",
  "spillageFine",
  "income",
  "spendings",
  "oilDepletedBonus",
  "allOilSoldBonus",
]);

export interface ValidationAttribution {
  baseline: Partial<Record<ValidationMetric, number | null>>;
  retest: Partial<Record<ValidationMetric, number | null>>;
  deltas: Partial<Record<ValidationMetric, number | null>>;
}

export interface ValidationCompliance {
  pass: boolean | null;
  reason: string;
  violations: string[];
  triggerCount: number;
  resolvedTriggerCount: number;
}

export interface HypothesisValidation {
  seed: string;
  baselineProfit: number;
  retestProfit: number | null;
  delta: number | null;
  decision: "accepted" | "rejected" | "inconclusive" | "abandoned" | null;
  compliance?: ValidationCompliance;
  attribution?: ValidationAttribution;
  confounded?: boolean;
  reason?: string;
  violations?: string[];
}

export interface HypothesisAntiCheat {
  verdict: "pass" | "fail";
  reasons: string[];
  at: string;
}

export interface ExperimentEvidence {
  baselineMetrics?: Partial<Record<ValidationMetric, number | null>>;
  retestMetrics?: Partial<Record<ValidationMetric, number | null>>;
  deltas?: Partial<Record<ValidationMetric, number | null>>;
  compliance?: ValidationCompliance;
  confounded?: boolean;
  violations?: string[];
  infraReason?: string;
  seedReconstructed?: boolean;
  baselineTrajectory?: unknown;
  retestTrajectory?: unknown;
  sameSeed?: {
    seed: string;
    attribution?: ValidationAttribution;
    compliance?: ValidationCompliance;
    trajectory?: unknown;
  };
  /** Selection seeds that contributed evidence toward playbook promotion. */
  selectionSeeds?: string[];
  crossSeed?: {
    sourceSeed: string;
    confirmSeed?: string;
    compliance?: ValidationCompliance;
    trajectory?: unknown;
    reason?: string;
  };
  retryDecision?: {
    action: "retry_same" | "switch_seed" | "revise" | "archive";
    reasonCode: string;
    reason: string;
    expectedInformationGain: "high" | "medium" | "low";
    at: string;
  };
}

export type ValidationAttemptKind = "initial" | "policy_retry";

/**
 * WAL-style in-flight validate intent. Present while a same-seed validate
 * game is running; formal counters are charged only on commit.
 */
export interface ActiveValidationAttempt {
  attemptId: string;
  kind: ValidationAttemptKind;
  startedAt: string;
}

export interface HypothesisExperiment {
  outcomeClass: OutcomeClass;
  nextAction: NextAction;
  evidence: ExperimentEvidence;
  lessons: string[];
  policyRetryCount: number;
  maxPolicyRetries: number;
  infraRetryCount: number;
  maxInfraRetries: number;
  crossSeedAttemptCount: number;
  maxCrossSeedAttempts: number;
  /** Lifetime committed same-seed validate attempts (not reset by revise). */
  validateAttemptCount: number;
  maxValidateAttempts: number;
  /** In-flight validate intent; does not count toward the lifetime budget. */
  activeValidationAttempt?: ActiveValidationAttempt | null;
  /** Last attemptId that successfully charged counters (commit idempotency). */
  lastCommittedAttemptId?: string | null;
  /** Legacy v3 aliases retained only for migration/report compatibility. */
  retryCount?: number;
  maxRetries?: number;
}

export function reservedValidateAttempts(experiment: HypothesisExperiment): number {
  const committed = Math.max(0, experiment.validateAttemptCount);
  const inflight = experiment.activeValidationAttempt ? 1 : 0;
  return committed + inflight;
}

export function newValidationAttemptId(): string {
  return (
    `va_${Date.now().toString(36)}_` +
    `${Math.random().toString(36).slice(2, 8)}`
  );
}

export interface Hypothesis {
  id: string;
  status: HypothesisStatus;
  claim: string;
  rationale: string;
  constraints: string;
  sourceGameId: string;
  /** 1-based session game index when this memory was created. */
  bornAtGameIndex: number;
  /** Explore game index that produced/last-reviewed this candidate batch. */
  reviewGameIndex: number;
  /** Rank within a review batch (0-based). */
  reviewBatchRank: number;
  /** How many session games this memory has participated in. */
  gameCount: number;
  /** Most recent session game index that touched this memory. */
  lastGameIndex: number;
  createdAt: string;
  updatedAt: string;
  topicKey: TopicKey;
  experiment: HypothesisExperiment;
  validation: HypothesisValidation;
  validationSpec?: ValidationSpec;
  antiCheat?: HypothesisAntiCheat;
}

export interface HypothesisStoreFile {
  version: 4;
  hypotheses: Hypothesis[];
}

function emptyStore(): HypothesisStoreFile {
  return { version: 4, hypotheses: [] };
}

export class HypothesisStore {
  readonly filePath: string;
  readonly audit: MemoryAuditLog;

  constructor(memoryDir: string) {
    fs.mkdirSync(memoryDir, { recursive: true });
    this.filePath = path.join(memoryDir, "hypotheses.json");
    this.audit = new MemoryAuditLog(memoryDir);
    if (!fs.existsSync(this.filePath)) {
      this.save(emptyStore());
    }
    this.ensureBaselineAudit();
  }

  load(): HypothesisStoreFile {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: number;
        hypotheses?: Hypothesis[];
      };
      if (!parsed.hypotheses || !Array.isArray(parsed.hypotheses)) {
        return emptyStore();
      }
      return {
        version: 4,
        hypotheses: parsed.hypotheses.map(normalizeHypothesis),
      };
    } catch {
      return emptyStore();
    }
  }

  save(store: HypothesisStoreFile): void {
    atomicWriteJson(this.filePath, store);
  }

  list(): Hypothesis[] {
    return this.load().hypotheses;
  }

  get(id: string): Hypothesis | undefined {
    return this.list().find((h) => h.id === id);
  }

  upsert(h: Hypothesis): void {
    const store = this.load();
    const idx = store.hypotheses.findIndex((x) => x.id === h.id);
    const before = idx >= 0 ? store.hypotheses[idx] : undefined;
    if (idx >= 0) {
      store.hypotheses[idx] = h;
    } else {
      store.hypotheses.push(h);
    }
    const action = hypothesisAuditAction(before, h);
    this.audit.append({
      entityKind: "hypothesis",
      entityId: h.id,
      action,
      actor: "hypothesis_store",
      reason: action,
      before:
        action === "semantic_revised" || action === "status_changed"
          ? before
          : undefined,
      after: h,
      snapshotHash: snapshotHash(store),
    });
    this.save(store);
  }

  validated(): Hypothesis[] {
    return this.list().filter((h) => h.status === "validated");
  }

  validating(): Hypothesis | undefined {
    return this.list().find((h) => h.status === "validating");
  }

  createCandidate(input: {
    claim: string;
    rationale: string;
    constraints: string;
    sourceGameId: string;
    bornAtGameIndex: number;
    reviewGameIndex?: number;
    reviewBatchRank?: number;
    seed: string;
    baselineProfit: number;
    topicKey: TopicKey;
    validationSpec?: ValidationSpec;
    lessons?: string[];
  }): Hypothesis {
    const now = new Date().toISOString();
    const id =
      `h_${now.slice(0, 10).replace(/-/g, "")}_` +
      `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const bornAtGameIndex = Math.max(1, Math.floor(input.bornAtGameIndex));
    const reviewGameIndex = Math.max(
      1,
      Math.floor(input.reviewGameIndex ?? bornAtGameIndex),
    );
    const reviewBatchRank = Math.max(0, Math.floor(input.reviewBatchRank ?? 0));
    const h: Hypothesis = {
      id,
      status: input.validationSpec ? "candidate" : "backlog",
      claim: input.claim.trim(),
      rationale: input.rationale.trim(),
      constraints: input.constraints.trim(),
      sourceGameId: input.sourceGameId,
      bornAtGameIndex,
      reviewGameIndex,
      reviewBatchRank,
      gameCount: 1,
      lastGameIndex: bornAtGameIndex,
      createdAt: now,
      updatedAt: now,
      topicKey: input.topicKey,
      experiment: {
        outcomeClass: "pending",
        nextAction: "archive",
        evidence: {},
        lessons: input.lessons ?? [],
        policyRetryCount: 0,
        maxPolicyRetries: 1,
        infraRetryCount: 0,
        maxInfraRetries: 1,
        crossSeedAttemptCount: 0,
        maxCrossSeedAttempts: 2,
        validateAttemptCount: 0,
        maxValidateAttempts: 2,
      },
      validationSpec: input.validationSpec,
      validation: {
        seed: input.seed,
        baselineProfit: input.baselineProfit,
        retestProfit: null,
        delta: null,
        decision: null,
      },
    };
    this.upsert(h);
    return h;
  }

  /** Count a session game that used this memory (validate / retry / cross-seed). */
  recordGameTouch(id: string, gameIndex: number): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    const index = Math.max(1, Math.floor(gameIndex));
    if (h.lastGameIndex === index) return h;
    h.gameCount += 1;
    h.lastGameIndex = index;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markValidating(id: string): Hypothesis | undefined {
    return this.beginValidateAttempt(id, { kind: "initial" });
  }

  /**
   * Start a same-seed validate attempt (WAL intent only).
   * Does not increment validateAttemptCount / policyRetryCount — those are
   * charged by commitValidationAttempt after the game finishes.
   */
  beginValidateAttempt(
    id: string,
    opts?: { kind?: ValidationAttemptKind; attemptId?: string },
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h || !h.validationSpec) return undefined;
    const kind: ValidationAttemptKind = opts?.kind ?? "initial";
    const active = h.experiment.activeValidationAttempt;
    if (active) {
      // Idempotent resume of the same in-flight attempt.
      if (active.kind === kind) {
        h.status = "validating";
        h.updatedAt = new Date().toISOString();
        this.upsert(h);
        return h;
      }
      return undefined;
    }
    if (
      reservedValidateAttempts(h.experiment) >= h.experiment.maxValidateAttempts
    ) {
      return undefined;
    }
    if (kind === "policy_retry") {
      if (
        h.experiment.nextAction !== "retry_same" ||
        h.experiment.policyRetryCount >= h.experiment.maxPolicyRetries
      ) {
        return undefined;
      }
    } else if (
      !(
        (h.status === "candidate" &&
          h.experiment.nextAction === "await_validate") ||
        // Tests / legacy helpers may begin without the queue flag.
        h.status === "candidate"
      )
    ) {
      return undefined;
    }

    h.experiment.activeValidationAttempt = {
      attemptId: opts?.attemptId?.trim() || newValidationAttemptId(),
      kind,
      startedAt: new Date().toISOString(),
    };
    h.status = "validating";
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  /**
   * Charge formal counters for a finished validate attempt and clear the
   * in-flight intent. Idempotent on attemptId.
   */
  commitValidationAttempt(
    id: string,
    attemptId?: string,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    const active = h.experiment.activeValidationAttempt;
    const targetId = attemptId?.trim() || active?.attemptId;
    if (!targetId) return h;
    if (h.experiment.lastCommittedAttemptId === targetId) {
      if (active?.attemptId === targetId) {
        h.experiment.activeValidationAttempt = null;
        h.updatedAt = new Date().toISOString();
        this.upsert(h);
      }
      return h;
    }
    if (active && active.attemptId !== targetId) {
      return undefined;
    }
    if (!active) {
      // Legacy / incomplete recovery may commit without an active intent when
      // reconstructing from games.jsonl — only allow when explicitly targeted.
      if (!attemptId?.trim()) return h;
    }

    if (
      h.experiment.validateAttemptCount < h.experiment.maxValidateAttempts
    ) {
      h.experiment.validateAttemptCount += 1;
    }
    const kind = active?.kind ?? "initial";
    if (
      kind === "policy_retry" &&
      h.experiment.policyRetryCount < h.experiment.maxPolicyRetries
    ) {
      h.experiment.policyRetryCount += 1;
    }
    h.experiment.lastCommittedAttemptId = targetId;
    h.experiment.activeValidationAttempt = null;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  /**
   * Drop an unfinished validate intent without charging counters and put the
   * hypothesis back on the appropriate queue.
   */
  requeueValidationAttempt(
    id: string,
    reason = "validation_attempt_aborted",
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    const active = h.experiment.activeValidationAttempt;
    if (!active) {
      if (h.status === "validating") {
        // Legacy stranded validating with no WAL intent.
        return this.requeueLegacyValidating(h, reason);
      }
      return h;
    }

    const kind = active.kind;
    h.experiment.activeValidationAttempt = null;
    if (kind === "policy_retry") {
      h.status = "inconclusive";
      h.experiment.nextAction = "retry_same";
    } else {
      h.status = "candidate";
      h.experiment.nextAction = "await_validate";
      h.experiment.outcomeClass = "pending";
    }
    h.experiment.lessons = [
      ...h.experiment.lessons,
      reason,
    ].slice(-12);
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  /**
   * Rebuild committed validate/policy counts from completed validate games and
   * requeue a stranded `status=validating` hypothesis that has no WAL intent.
   */
  repairLegacyValidating(
    id: string,
    games: Array<{
      mode?: string;
      gameId?: string;
      activeCandidateId?: string | null;
    }>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h || h.status !== "validating") return undefined;
    if (h.experiment.activeValidationAttempt) {
      return this.requeueValidationAttempt(id, "validation_attempt_requeued");
    }

    const validateGames = games.filter(
      (g) => g.mode === "validate" && g.activeCandidateId === id,
    );
    const completed = validateGames.length;
    const policyRetries = validateGames.filter((g) =>
      typeof g.gameId === "string"
        ? g.gameId.startsWith("validate_retry_")
        : false,
    ).length;

    h.experiment.validateAttemptCount = Math.min(
      h.experiment.maxValidateAttempts,
      Math.max(0, completed),
    );
    h.experiment.policyRetryCount = Math.min(
      h.experiment.maxPolicyRetries,
      Math.max(0, policyRetries),
    );
    h.experiment.activeValidationAttempt = null;
    return this.requeueLegacyValidating(
      h,
      "legacy_validating_repaired_from_games",
    );
  }

  private requeueLegacyValidating(
    h: Hypothesis,
    reason: string,
  ): Hypothesis {
    const canRetry =
      h.experiment.validateAttemptCount < h.experiment.maxValidateAttempts &&
      h.experiment.policyRetryCount < h.experiment.maxPolicyRetries &&
      (h.experiment.nextAction === "retry_same" ||
        h.experiment.outcomeClass === "noncompliant" ||
        h.experiment.outcomeClass === "confounded");
    const canInitial =
      h.experiment.validateAttemptCount < h.experiment.maxValidateAttempts &&
      h.experiment.validateAttemptCount === 0;

    if (canInitial) {
      h.status = "candidate";
      h.experiment.nextAction = "await_validate";
      h.experiment.outcomeClass = "pending";
    } else if (canRetry) {
      h.status = "inconclusive";
      h.experiment.nextAction = "retry_same";
    } else if (
      h.experiment.validateAttemptCount < h.experiment.maxValidateAttempts &&
      Boolean(h.validationSpec)
    ) {
      // Has completed at least one validate but still has lifetime room.
      h.status = "inconclusive";
      h.experiment.nextAction = "await_retry_review";
    } else {
      h.status = "inconclusive";
      h.experiment.nextAction = "archive";
    }
    h.experiment.lessons = [...h.experiment.lessons, reason].slice(-12);
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  lifetimeValidateRemaining(id: string): number {
    const h = this.get(id);
    if (!h) return 0;
    return Math.max(
      0,
      h.experiment.maxValidateAttempts -
        reservedValidateAttempts(h.experiment),
    );
  }

  /**
   * Persist explore baseline snapshot and enqueue first same-seed validate.
   */
  queueInitialValidation(
    id: string,
    baseline: {
      baselineMetrics?: ExperimentEvidence["baselineMetrics"];
      baselineTrajectory?: unknown;
    },
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h || !h.validationSpec || h.status !== "candidate") return undefined;
    if (
      reservedValidateAttempts(h.experiment) >= h.experiment.maxValidateAttempts
    ) {
      return undefined;
    }
    h.experiment.evidence = {
      ...h.experiment.evidence,
      baselineMetrics:
        baseline.baselineMetrics ?? h.experiment.evidence.baselineMetrics,
      baselineTrajectory:
        baseline.baselineTrajectory ??
        h.experiment.evidence.baselineTrajectory,
    };
    h.experiment.nextAction = "await_validate";
    h.experiment.outcomeClass = "pending";
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markBacklog(id: string, reason: string): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.status = "backlog";
    h.experiment.nextAction = "archive";
    h.experiment.lessons = [...h.experiment.lessons, reason];
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  setExperiment(
    id: string,
    experiment: HypothesisExperiment,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.experiment = experiment;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  /**
   * Arm an authorized same-seed policy retry without charging counters.
   * Counters are committed when the retry validate game finishes.
   */
  schedulePolicyRetry(id: string): Hypothesis | undefined {
    const h = this.get(id);
    if (
      !h ||
      !h.validationSpec ||
      h.experiment.nextAction !== "retry_same" ||
      h.experiment.policyRetryCount >= h.experiment.maxPolicyRetries ||
      reservedValidateAttempts(h.experiment) >=
        h.experiment.maxValidateAttempts
    ) {
      return undefined;
    }
    h.status = "candidate";
    h.validation.decision = null;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  scheduleInfraRetry(id: string): Hypothesis | undefined {
    const h = this.get(id);
    if (!h || h.experiment.infraRetryCount >= h.experiment.maxInfraRetries) {
      return undefined;
    }
    h.experiment.infraRetryCount += 1;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  scheduleCrossSeedConfirm(id: string): Hypothesis | undefined {
    const h = this.get(id);
    if (
      !h ||
      h.status !== "provisionally_validated" ||
      h.experiment.crossSeedAttemptCount >= h.experiment.maxCrossSeedAttempts
    ) {
      return undefined;
    }
    h.experiment.crossSeedAttemptCount += 1;
    h.experiment.nextAction = "confirm_cross_seed";
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  revise(
    id: string,
    patch: Pick<Hypothesis, "claim" | "constraints" | "rationale"> & {
      topicKey: TopicKey;
      validationSpec?: ValidationSpec;
      lessons?: string[];
      sourceGameId?: string;
      seed?: string;
      baselineProfit?: number;
      reviewGameIndex?: number;
      reviewBatchRank?: number;
    },
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (
      !h ||
      h.status === "validated" ||
      h.status === "validating" ||
      h.status === "provisionally_validated"
    ) {
      return undefined;
    }
    h.claim = patch.claim.trim();
    h.constraints = patch.constraints.trim();
    h.rationale = patch.rationale.trim();
    h.topicKey = patch.topicKey;
    h.validationSpec = patch.validationSpec;
    if (patch.sourceGameId) h.sourceGameId = patch.sourceGameId;
    if (patch.seed) h.validation.seed = patch.seed;
    if (typeof patch.baselineProfit === "number") {
      h.validation.baselineProfit = patch.baselineProfit;
    }
    if (typeof patch.reviewGameIndex === "number") {
      h.reviewGameIndex = Math.max(1, Math.floor(patch.reviewGameIndex));
    }
    if (typeof patch.reviewBatchRank === "number") {
      h.reviewBatchRank = Math.max(0, Math.floor(patch.reviewBatchRank));
    }
    h.validation.retestProfit = null;
    h.validation.delta = null;
    h.validation.decision = null;
    h.validation.compliance = undefined;
    h.validation.attribution = undefined;
    h.validation.confounded = false;
    h.validation.reason = undefined;
    h.validation.violations = [];
    h.status = patch.validationSpec ? "candidate" : "backlog";
    h.experiment.outcomeClass = "pending";
    h.experiment.nextAction = "archive";
    h.experiment.evidence = {};
    h.experiment.policyRetryCount = 0;
    h.experiment.infraRetryCount = 0;
    h.experiment.crossSeedAttemptCount = 0;
    // Lifetime validateAttemptCount is intentionally NOT reset.
    h.experiment.lessons = [
      ...h.experiment.lessons,
      ...(patch.lessons ?? []),
    ];
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markProvisionallyValidated(
    id: string,
    retestProfit: number,
    report: Partial<HypothesisValidation>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.status = "provisionally_validated";
    h.validation.retestProfit = retestProfit;
    h.validation.delta = retestProfit - h.validation.baselineProfit;
    h.validation.decision = "accepted";
    Object.assign(h.validation, report);
    h.experiment.outcomeClass = "provisional_positive";
    h.experiment.nextAction = "confirm_cross_seed";
    h.experiment.evidence.sameSeed = {
      seed: h.validation.seed,
      attribution: report.attribution,
      compliance: report.compliance,
      trajectory: h.experiment.evidence.retestTrajectory,
    };
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  promoteValidated(
    id: string,
    crossSeed: NonNullable<ExperimentEvidence["crossSeed"]>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h || h.status !== "provisionally_validated") return undefined;
    h.status = "validated";
    h.experiment.outcomeClass = "positive";
    h.experiment.nextAction = "accept";
    h.experiment.evidence.crossSeed = crossSeed;
    const selectionSeeds = new Set(h.experiment.evidence.selectionSeeds ?? []);
    if (h.validation.seed) selectionSeeds.add(h.validation.seed);
    if (crossSeed.confirmSeed) selectionSeeds.add(crossSeed.confirmSeed);
    h.experiment.evidence.selectionSeeds = [...selectionSeeds];
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markValidated(
    id: string,
    retestProfit: number,
    report?: Partial<HypothesisValidation>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    const delta = retestProfit - h.validation.baselineProfit;
    h.status = "validated";
    h.validation.retestProfit = retestProfit;
    h.validation.delta = delta;
    h.validation.decision = "accepted";
    Object.assign(h.validation, report);
    h.experiment.outcomeClass = "positive";
    h.experiment.nextAction = "accept";
    h.experiment.evidence.sameSeed = {
      seed: h.validation.seed,
      attribution: report?.attribution,
      compliance: report?.compliance,
      trajectory: h.experiment.evidence.retestTrajectory,
    };
    const selectionSeeds = new Set(h.experiment.evidence.selectionSeeds ?? []);
    if (h.validation.seed) selectionSeeds.add(h.validation.seed);
    h.experiment.evidence.selectionSeeds = [...selectionSeeds];
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markRejected(
    id: string,
    retestProfit: number | null,
    report?: Partial<HypothesisValidation>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.status = "rejected";
    if (retestProfit !== null) {
      h.validation.retestProfit = retestProfit;
      h.validation.delta = retestProfit - h.validation.baselineProfit;
    }
    h.validation.decision = "rejected";
    Object.assign(h.validation, report);
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  markInconclusive(
    id: string,
    retestProfit: number | null,
    report: Partial<HypothesisValidation>,
  ): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.status = "inconclusive";
    if (retestProfit !== null) {
      h.validation.retestProfit = retestProfit;
      h.validation.delta = retestProfit - h.validation.baselineProfit;
    }
    h.validation.decision = "inconclusive";
    Object.assign(h.validation, report);
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  /** Infra / boot failure — not a score rejection. */
  markAbandoned(id: string, reason: string): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.status = "abandoned";
    h.validation.decision = "abandoned";
    h.experiment.outcomeClass = "infra_failure";
    h.experiment.nextAction = "archive";
    h.experiment.evidence.infraReason = reason;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  setAntiCheat(id: string, antiCheat: HypothesisAntiCheat): Hypothesis | undefined {
    const h = this.get(id);
    if (!h) return undefined;
    h.antiCheat = antiCheat;
    h.updatedAt = new Date().toISOString();
    this.upsert(h);
    return h;
  }

  dropCandidate(id: string): void {
    const store = this.load();
    const index = store.hypotheses.findIndex((h) => h.id === id);
    if (index < 0) return;
    const before = store.hypotheses[index]!;
    const after: Hypothesis = {
      ...before,
      status: "abandoned",
      updatedAt: new Date().toISOString(),
      experiment: {
        ...before.experiment,
        nextAction: "archive",
        lessons: [...new Set([
          ...before.experiment.lessons,
          "candidate_tombstoned",
        ])],
      },
    };
    store.hypotheses = store.hypotheses.filter(
      (hypothesis) => hypothesis.id !== id,
    );
    this.audit.append({
      entityKind: "hypothesis",
      entityId: id,
      action: "tombstoned",
      actor: "hypothesis_store",
      reason: "drop_candidate",
      before,
      after,
      snapshotHash: snapshotHash(store),
    });
    this.save(store);
  }

  private ensureBaselineAudit(): void {
    const hypotheses = this.load().hypotheses;
    if (hypotheses.length === 0) return;
    const auditedIds = new Set(
      this.audit
        .read()
        .filter((event) => event.entityKind === "hypothesis")
        .map((event) => event.entityId),
    );
    for (const hypothesis of hypotheses) {
      if (auditedIds.has(hypothesis.id)) continue;
      this.audit.append({
        entityKind: "hypothesis",
        entityId: hypothesis.id,
        action: "snapshot_imported",
        actor: "hypothesis_store_boot",
        reason: "existing_snapshot_baseline",
        after: hypothesis,
        snapshotHash: snapshotHash(this.load()),
      });
    }
  }
}

function hypothesisAuditAction(
  before: Hypothesis | undefined,
  after: Hypothesis,
): MemoryAuditAction {
  if (!before) return "created";
  if (before.status !== after.status) return "status_changed";
  if (
    before.claim !== after.claim ||
    before.constraints !== after.constraints ||
    before.rationale !== after.rationale ||
    before.topicKey !== after.topicKey ||
    JSON.stringify(before.validationSpec) !== JSON.stringify(after.validationSpec)
  ) {
    return "semantic_revised";
  }
  return "evidence_updated";
}

function normalizeHypothesis(h: Hypothesis): Hypothesis {
  const validation = h.validation ?? {
    seed: "",
    baselineProfit: 0,
    retestProfit: null,
    delta: null,
    decision: null,
  };
  const legacyAbandoned = /\n?\[abandoned\]\s*(.+)$/m.exec(h.rationale ?? "");
  const topicKey =
    h.topicKey ??
    h.validationSpec?.category ??
    inferTopicKey(`${h.claim}\n${h.constraints}\n${h.rationale}`);
  const experiment =
    h.experiment ??
    defaultExperiment(h.status, validation.reason, legacyAbandoned?.[1]);
  const legacyRetryCount = experiment.retryCount ?? 0;
  experiment.policyRetryCount ??= Math.min(legacyRetryCount, 1);
  experiment.maxPolicyRetries ??= 1;
  experiment.infraRetryCount ??= 0;
  experiment.maxInfraRetries ??= 1;
  experiment.crossSeedAttemptCount ??= 0;
  experiment.maxCrossSeedAttempts ??= 2;
  experiment.validateAttemptCount ??= 0;
  experiment.maxValidateAttempts ??= 2;
  // Remap legacy unauthorized auto-retries only. Never overwrite a Retry
  // Reviewer authorization already stored in evidence.retryDecision.
  const authorizedRetry =
    experiment.evidence.retryDecision?.action === "retry_same";
  if (
    (experiment.outcomeClass === "confounded" ||
      experiment.outcomeClass === "noncompliant") &&
    experiment.nextAction === "retry_same" &&
    !authorizedRetry
  ) {
    experiment.nextAction = "await_retry_review";
  } else if (
    experiment.outcomeClass === "infra_failure" &&
    experiment.nextAction === "retry_same"
  ) {
    experiment.nextAction = "archive";
  } else if (
    experiment.outcomeClass === "pending" &&
    experiment.nextAction === "retry_same"
  ) {
    experiment.nextAction = "archive";
  }
  experiment.evidence = {
    ...experiment.evidence,
    baselineMetrics:
      experiment.evidence.baselineMetrics ?? validation.attribution?.baseline,
    retestMetrics:
      experiment.evidence.retestMetrics ?? validation.attribution?.retest,
    deltas: experiment.evidence.deltas ?? validation.attribution?.deltas,
    compliance: experiment.evidence.compliance ?? validation.compliance,
    confounded: experiment.evidence.confounded ?? validation.confounded,
    violations: experiment.evidence.violations ?? validation.violations,
  };
  const primary = h.validationSpec?.primaryMetric;
  const baseline = primary
    ? experiment.evidence.baselineMetrics?.[primary.name]
    : null;
  // Remap dead-end decrease metrics unless already queued for first validate
  // (queue path already ran headroom) or accepted into the playbook.
  if (
    primary?.direction === "decrease" &&
    typeof baseline === "number" &&
    baseline <= 0.01 &&
    experiment.nextAction !== "await_validate" &&
    experiment.nextAction !== "accept" &&
    experiment.nextAction !== "confirm_cross_seed"
  ) {
    experiment.outcomeClass = "no_headroom";
    experiment.nextAction = "switch_topic";
    if (!experiment.lessons.includes(`no_headroom:${primary.name}`)) {
      experiment.lessons.push(`no_headroom:${primary.name}`);
    }
  }
  const legacySeed = /^\d{1,9}$/.test(validation.seed)
    ? validation.seed.padStart(10, "0")
    : validation.seed;
  if (legacySeed !== validation.seed) {
    experiment.evidence.seedReconstructed = true;
  }
  const bornAtGameIndex =
    typeof h.bornAtGameIndex === "number" && h.bornAtGameIndex > 0
      ? Math.floor(h.bornAtGameIndex)
      : 0;
  const reviewGameIndex =
    typeof h.reviewGameIndex === "number" && h.reviewGameIndex > 0
      ? Math.floor(h.reviewGameIndex)
      : bornAtGameIndex;
  const reviewBatchRank =
    typeof h.reviewBatchRank === "number" && h.reviewBatchRank >= 0
      ? Math.floor(h.reviewBatchRank)
      : 0;
  const lastGameIndex =
    typeof h.lastGameIndex === "number" && h.lastGameIndex > 0
      ? Math.floor(h.lastGameIndex)
      : bornAtGameIndex;
  const gameCount =
    typeof h.gameCount === "number" && h.gameCount > 0
      ? Math.floor(h.gameCount)
      : bornAtGameIndex > 0
        ? 1
        : 0;
  return {
    ...h,
    rationale: legacyAbandoned
      ? h.rationale.replace(legacyAbandoned[0], "").trim()
      : h.rationale,
    topicKey,
    bornAtGameIndex,
    reviewGameIndex,
    reviewBatchRank,
    gameCount,
    lastGameIndex,
    experiment,
    validation: {
      ...validation,
      seed: legacySeed,
      compliance: validation.compliance,
      attribution: validation.attribution,
      confounded: validation.confounded ?? false,
      violations: validation.violations ?? [],
    },
  };
}

function defaultExperiment(
  status: HypothesisStatus,
  reason?: string,
  infraReason?: string,
): HypothesisExperiment {
  const base = {
    evidence: {} as ExperimentEvidence,
    lessons: [] as string[],
    policyRetryCount: 0,
    maxPolicyRetries: 1,
    infraRetryCount: 0,
    maxInfraRetries: 1,
    crossSeedAttemptCount: 0,
    maxCrossSeedAttempts: 2,
    validateAttemptCount: 0,
    maxValidateAttempts: 2,
  };
  if (status === "validated") {
    return {
      ...base,
      outcomeClass: "positive",
      nextAction: "accept",
    };
  }
  if (status === "provisionally_validated") {
    return {
      ...base,
      outcomeClass: "provisional_positive",
      nextAction: "confirm_cross_seed",
    };
  }
  if (status === "rejected") {
    return {
      ...base,
      outcomeClass: "negative",
      nextAction: "revise",
    };
  }
  if (status === "abandoned") {
    return {
      ...base,
      outcomeClass: "infra_failure",
      nextAction: "archive",
      evidence: { infraReason },
    };
  }
  if (status === "inconclusive") {
    return {
      ...base,
      outcomeClass:
        reason === "policy_noncompliance" ? "noncompliant" : "confounded",
      nextAction: "await_retry_review",
    };
  }
  return {
    ...base,
    outcomeClass: "pending",
    nextAction: "archive",
  };
}

function inferTopicKey(text: string): TopicKey {
  if (/溢出|马车|储罐|运力/.test(text)) return "logistics_capacity";
  if (/油价|高价|低价|卖油/.test(text)) return "pricing_timing";
  if (/探油|勘探|探测|迷雾/.test(text)) return "exploration_coverage";
  if (/现金|债务|资金/.test(text)) return "cashflow_safety";
  if (/管道|管网|长度/.test(text)) return "pipe_efficiency";
  if (/投资|升级|回本/.test(text)) return "investment_gate";
  return "other";
}
