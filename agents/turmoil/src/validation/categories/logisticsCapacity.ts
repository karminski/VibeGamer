import type { GameAction, OpsSignals } from "../../game/types.js";
import { isLogisticsResponse } from "../contracts.js";

export function logisticsRisky(signals: OpsSignals): boolean {
  return (
    signals.anyNearSpill === true ||
    finite(signals.maxOverflowTimer) > 0 ||
    finite(signals.maxRigOilFill) >= 0.85
  );
}

export function logisticsResponseIn(
  actions: GameAction[],
): boolean {
  return actions.some(isLogisticsResponse);
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
