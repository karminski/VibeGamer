import type { GameAction } from "../../game/types.js";

export interface PriceSnapshot {
  spread: number;
  higherCompany: number;
  higherWagons: number;
  lowerWagons: number;
}

export function readPriceSnapshot(state: unknown): PriceSnapshot | null {
  if (!state || typeof state !== "object") return null;
  const values = (state as { values?: Record<string, unknown> }).values;
  const field =
    values?.field && typeof values.field === "object"
      ? (values.field as Record<string, unknown>)
      : null;
  const companies = Array.isArray(field?.companies) ? field.companies : [];
  const rows = companies
    .map((entry) =>
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : null,
    )
    .filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) &&
        typeof entry?.id === "number" &&
        typeof entry?.oilPrice === "number",
    );
  if (rows.length < 2) return null;
  rows.sort((a, b) => Number(b.oilPrice) - Number(a.oilPrice));
  return {
    spread: Number(rows[0].oilPrice) - Number(rows[1].oilPrice),
    higherCompany: Number(rows[0].id),
    higherWagons: finite(rows[0].wagonsOperating),
    lowerWagons: finite(rows[1].wagonsOperating),
  };
}

export function assignsHigherPrice(
  action: GameAction,
  company: number,
): boolean {
  return (
    action.op === "assign_wagon_company" &&
    action.company === company &&
    typeof action.delta === "number" &&
    action.delta > 0
  );
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
