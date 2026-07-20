import type { GameAction, OpsSignals } from "../game/types.js";
import type {
  Hypothesis,
  ValidationCompliance,
  ValidationSpec,
} from "../memory/hypothesisStore.js";
import {
  hasLongTimeAdvance,
  isLogisticsResponse,
  readDay,
  readOpsSignals,
} from "./contracts.js";
import {
  logisticsResponseIn,
  logisticsRisky,
} from "./categories/logisticsCapacity.js";
import {
  assignsHigherPrice,
  readPriceSnapshot,
  type PriceSnapshot,
} from "./categories/pricingTiming.js";

interface PendingTrigger {
  id: number;
  kind: "capacity_increased" | "spill_risk" | "price_spread";
  day: number | null;
  deadlineDay: number | null;
  targetCompany?: number;
  resolved: boolean;
  responseAttempted: boolean;
  resolution?: string;
}

export interface ValidationEvent {
  level: "info" | "warn";
  event: "compliance_check" | "compliance_blocked" | "compliance_violation";
  data: Record<string, unknown>;
}

export interface TrajectorySummary {
  firstProducingDay: number | null;
  firstInterventionDay: number | null;
  maxProducingWellCount: number;
  macroActions: string[];
  openingActions: Array<{ day: number | null; op: string; hash: string }>;
}

export interface SupervisorReport {
  compliance: ValidationCompliance;
  trajectory: TrajectorySummary;
}

export class ValidationSupervisor {
  private readonly spec?: ValidationSpec;
  private previousSignals: OpsSignals | null = null;
  private currentSignals: OpsSignals | null = null;
  private currentPrice: PriceSnapshot | null = null;
  private previousPrice: PriceSnapshot | null = null;
  private currentDay: number | null = null;
  private telemetrySeen = false;
  private nextTriggerId = 1;
  private readonly triggers: PendingTrigger[] = [];
  private readonly violations: string[] = [];
  private readonly events: ValidationEvent[] = [];
  private readonly trajectory: TrajectorySummary = {
    firstProducingDay: null,
    firstInterventionDay: null,
    maxProducingWellCount: 0,
    macroActions: [],
    openingActions: [],
  };

  constructor(activeHypothesis?: Hypothesis | null) {
    this.spec = activeHypothesis?.validationSpec;
  }

  observe(state: unknown): void {
    const signals = readOpsSignals(state);
    const price = readPriceSnapshot(state);
    const day = readDay(state);
    this.currentDay = day;
    if (signals) {
      this.currentSignals = signals;
      const producing = finite(signals.producingWellCount) ?? 0;
      this.trajectory.maxProducingWellCount = Math.max(
        this.trajectory.maxProducingWellCount,
        producing,
      );
      if (producing > 0 && this.trajectory.firstProducingDay === null) {
        this.trajectory.firstProducingDay = day;
      }
    }
    if (price) this.currentPrice = price;
    // Sticky telemetry: excerpt/menu states without companies/opsSignals must
    // not erase mid-game evidence used by finish().
    if (this.spec?.category === "pricing_timing") {
      if (price) this.telemetrySeen = true;
    } else if (signals) {
      this.telemetrySeen = true;
    }

    if (this.spec?.category === "logistics_capacity" && signals) {
      this.detectCapacityIncrease(signals, day);
      this.detectSpillRisk(signals, day);
      this.resolveObservedLogisticsResponse(signals);
      this.resolveSafeCapacityChecks(signals, day);
    } else if (this.spec?.category === "pricing_timing" && price) {
      this.detectPriceSpread(price, day);
      this.resolveObservedPriceAssignment(price);
    }
    if (this.spec) this.expireTriggers(day);

    if (signals) this.previousSignals = signals;
    if (price) this.previousPrice = price;
    this.events.push({
      level: this.telemetrySeen || !this.spec ? "info" : "warn",
      event: "compliance_check",
      data: {
        status: this.telemetrySeen || !this.spec ? "observed" : "unknown",
        day,
        signals,
        price,
        unresolved: this.triggers.filter((t) => !t.resolved).length,
      },
    });
  }

  recordActions(
    actions: GameAction[],
    results: Array<{ ok?: boolean; op?: string | null }>,
  ): void {
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      if (results[i]?.ok === false) continue;
      if (this.trajectory.macroActions.length < 32) {
        this.trajectory.macroActions.push(String(action.op));
      }
      if (
        this.trajectory.openingActions.length < 24 &&
        !CONTROL_ACTIONS.has(String(action.op))
      ) {
        this.trajectory.openingActions.push({
          day: this.currentDay,
          op: String(action.op),
          hash: hashAction(action),
        });
      }
      if (!this.spec) continue;
      for (const trigger of this.triggers) {
        const matches =
          this.spec.category === "logistics_capacity"
            ? isLogisticsResponse(action)
            : trigger.kind === "price_spread" &&
              trigger.targetCompany !== undefined &&
              assignsHigherPrice(action, trigger.targetCompany);
        if (!trigger.resolved && matches) {
          trigger.responseAttempted = true;
          trigger.resolution = `attempted:${String(action.op)}`;
        }
      }
    }
  }

  checkActions(actions: GameAction[]): string | null {
    if (!this.spec || !actions.some(hasLongTimeAdvance)) return null;
    if (!this.telemetrySeen) {
      return this.block("validation_telemetry_unknown_before_time_advance");
    }
    const hasResponse =
      this.spec.category === "logistics_capacity"
        ? logisticsResponseIn(actions)
        : this.triggers.some(
            (trigger) =>
              trigger.kind === "price_spread" &&
              trigger.targetCompany !== undefined &&
              actions.some((action) =>
                assignsHigherPrice(action, trigger.targetCompany as number),
              ),
          );
    const unresolved = this.triggers.filter(
      (trigger) => !trigger.resolved && !trigger.responseAttempted,
    );
    if (unresolved.length > 0 && !hasResponse) {
      return this.block(
        `unresolved_${unresolved.map((trigger) => trigger.kind).join("_")}`,
      );
    }
    return null;
  }

  requiresIntervention(): boolean {
    return Boolean(
      this.spec &&
        this.triggers.some(
          (trigger) => !trigger.resolved && !trigger.responseAttempted,
        ),
    );
  }

  finish(): SupervisorReport {
    const unresolved = this.triggers.filter((trigger) => !trigger.resolved);
    const pass =
      !this.spec || !this.telemetrySeen || this.triggers.length === 0
        ? null
        : this.violations.length === 0 && unresolved.length === 0;
    const reason = !this.spec
      ? "no_active_validation_spec"
      : !this.telemetrySeen
        ? "validation_telemetry_missing"
        : this.triggers.length === 0
          ? "strategy_not_exercised"
          : pass
            ? "policy_compliant"
            : "policy_noncompliance";
    return {
      compliance: {
        pass,
        reason,
        violations: [
          ...this.violations,
          ...unresolved.map((trigger) => `unresolved:${trigger.kind}`),
        ],
        triggerCount: this.triggers.length,
        resolvedTriggerCount: this.triggers.filter((trigger) => trigger.resolved)
          .length,
      },
      trajectory: { ...this.trajectory },
    };
  }

  deterministicFacts(): string {
    const report = this.finish();
    const signals = this.currentSignals;
    return [
      "## 验证监督事实（程序生成）",
      `- telemetry: ${this.telemetrySeen ? "available" : "unknown"}`,
      `- category: ${this.spec?.category ?? "none"}`,
      `- day: ${this.currentDay ?? "unknown"}`,
      `- anyNearSpill: ${signals?.anyNearSpill ?? "unknown"}`,
      `- maxRigOilFill: ${signals?.maxRigOilFill ?? "unknown"}`,
      `- producingWellCount: ${signals?.producingWellCount ?? "unknown"}`,
      `- wagonCount: ${signals?.wagonCount ?? "unknown"}`,
      `- priceSpread: ${this.currentPrice?.spread ?? "unknown"}`,
      `- higherPriceCompany: ${this.currentPrice?.higherCompany ?? "unknown"}`,
      `- compliance: ${report.compliance.pass ?? "unknown"}`,
      `- triggers: ${report.compliance.resolvedTriggerCount}/${report.compliance.triggerCount} resolved`,
      `- violations: ${JSON.stringify(report.compliance.violations)}`,
      "- 注意：oilStored=0 不能证明全程无溢出；未知字段必须保持未知。",
    ].join("\n");
  }

  drainEvents(): ValidationEvent[] {
    return this.events.splice(0, this.events.length);
  }

  private detectCapacityIncrease(signals: OpsSignals, day: number | null): void {
    if (
      this.spec?.category !== "logistics_capacity" ||
      !this.spec.triggers.includes("capacity_increased") ||
      !this.previousSignals
    ) {
      return;
    }
    const previousWells = finite(this.previousSignals.producingWellCount) ?? 0;
    const wells = finite(signals.producingWellCount) ?? 0;
    const upgradeCompleted =
      (finite(this.previousSignals.upgradingPipeCount) ?? 0) >
        (finite(signals.upgradingPipeCount) ?? 0) &&
      (finite(this.previousSignals.upgradingPipeCount) ?? 0) > 0;
    if (wells > previousWells || upgradeCompleted) {
      this.addTrigger("capacity_increased", day);
    }
  }

  private detectSpillRisk(signals: OpsSignals, day: number | null): void {
    if (
      this.spec?.category !== "logistics_capacity" ||
      !this.spec.triggers.includes("spill_risk")
    ) return;
    const risky = logisticsRisky(signals);
    if (
      risky &&
      !this.triggers.some((trigger) => trigger.kind === "spill_risk" && !trigger.resolved)
    ) {
      this.addTrigger("spill_risk", day);
    }
  }

  private resolveSafeCapacityChecks(
    signals: OpsSignals,
    day: number | null,
  ): void {
    const safe =
      signals.anyNearSpill === false &&
      (finite(signals.maxRigOilFill) ?? 1) < 0.75;
    if (!safe || day === null) return;
    for (const trigger of this.triggers) {
      if (
        !trigger.resolved &&
        trigger.kind === "capacity_increased" &&
        trigger.day !== null &&
        day > trigger.day
      ) {
        trigger.resolved = true;
        trigger.resolution = "observed_safe_capacity";
      }
    }
  }

  private resolveObservedLogisticsResponse(signals: OpsSignals): void {
    if (!this.previousSignals) return;
    const wagonsIncreased =
      (finite(signals.wagonCount) ?? 0) >
      (finite(this.previousSignals.wagonCount) ?? 0);
    const riskCleared =
      logisticsRisky(this.previousSignals) && !logisticsRisky(signals);
    if (!wagonsIncreased && !riskCleared) return;
    for (const trigger of this.triggers) {
      if (trigger.resolved) continue;
      // Wagon increase may answer capacity_increased or spill_risk.
      if (
        wagonsIncreased &&
        (trigger.kind === "capacity_increased" || trigger.kind === "spill_risk")
      ) {
        trigger.resolved = true;
        trigger.resolution = "observed_wagon_increase";
        continue;
      }
      // Risk clearing only settles spill_risk — never capacity_increased.
      if (riskCleared && trigger.kind === "spill_risk") {
        trigger.resolved = true;
        trigger.resolution = "observed_risk_cleared";
      }
    }
  }

  private detectPriceSpread(
    price: PriceSnapshot,
    day: number | null,
  ): void {
    if (
      this.spec?.category !== "pricing_timing" ||
      price.spread < this.spec.minPriceSpread ||
      (this.previousPrice !== null &&
        this.previousPrice.spread >= this.spec.minPriceSpread &&
        this.previousPrice.higherCompany === price.higherCompany)
    ) {
      return;
    }
    const existing = this.triggers.some(
      (trigger) =>
        trigger.kind === "price_spread" &&
        trigger.targetCompany === price.higherCompany &&
        !trigger.resolved,
    );
    if (!existing) {
      this.addTrigger("price_spread", day, price.higherCompany);
    }
  }

  private resolveObservedPriceAssignment(price: PriceSnapshot): void {
    if (price.higherWagons <= price.lowerWagons) return;
    for (const trigger of this.triggers) {
      if (
        !trigger.resolved &&
        trigger.kind === "price_spread" &&
        trigger.targetCompany === price.higherCompany
      ) {
        trigger.resolved = true;
        trigger.resolution = "observed_higher_price_assignment";
      }
    }
  }

  private expireTriggers(day: number | null): void {
    if (day === null) return;
    for (const trigger of this.triggers) {
      if (
        !trigger.resolved &&
        trigger.deadlineDay !== null &&
        day > trigger.deadlineDay
      ) {
        trigger.resolved = true;
        trigger.resolution = "deadline_missed";
        const violation = `deadline_missed:${trigger.kind}:day_${day}`;
        this.violations.push(violation);
        this.events.push({
          level: "warn",
          event: "compliance_violation",
          data: { violation, trigger },
        });
      }
    }
  }

  private addTrigger(
    kind: PendingTrigger["kind"],
    day: number | null,
    targetCompany?: number,
  ): void {
    const trigger: PendingTrigger = {
      id: this.nextTriggerId++,
      kind,
      day,
      deadlineDay: day === null ? null : day + 2,
      targetCompany,
      resolved: false,
      responseAttempted: false,
    };
    this.triggers.push(trigger);
    if (this.trajectory.firstInterventionDay === null) {
      this.trajectory.firstInterventionDay = day;
    }
  }

  private block(reason: string): string {
    this.events.push({
      level: "warn",
      event: "compliance_blocked",
      data: { reason, day: this.currentDay },
    });
    return reason;
  }
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const CONTROL_ACTIONS = new Set([
  "pause",
  "unpause",
  "toggle_pause",
  "set_time_scale",
  "clear_plan",
]);

function hashAction(action: GameAction): string {
  const stable = Object.keys(action)
    .filter((key) => !["id", "after", "wait"].includes(key))
    .sort()
    .map((key) => `${key}:${JSON.stringify(action[key])}`)
    .join("|");
  let hash = 2166136261;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
