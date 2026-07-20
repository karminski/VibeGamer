import fs from "node:fs";
import path from "node:path";
import type { ActionResult, GameAction, GameState } from "../../game/types.js";
import { atomicWriteJson } from "../../memory/memoryAudit.js";

export interface TipAttribution {
  tipId: string;
  decisionKey: string;
  opportunityId?: string;
  role?: "treatment" | "control" | "shadow";
}

export interface TipAttributedAction extends GameAction {
  tipAttribution?: TipAttribution;
}

export interface DecisionLedgerEntry {
  id: string;
  gameId: string;
  step: number;
  at: string;
  kind: "opportunity" | "action_batch" | "observation";
  tipId?: string;
  decisionKey?: string;
  opportunityId?: string;
  role?: TipAttribution["role"];
  before?: StateDigest;
  actions?: GameAction[];
  alternatives?: string[];
  results?: ActionResult[];
  after?: StateDigest;
  note?: string;
}

export interface StateDigest {
  day: number | null;
  money: number | null;
  profit: number | null;
  oilStored: number | null;
  wagonCount: number | null;
  siloCount: number | null;
  rigCount: number | null;
  pipeCount: number | null;
  wellsKnownCount: number | null;
  wellsHitCount: number | null;
  producingWellCount: number | null;
  maxRigOilFill: number | null;
  anyNearSpill: boolean | null;
  sumPipeFlowOil: number | null;
  leftPrice: number | null;
  rightPrice: number | null;
}

export interface DecisionLedgerFile {
  version: 1;
  gameId: string;
  entries: DecisionLedgerEntry[];
}

export class DecisionLedger {
  readonly filePath: string;
  readonly gameId: string;
  private entries: DecisionLedgerEntry[] = [];
  private readonly monitoredTips: Array<{
    id: string;
    decisionKey: string;
    actions: string[];
  }>;
  private readonly opportunityByTip = new Map<string, string>();

  constructor(
    runDir: string,
    gameId: string,
    monitoredTips: Array<{
      id: string;
      decisionKey: string;
      impact: { actions: string[] };
    }> = [],
  ) {
    this.filePath = path.join(runDir, "tip-decision-ledger.json");
    this.gameId = gameId;
    this.monitoredTips = monitoredTips.map((tip) => ({
      id: tip.id,
      decisionKey: tip.decisionKey,
      actions: tip.impact.actions,
    }));
    fs.mkdirSync(runDir, { recursive: true });
    this.flush();
  }

  recordOpportunity(input: {
    step: number;
    tipId: string;
    decisionKey: string;
    state: unknown;
    alternatives?: string[];
    note?: string;
  }): DecisionLedgerEntry {
    const entry = this.append({
      step: input.step,
      kind: "opportunity",
      tipId: input.tipId,
      decisionKey: input.decisionKey,
      opportunityId: entryId("opp"),
      before: digestState(input.state),
      alternatives: input.alternatives,
      note: input.note,
    });
    this.opportunityByTip.set(input.tipId, entry.opportunityId!);
    return entry;
  }

  recordActionBatch(input: {
    step: number;
    before: unknown;
    actions: TipAttributedAction[];
    results: ActionResult[];
    after?: unknown;
  }): DecisionLedgerEntry[] {
    const grouped = new Map<string, TipAttributedAction[]>();
    for (const action of input.actions) {
      const attribution = action.tipAttribution;
      const key = attribution
        ? `${attribution.tipId}\u0000${attribution.opportunityId ?? ""}`
        : "__unattributed__";
      grouped.set(key, [...(grouped.get(key) ?? []), action]);
    }
    const entries: DecisionLedgerEntry[] = [];
    for (const actions of grouped.values()) {
      const attribution = actions[0]?.tipAttribution;
      const opportunityId =
        attribution?.opportunityId ??
        (attribution
          ? this.opportunityByTip.get(attribution.tipId)
          : undefined) ??
        entryId("opp");
      if (attribution && !this.opportunityByTip.has(attribution.tipId)) {
        this.append({
          step: input.step,
          kind: "opportunity",
          tipId: attribution.tipId,
          decisionKey: attribution.decisionKey,
          opportunityId,
          role: attribution.role,
          before: digestState(input.before),
          note: "inferred_from_attributed_action",
        });
        this.opportunityByTip.set(attribution.tipId, opportunityId);
      }
      const actionIds = new Set(actions.map((action) => action.id).filter(Boolean));
      const actionOps = new Set(actions.map((action) => action.op));
      entries.push(
        this.append({
          step: input.step,
          kind: "action_batch",
          tipId: attribution?.tipId,
          decisionKey: attribution?.decisionKey,
          opportunityId: attribution ? opportunityId : undefined,
          role: attribution?.role,
          before: digestState(input.before),
          actions: actions.map(stripTipAttribution),
          results: input.results.filter(
            (result) =>
              (result.id && actionIds.has(result.id)) ||
              (!result.id && result.op && actionOps.has(result.op)),
          ),
          after: input.after ? digestState(input.after) : undefined,
        }),
      );
    }
    return entries;
  }

  observe(step: number, state: unknown, note?: string): DecisionLedgerEntry {
    this.detectOpportunities(step, state);
    return this.append({
      step,
      kind: "observation",
      after: digestState(state),
      note,
    });
  }

  private detectOpportunities(step: number, state: unknown): void {
    const digest = digestState(state);
    for (const tip of this.monitoredTips) {
      if (
        this.opportunityByTip.has(tip.id) ||
        !isObservableOpportunity(tip.decisionKey, tip.actions, digest)
      ) {
        continue;
      }
      const entry = this.append({
        step,
        kind: "opportunity",
        tipId: tip.id,
        decisionKey: tip.decisionKey,
        opportunityId: entryId("opp"),
        role: "shadow",
        before: digest,
        note: "deterministic_trigger_detector",
      });
      this.opportunityByTip.set(tip.id, entry.opportunityId!);
    }
  }

  snapshot(): DecisionLedgerFile {
    return { version: 1, gameId: this.gameId, entries: [...this.entries] };
  }

  private append(
    input: Omit<DecisionLedgerEntry, "id" | "gameId" | "at">,
  ): DecisionLedgerEntry {
    const entry: DecisionLedgerEntry = {
      ...input,
      id: entryId("dle"),
      gameId: this.gameId,
      at: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.flush();
    return entry;
  }

  private flush(): void {
    atomicWriteJson(this.filePath, this.snapshot());
  }
}

function isObservableOpportunity(
  decisionKey: string,
  actions: string[],
  state: StateDigest,
): boolean {
  const key = decisionKey.toLowerCase();
  if (key.includes("storage") || key.includes("silo") || actions.includes("buy_silo")) {
    return (
      state.anyNearSpill === true ||
      (state.maxRigOilFill != null && state.maxRigOilFill >= 0.65) ||
      (state.oilStored != null && state.oilStored > 0)
    );
  }
  if (
    key.includes("price") ||
    key.includes("sell") ||
    actions.includes("assign_wagon_company")
  ) {
    return (
      state.leftPrice != null &&
      state.rightPrice != null &&
      Math.abs(state.leftPrice - state.rightPrice) >= 0.2
    );
  }
  if (
    key.includes("explor") ||
    key.includes("scan") ||
    actions.some((action) =>
      ["buy_dowser", "buy_mole", "buy_scanner"].includes(action),
    )
  ) {
    return state.wellsKnownCount === 0 && (state.day ?? 0) > 0;
  }
  if (key.includes("pipe") || actions.includes("buy_pipe")) {
    return (
      state.wellsKnownCount != null &&
      state.producingWellCount != null &&
      state.wellsKnownCount > state.producingWellCount
    );
  }
  if (
    key.includes("cash") ||
    key.includes("loan") ||
    actions.includes("take_loan")
  ) {
    return state.money != null && state.money < 500;
  }
  return false;
}

export function stripTipAttribution(action: TipAttributedAction): GameAction {
  const { tipAttribution: _tipAttribution, ...gameAction } = action;
  return gameAction;
}

export function digestState(state: unknown): StateDigest {
  const root = object(state);
  const values = object(root.values);
  const signals = object(values.opsSignals);
  const field = object(values.field);
  const excerpt = object(values.excerpt);
  return {
    day: number(values.day),
    money: number(values.money),
    profit: number(values.profit) ?? number(excerpt.profit),
    oilStored: number(values.oilStored),
    wagonCount: number(values.wagonCount) ?? number(signals.wagonCount),
    siloCount: arrayLength(values.silos),
    rigCount: arrayLength(values.rigs),
    pipeCount: arrayLength(values.pipes),
    wellsKnownCount: arrayLength(field.wellsKnown),
    wellsHitCount: number(signals.wellsHitCount),
    producingWellCount: number(signals.producingWellCount),
    maxRigOilFill: number(signals.maxRigOilFill),
    anyNearSpill:
      typeof signals.anyNearSpill === "boolean"
        ? signals.anyNearSpill
        : null,
    sumPipeFlowOil: number(signals.sumPipeFlowOil),
    leftPrice:
      number(values.leftPrice) ?? number(object(values.companies).leftPrice),
    rightPrice:
      number(values.rightPrice) ?? number(object(values.companies).rightPrice),
  };
}

function entryId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function arrayLength(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}
