/** Instant game actions (OilField + menu UI). */
export type GameActionOp =
  | "buy_rig"
  | "buy_silo"
  | "buy_wagon"
  | "upgrade_wagon"
  | "buy_dowser"
  | "buy_mole"
  | "buy_pipe"
  | "toggle_elbow"
  | "upgrade_pipe"
  | "assign_wagon_company"
  | "buy_scanner"
  | "take_loan"
  | "upgrade_drill"
  | "open_single_player"
  | "cancel_resume"
  | "randomize_seed"
  | "set_seed"
  | "clear_seed"
  | "seed_digit"
  | "start_single_game"
  | "select_area"
  | "close_overlay"
  | "continue"
  | "abandon_level"
  | "quit_to_menu"
  | "pause"
  | "unpause"
  | "toggle_pause"
  | "set_time_scale"
  | "clear_plan";

export interface GameAction {
  id?: string;
  op: GameActionOp | string;
  x?: number;
  depth?: number;
  fromElbow?: number;
  toX?: number;
  toDepth?: number;
  toWell?: number;
  elbow?: number;
  /** Pipe index for upgrade_pipe (thicken) */
  pipe?: number;
  /** Rig index for upgrade_drill (rock drill) */
  rig?: number;
  /** Company index for assign_wagon_company: 0=left, 1=right */
  company?: number;
  /** +1 assign more wagons to company; -1 unassign */
  delta?: number;
  /** How many ±1 steps for assign_wagon_company (default 1, max 16); loan units for take_loan (default 1) */
  count?: number;
  /** Scanner charge time (game StillTime units); 0 = base radius */
  stillTime?: number;
  /** set_seed: full digit string */
  seed?: string;
  /** seed_digit: 0..9 */
  digit?: number;
  /** select_area: land seedIndex */
  seedIndex?: number;
  /** set_time_scale */
  scale?: number;
  /** Deferred plan: run after these action ids succeeded */
  after?: string[];
  /** Deferred plan wait: pending_empty | pipe_done:N | day_plus:N | ... */
  wait?: string;
  [key: string]: unknown;
}

export interface ActionResult {
  id?: string | null;
  op?: string | null;
  ok: boolean;
  error?: string | null;
  detail?: string | null;
}

export interface OpsSignals {
  anyNearSpill?: boolean;
  maxRigOilFill?: number;
  maxOverflowTimer?: number;
  sumPipeFlowOil?: number;
  wagonCount?: number;
  producingRigCount?: number;
  /** Wells currently connected with remaining oil supply (not historical hits). */
  producingWellCount?: number;
  /** Historical well contacts (may include depleted). */
  wellsHitCount?: number;
  upgradingPipeCount?: number;
}

export interface GameStateValues extends Record<string, unknown> {
  money?: number;
  day?: number;
  totalDays?: number;
  wagonCount?: number;
  oilStored?: number;
  opsSignals?: OpsSignals;
  excerpt?: Record<string, unknown>;
}

export interface GameState {
  schemaVersion?: number;
  capturedAt?: string;
  screen?: {
    id?: string;
    name?: string;
    phase?: string;
  };
  /** True on LevelExcerpt end — stop OilField acting */
  terminal?: boolean;
  /** In-flight pipes/dowsers/moles/upgrades (compact state) */
  pending?: Array<Record<string, unknown>>;
  view?: string;
  values?: GameStateValues;
  actions?: Array<{
    id?: string;
    label?: string;
    enabled?: boolean;
    reason?: string;
  }>;
  raw?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HealthResponse {
  ok: boolean;
  plugin?: string;
  game?: string;
  actions?: boolean;
  decisionHud?: boolean;
}

/** Structured per-step decision shown as an in-game chat bubble. */
export interface AgentDecision {
  step?: number;
  title: string;
  goal?: string;
  actions?: string[];
  why?: string;
  mood?: "explore" | "exploit" | "sell" | "wait" | "abandon" | string;
  at?: string;
}

/** Latest LLM turn stats for the in-game decision HUD footer. */
export interface AgentLlmStats {
  step?: number;
  totalTokens?: number;
  prefillTokens?: number;
  decodeTokens?: number;
  prefillTokPerSec?: number | null;
  decodeTokPerSec?: number | null;
  at?: string;
}
