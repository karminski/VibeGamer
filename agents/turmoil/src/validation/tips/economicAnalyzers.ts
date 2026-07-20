import type {
  DecisionLedgerEntry,
  DecisionLedgerFile,
  StateDigest,
} from "./decisionLedger.js";

export type EconomicAnalyzerKind =
  | "storage"
  | "pipe"
  | "exploration"
  | "pricing"
  | "cashflow";

export interface EconomicFinding {
  analyzer: EconomicAnalyzerKind;
  opportunityCount: number;
  executionCount: number;
  utilizationCount: number;
  localNetValue: number | null;
  confidence: "high" | "medium" | "low";
  metrics: Record<string, number | null>;
  reasons: string[];
}

export interface TipEconomicResult {
  tipId: string;
  decisionKey: string;
  findings: EconomicFinding[];
  opportunityCount: number;
  executionCount: number;
  utilizationCount: number;
  localNetValue: number | null;
}

export interface TerminalEconomicReport {
  version: 1;
  gameId: string;
  generatedAt: string;
  terminalMetrics: Record<string, number | null>;
  analyzers: EconomicFinding[];
  tips: TipEconomicResult[];
}

export function analyzeTerminalEconomics(input: {
  ledger: DecisionLedgerFile;
  excerptState: unknown;
}): TerminalEconomicReport {
  const metrics = excerptMetrics(input.excerptState);
  const analyzers = [
    analyzeStorage(input.ledger.entries, metrics),
    analyzePipe(input.ledger.entries, metrics),
    analyzeExploration(input.ledger.entries, metrics),
    analyzePricing(input.ledger.entries, metrics),
    analyzeCashflow(input.ledger.entries, metrics),
  ];
  const byTip = new Map<
    string,
    { decisionKey: string; entries: DecisionLedgerEntry[] }
  >();
  for (const entry of input.ledger.entries) {
    if (!entry.tipId || !entry.decisionKey) continue;
    const current = byTip.get(entry.tipId) ?? {
      decisionKey: entry.decisionKey,
      entries: [],
    };
    current.entries.push(entry);
    byTip.set(entry.tipId, current);
  }
  const tips: TipEconomicResult[] = [...byTip.entries()].map(
    ([tipId, group]) => {
      const relevant = selectAnalyzers(group.decisionKey, group.entries, metrics);
      const opportunities = group.entries.filter(
        (entry) => entry.kind === "opportunity",
      ).length;
      const executions = group.entries.filter(
        (entry) =>
          entry.kind === "action_batch" &&
          entry.results?.some((result) => result.ok),
      ).length;
      const utilized = relevant.reduce(
        (sum, finding) => sum + finding.utilizationCount,
        0,
      );
      const values = relevant
        .map((finding) => finding.localNetValue)
        .filter((value): value is number => value != null);
      return {
        tipId,
        decisionKey: group.decisionKey,
        findings: relevant,
        opportunityCount: opportunities,
        executionCount: executions,
        utilizationCount: utilized,
        localNetValue:
          values.length > 0 ? values.reduce((a, b) => a + b, 0) : null,
      };
    },
  );
  return {
    version: 1,
    gameId: input.ledger.gameId,
    generatedAt: new Date().toISOString(),
    terminalMetrics: metrics,
    analyzers,
    tips,
  };
}

export function analyzeStorage(
  entries: DecisionLedgerEntry[],
  terminal: Record<string, number | null>,
): EconomicFinding {
  const batches = actionBatches(entries, ["buy_silo"]);
  const utilized = batches.filter((entry) => stateIncrease(entry, "oilStored")).length;
  const avoidedSpill = batches.filter(
    (entry) =>
      entry.before?.anyNearSpill === true &&
      entry.after?.anyNearSpill === false,
  ).length;
  const spend = estimatedSpend(batches);
  const fine = terminal.spillageFine;
  return finding("storage", entries, batches, utilized + avoidedSpill, {
    spend,
    spillageFine: fine,
    avoidedSpillWindows: avoidedSpill,
  }, spend == null ? null : -spend - (fine ?? 0), [
    "Storage value counts observed inventory use and near-spill resolution.",
    "Unobserved counterfactual sale timing is not credited.",
  ]);
}

export function analyzePipe(
  entries: DecisionLedgerEntry[],
  terminal: Record<string, number | null>,
): EconomicFinding {
  const batches = actionBatches(entries, [
    "buy_pipe",
    "upgrade_pipe",
    "toggle_elbow",
  ]);
  const connected = batches.filter(
    (entry) =>
      stateIncrease(entry, "producingWellCount") ||
      stateIncrease(entry, "wellsHitCount") ||
      stateIncrease(entry, "sumPipeFlowOil"),
  ).length;
  const spend = estimatedSpend(batches);
  return finding(
    "pipe",
    entries,
    batches,
    connected,
    {
      spend,
      productiveConnections: connected,
      oilDepletedBonus: terminal.oilDepletedBonus,
    },
    spend == null ? null : -spend,
    [
      "Pipe reuse is credited only when flow or connected-well telemetry increases.",
      "Future production value remains outside the local window.",
    ],
  );
}

export function analyzeExploration(
  entries: DecisionLedgerEntry[],
  terminal: Record<string, number | null>,
): EconomicFinding {
  const batches = actionBatches(entries, [
    "buy_dowser",
    "buy_mole",
    "buy_scanner",
  ]);
  const discoveries = batches.filter(
    (entry) =>
      stateIncrease(entry, "wellsKnownCount") ||
      stateIncrease(entry, "wellsHitCount"),
  ).length;
  const spend = estimatedSpend(batches);
  return finding(
    "exploration",
    entries,
    batches,
    discoveries,
    { spend, discoveries, allOilSoldBonus: terminal.allOilSoldBonus },
    spend == null ? null : -spend,
    [
      "Exploration gets utilization only from newly observed or contacted wells.",
      "No-opportunity games do not count as negative evidence.",
    ],
  );
}

export function analyzePricing(
  entries: DecisionLedgerEntry[],
  terminal: Record<string, number | null>,
): EconomicFinding {
  const batches = actionBatches(entries, ["assign_wagon_company"]);
  const higherPriceAssignments = batches.filter((entry) => {
    const before = entry.before;
    if (!before || before.leftPrice == null || before.rightPrice == null) {
      return false;
    }
    const higherPriceCompany =
      before.leftPrice >= before.rightPrice ? 0 : 1;
    return entry.actions?.some((action) => {
      if (action.op !== "assign_wagon_company" || action.delta !== 1) return false;
      return action.company === higherPriceCompany;
    });
  }).length;
  return finding(
    "pricing",
    entries,
    batches,
    higherPriceAssignments,
    {
      income: terminal.income,
      higherPriceAssignments,
    },
    null,
    [
      "Assignments are scored for choosing the currently higher displayed price.",
      "Income is reported but not wholly attributed to one pricing decision.",
    ],
  );
}

export function analyzeCashflow(
  entries: DecisionLedgerEntry[],
  terminal: Record<string, number | null>,
): EconomicFinding {
  const batches = actionBatches(entries, [
    "take_loan",
    "buy_wagon",
    "buy_rig",
    "buy_silo",
  ]);
  const states = entries
    .flatMap((entry) => [entry.before, entry.after])
    .filter((state): state is StateDigest => Boolean(state));
  const cashValues = states
    .map((state) => state.money)
    .filter((value): value is number => value != null);
  const minimumCash = cashValues.length > 0 ? Math.min(...cashValues) : null;
  const loans = batches
    .flatMap((entry) => entry.actions ?? [])
    .filter((action) => action.op === "take_loan").length;
  return finding(
    "cashflow",
    entries,
    batches,
    batches.filter((entry) => entry.after?.money != null).length,
    {
      minimumCash,
      loans,
      interest: terminal.interest,
      profit: terminal.profit,
    },
    terminal.interest == null ? null : -terminal.interest,
    [
      "Cashflow guardrail tracks minimum observed cash and interest.",
      "A loan is not automatically negative if it prevents a deadlock.",
    ],
  );
}

function selectAnalyzers(
  decisionKey: string,
  entries: DecisionLedgerEntry[],
  metrics: Record<string, number | null>,
): EconomicFinding[] {
  const key = decisionKey.toLowerCase();
  if (key.includes("storage") || key.includes("silo")) {
    return [analyzeStorage(entries, metrics)];
  }
  if (key.includes("pipe") || key.includes("well_reuse")) {
    return [analyzePipe(entries, metrics)];
  }
  if (key.includes("explor") || key.includes("scan")) {
    return [analyzeExploration(entries, metrics)];
  }
  if (key.includes("price") || key.includes("sell")) {
    return [analyzePricing(entries, metrics)];
  }
  if (key.includes("cash") || key.includes("loan") || key.includes("invest")) {
    return [analyzeCashflow(entries, metrics)];
  }
  return [
    analyzeStorage(entries, metrics),
    analyzePipe(entries, metrics),
    analyzeExploration(entries, metrics),
    analyzePricing(entries, metrics),
    analyzeCashflow(entries, metrics),
  ];
}

function actionBatches(
  entries: DecisionLedgerEntry[],
  ops: string[],
): DecisionLedgerEntry[] {
  const allowed = new Set(ops);
  return entries.filter(
    (entry) =>
      entry.kind === "action_batch" &&
      entry.actions?.some((action) => allowed.has(action.op)),
  );
}

function stateIncrease(
  entry: DecisionLedgerEntry,
  key: keyof StateDigest,
): boolean {
  const before = entry.before?.[key];
  const after = entry.after?.[key];
  return (
    typeof before === "number" &&
    typeof after === "number" &&
    after > before
  );
}

function estimatedSpend(entries: DecisionLedgerEntry[]): number | null {
  let total = 0;
  let measured = 0;
  for (const entry of entries) {
    if (entry.before?.money == null || entry.after?.money == null) continue;
    total += Math.max(0, entry.before.money - entry.after.money);
    measured += 1;
  }
  return measured > 0 ? total : null;
}

function finding(
  analyzer: EconomicAnalyzerKind,
  entries: DecisionLedgerEntry[],
  batches: DecisionLedgerEntry[],
  utilizationCount: number,
  metrics: Record<string, number | null>,
  localNetValue: number | null,
  reasons: string[],
): EconomicFinding {
  const opportunities = entries.filter(
    (entry) => entry.kind === "opportunity",
  ).length;
  const successful = batches.filter((entry) =>
    entry.results?.some((result) => result.ok),
  ).length;
  const confidence =
    successful >= 3 && localNetValue != null
      ? "high"
      : successful > 0
        ? "medium"
        : "low";
  return {
    analyzer,
    opportunityCount: opportunities,
    executionCount: successful,
    utilizationCount,
    localNetValue,
    confidence,
    metrics,
    reasons,
  };
}

function excerptMetrics(state: unknown): Record<string, number | null> {
  const root = object(state);
  const values = object(root.values);
  const excerpt = object(values.excerpt);
  const source = Object.keys(excerpt).length > 0 ? excerpt : values;
  return {
    profit: finite(source.profit),
    income: finite(source.income),
    spendings: finite(source.spendings),
    spillageFine: finite(source.spillageFine),
    interest: finite(source.interest) ?? finite(source.interestPaid),
    oilDepletedBonus: finite(source.oilDepletedBonus),
    allOilSoldBonus: finite(source.allOilSoldBonus),
  };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
