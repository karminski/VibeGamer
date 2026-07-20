/**
 * Fact-only action failure ledger.
 * Records failed parameter combos + reasons. Does not block retries or suggest alternatives.
 */

export type FailureEntry = {
  op: string;
  error: string;
  detail?: string | null;
  /** Stable fingerprint of the parameter combo (excludes id/wait/after). */
  fingerprint: string;
  /** Coarse game fingerprint when recorded (day/money/producingWellCount). */
  stateKey: string;
  step: number;
};

const PARAM_KEYS = [
  "fromElbow",
  "toWell",
  "toX",
  "toDepth",
  "x",
  "depth",
  "pipe",
  "elbow",
  "rig",
  "company",
  "delta",
  "count",
  "stillTime",
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function fingerprintAction(action: Record<string, unknown>): string {
  const op = typeof action.op === "string" ? action.op : "?";
  const parts: string[] = [op];
  for (const key of PARAM_KEYS) {
    if (action[key] === undefined || action[key] === null) continue;
    parts.push(`${key}=${JSON.stringify(action[key])}`);
  }
  return parts.join("|");
}

export function stateKeyFromGameState(state: unknown): string {
  if (!isRecord(state)) return "unknown";
  const values = isRecord(state.values) ? state.values : state;
  const ops = isRecord(values.opsSignals) ? values.opsSignals : {};
  const day = values.day ?? "?";
  const money = values.money ?? "?";
  const producing = ops.producingWellCount ?? "?";
  const hit = ops.wellsHitCount ?? "?";
  return `day=${day}|money=${money}|producing=${producing}|hit=${hit}`;
}

export class ActionFailureLedger {
  private readonly entries: FailureEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 48) {
    this.maxEntries = maxEntries;
  }

  noteFailures(
    step: number,
    stateKey: string,
    results: Array<Record<string, unknown>>,
    submittedActions?: Array<Record<string, unknown>>,
  ): void {
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || r.ok) continue;
      const error = typeof r.error === "string" ? r.error : "unknown_error";
      const op = typeof r.op === "string" ? r.op : String(submittedActions?.[i]?.op ?? "?");
      const source =
        (isRecord(submittedActions?.[i]) ? submittedActions![i] : null) ??
        ({ op, ...r } as Record<string, unknown>);
      const entry: FailureEntry = {
        op,
        error,
        detail: typeof r.detail === "string" ? r.detail : null,
        fingerprint: fingerprintAction({ ...source, op }),
        stateKey,
        step,
      };
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries);
      }
    }
  }

  /**
   * Failures whose stateKey still matches (same coarse world) — expose as facts only.
   */
  matchingForState(stateKey: string): FailureEntry[] {
    return this.entries.filter((e) => e.stateKey === stateKey);
  }

  all(): FailureEntry[] {
    return [...this.entries];
  }

  toPromptFacts(stateKey?: string): string {
    const list = stateKey ? this.matchingForState(stateKey) : this.entries;
    if (list.length === 0) {
      return "- actionFailureLedger: (empty)";
    }
    const lines = list.slice(-16).map((e) => {
      const detail = e.detail ? ` detail=${e.detail}` : "";
      return `- fail step=${e.step} ${e.fingerprint} → ${e.error}${detail}`;
    });
    return ["- actionFailureLedger (facts only; retries not blocked):", ...lines].join("\n");
  }
}

export function extractSubmittedActions(argsJson: string): Array<Record<string, unknown>> {
  try {
    const args = JSON.parse(argsJson || "{}") as { actions?: unknown };
    if (!Array.isArray(args.actions)) return [];
    return args.actions.filter(isRecord);
  } catch {
    return [];
  }
}
