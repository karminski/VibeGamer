import type { GameAction, OpsSignals } from "../game/types.js";

export const LOGISTICS_RESPONSE_OPS = new Set([
  "buy_wagon",
  "upgrade_wagon",
  "buy_silo",
  "toggle_elbow",
  "assign_wagon_company",
]);

export function isLogisticsResponse(action: GameAction): boolean {
  return LOGISTICS_RESPONSE_OPS.has(String(action.op));
}

export function hasLongTimeAdvance(action: GameAction): boolean {
  return (
    typeof action.wait === "string" &&
    (action.wait.startsWith("day_plus:") || action.wait.startsWith("day_at:"))
  );
}

export function readOpsSignals(state: unknown): OpsSignals | null {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  const raw = values?.opsSignals;
  if (!raw || typeof raw !== "object") return null;
  return raw as OpsSignals;
}

export function readDay(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  return typeof values?.day === "number" && Number.isFinite(values.day)
    ? values.day
    : null;
}
