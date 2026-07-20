import type {
  ActionResult,
  AgentDecision,
  AgentLlmStats,
  GameAction,
  GameState,
  HealthResponse,
} from "./types.js";

/**
 * Abstraction over Turmoil Observer HTTP (or mocks).
 * Agent code must depend on this interface only.
 */
export interface GameOps {
  health(): Promise<HealthResponse>;
  /** Compact by default. Pass views e.g. ["terrain"], ["pipes","wells"], or ["full"]. */
  getState(views?: string[]): Promise<GameState>;
  submitActions(actions: GameAction[]): Promise<ActionResult[]>;
  /** Push a structured decision bubble into the in-game HUD. */
  publishDecision(decision: AgentDecision): Promise<{ ok: boolean; error?: string }>;
  /** Update the LLM token / TPS footer under the decision bubbles. */
  publishLlmStats(stats: AgentLlmStats): Promise<{ ok: boolean; error?: string }>;
}
