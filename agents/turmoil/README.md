# Turmoil Agent

TypeScript agent that plays Turmoil through the Observer HTTP API (`GameOps`).

## Setup

```bash
cp ../../env/.env.example ../../env/.env
# edit OPENAI_API_KEY (from https://platform.kimi.com/console/api-keys )
# OPENAI_BASE_URL defaults to https://api.moonshot.ai/v1
# CN keys may need https://api.moonshot.cn/v1

npm install
npm start
# or:
npm start -- "Observe the oil field and drill toward a known well if affordable"
```

If you see `401 Invalid Authentication`, the key was rejected by Moonshot/Kimi (not the game). Create a new key and update `env/.env`.

## Infinite autoplay

Outer orchestrator: explore (random seed) → review (0–3 hypotheses) → per-item gates → queue `await_validate` → later loops validate **one active hypothesis per game** → on accept enter playbook immediately; inconclusive goes to Retry Reviewer (optional same-seed retry). Legacy `provisionally_validated` rows may still run cross-seed confirm.

```bash
# Raise steps for full runs, e.g. AGENT_MAX_STEPS=200 in env/.env
npm run autoplay -- --fresh              # new memory session from zero
npm run autoplay -- --fresh my-exp       # named new session
npm run autoplay -- --memory my-exp      # continue existing session
npm run autoplay -- --list               # list sessions
npm run autoplay -- --seed 0123456789    # single-seed refinement (10 digits)
npm run autoplay -- --fresh grind --seed 0123456789
npm run autoplay -- --memory my-exp --seed 0123456789
# Interactive (TTY): prompts to continue or create new
npm run autoplay
```

### Single-seed refinement (`--seed`)

When `--seed <10 digits>` is set:

- Ordinary **explore** boots with that fixed seed every loop (no `randomize_seed`).
- **Tip** A/B/C bundles also use the requested seed (not the last game row), so a legacy cross-seed confirm game cannot pollute Tip validation.
- **Hypothesis** same-seed validate still uses each hypothesis’s source seed; legacy **cross-seed confirm** may temporarily leave the requested seed.
- The same memory session may mix seeds; startup only **warns** if history contains other seeds (does not refuse).
- Strategy-only memory still applies: no well coordinates / map backdoor paths in hypotheses or tips.
- Game/iteration rows mark `fixedSeedRefinement: true` for explore/Tip games under this mode; `seed_mode_started` is appended once at boot.

Without `--seed`, explore remains random as before.

Stop: **Ctrl+C** once = finish the current agent step then exit; **Ctrl+C** again = force exit immediately.

Memory lives under `agents/turmoil/memory/sessions/<id>/` (`hypotheses.json`, `tips.json`, `tip-validation-manifests.json`, `games.jsonl`, `iterations.jsonl`). Each autoplay process picks one session; it does **not** auto-append to a global memory.

| Env | Default | Meaning |
| --- | --- | --- |
| `LLM_MAX_RETRIES` | `5` | Extra LLM HTTP attempts after 4xx/5xx (except 401/403) or network errors |
| `LLM_RETRY_INTERVAL_SEC` | `10` | Fixed wait between LLM retries (seconds) |
| `LLM_REQUEST_TIMEOUT_MS` | `300000` | Per-attempt LLM HTTP timeout (ms); covers play/compress/review |
| `AGENT_COMPRESS_SEGMENT_TOKENS` | `12000` | Max tokens per streamed compress segment (then merge) |
| `AGENT_MAX_GAMES` | `0` | Stop after N play sessions; `0` = infinite |
| `AGENT_TIME_BUDGET_HOURS` | `0` | Wall-clock stop after N hours; `0` = no limit |
| `AGENT_HIDDEN_SEEDS` | | Comma-separated held-out seeds for host-only hidden eval |
| `AGENT_SELECTION_SEEDS` | | Optional selection seed list |
| `AGENT_HIDDEN_EVAL_EVERY_N` | `5` | Run playbook-only `hidden_eval` after every N learning games |
| `AGENT_HIDDEN_EVAL_ENABLED` | `true` | Master switch for hidden evaluation |
| `AGENT_SKILLOPT_INJECT_BEST` | `true` | Prefer `skills/best_skill.md` in explore/hidden |
| `AGENT_SKILLOPT_TRIGGER_GAMES` | `20` | Offline optimize eligible after N games since last run |
| `AGENT_SKILLOPT_MIN_FAILURES` | `6` | Min failure trajectories before patch |
| `AGENT_SKILLOPT_BATCH_SIZE` | `40` | Max harvested trajectories per step |
| `AGENT_SKILLOPT_MINIBATCH_SIZE` | `8` | Reflect group size M |
| `AGENT_SKILLOPT_EDIT_BUDGET` | `4` | Max edits L per step |
| `AGENT_TERMINAL_CURVE` | `true` | Print ASCII score curve after each autoplay game |
| `AGENT_TERMINAL_CURVE_WIDTH` | `48` | Chart x-window (last N points) |
| `AGENT_TERMINAL_CURVE_HEIGHT` | `8` | Chart rows |
| `AGENT_MEMORY_DIR` | `agents/turmoil/memory` | Parent of `sessions/` |
| `AGENT_MEMORY_SESSION` | | If set, continue that session (non-interactive) |
| `AGENT_BOOT_TIMEOUT_MS` | `60000` | Menu → OilField wait |
| `AGENT_INTER_GAME_DELAY_MS` | `2000` | Pause between cycles |
| `AGENT_HYPOTHESIS_BUDGET_CHARS` | `6000` | Max injected hypothesis text |
| `AGENT_TIP_RISK_BUDGET_RATIO` | `0.1` | Maximum expected profit regression for one Tip bundle |
| `AGENT_TIP_MINIMUM_CASH` | `100` | Hard cash floor injected into Tip validation games |
| `AGENT_TIP_MIN_LOCAL_TIPS` | `1` | Min local tips to plan a tip_validate batch (cold-start) |
| `AGENT_SCHED_FAIRNESS` | `true` | Yield tip_validate to pending hypothesis work after N tip games |
| `AGENT_SCHED_TIP_GAMES_BEFORE_HYPOTHESIS` | `3` | Tip games allowed before forcing hypothesis validate/retry |
| `AGENT_ANTICHEAT_REWRITE_ONCE` | `true` | Allow one rewrite after anti-cheat fail |
| `AGENT_AUTO_PAUSE` | `true` | Pause game clock during LLM think; unpause after play/plan batches |

Deadlock escape: agent may `submit_actions` with `op: "abandon_level"` to quit OilField early.

In-game decision bubbles: attach optional `decision` on `submit_actions` / `get_state` (same tool call) → `POST /agent/decision` → Observer HUD (last 5). The old standalone `publish_decision` tool is not exposed to the model. Requires Observer **0.4.0+** (`decisionHud` + `planQueue` + `timeControl` on `/health`). Close the game before rebuilding/redeploying the DLL.

Time control + plan queue (P0/P1): `pause`/`unpause`/`set_time_scale`; deferred actions use `after` + `wait` (see `docs/plans/2026-07-16-action-plan-queue-design.md`). Compact state exposes `planQueue[]`.

Requires Observer plugin with UI actions (`open_single_player`, `randomize_seed`, `set_seed`, `start_single_game`, `continue`, `abandon_level`, …). Rebuild/redeploy the DLL if the game was running during build.

## Validation guardrails

New review candidates include a structured `validationSpec`. During validate runs,
the deterministic supervisor watches compact `values.opsSignals`, records policy
triggers/responses, and blocks long time advances while a required response is
outstanding. Evaluators currently cover `logistics_capacity` and `pricing_timing`.
Unsupported topics are retained as `backlog` instead of being rewritten as logistics.

- `validated`: **OR promotion** — same-seed causal accept **or** (legacy) cross-seed compliance accept enters the playbook.
- `provisionally_validated`: legacy mid-state; new same-seed accepts skip this and go straight to `validated`. Remaining provisional rows may still be drained via cross-seed confirm.
- `rejected`: policy was executed but its metric or guardrail failed.
- `inconclusive`: policy was not exercised, telemetry was unavailable, execution was noncompliant, or the pre-intervention trajectory diverged.

Retry / lifetime policy:

- Infra/boot failures: framework retries boot once inline; they do not consume validate / policy retry budget (WAL intent is cleared and the hypothesis is requeued).
- Confounded / noncompliant: independent Retry Reviewer may choose `retry_same`, `switch_seed`, `revise`, or `archive`.
- On resume: recover stranded `validating` → stranded `await_retry_review` → authorized retries → legacy cross-seed → queued `await_validate` → new explore.
- Validation counters use WAL-style post-commit: `beginValidateAttempt` only writes `activeValidationAttempt`; `validateAttemptCount` / `policyRetryCount` increase when the validate game finishes and settles.
- Review may propose up to **3** candidates per explore; backlog / failed gates on one item do not block siblings.
- Same-seed policy retries: at most one extra attempt after the first validate **within** the lifetime cap.
- Lifetime same-seed validates: `validateAttemptCount` / `maxValidateAttempts` (default **2**, committed finishes only). `revise` does **not** reset this counter.
- Worst-case games after one explore: up to 3 candidates × 2 validates each (plus optional legacy cross-seed).
- Cross-seed confirmation (legacy drain) compares only trigger/compliance, never absolute profit or opening trajectories across maps.

Context compression pins supervisor facts. Missing signals remain `unknown`;
`oilStored=0` is never treated as proof of zero historical spillage.

Tip memory is separate from whole-game hypotheses. Ordinary explore games inject
matching `active/contextual` Tips and may only demote them from passive evidence.
Dedicated `tip_validate` batches run same-seed Control A and Treatment B, adding
an adaptive discriminator C only when needed. A batch has at most one global
trajectory Tip, compatible local Tips, a default 10% risk budget, and a
three-game hard limit. Host-only `tipAttribution` is stripped before HTTP.
Terminal code evaluates Storage, Pipe, Exploration, Pricing, and Cashflow; the
LLM explains confounding but cannot write confidence or force promotion.

Hypothesis memory v4 separates:

- Playbook: only fully validated strategies injected into normal gameplay.
- Experiment ledger: every outcome, failure reason, evidence, and separate policy/infra/cross-seed budgets for Review.
- Research agenda: authorized same-seed retries, cross-seed confirm queue, and topic saturation.
- Backlog: useful topics without an evaluator.
- Lifecycle counters on each hypothesis: `bornAtGameIndex` (created after which session game), `gameCount` (how many games touched it), `lastGameIndex`, plus lifetime `validateAttemptCount`. Each `games.jsonl` row also has `gameIndex`.

Seeds are canonical 10-character strings captured from the menu. Runtime numeric
seed values never overwrite that text; legacy short seeds are reconstructed only
during migration and marked as reconstructed.

```bash
npm run verify:validation
npm run verify:seed
npm run verify:seed-mode
npm run verify:ledger
npm run verify:review-context
npm run verify:dedupe
npm run verify:retry-policy
npm run verify:cross-seed
npm run verify:batch-review
npm run verify:batch-queue
npm run verify:tips
npm run verify:p1
npm run verify:p2
# Offline skill optimize (after enough games):
# npm run skillopt:offline -- --memory <sessionId> --force
npm run memory:reanalyze -- turn-2
# Explicitly rewrite the session only when intended:
npm run memory:reanalyze -- turn-2 --apply
```

## Context compression (Scheme A)

When prompt tokens grow past a threshold, the loop summarizes older turns and keeps only recent ones:

| Env | Default | Meaning |
| --- | --- | --- |
| `AGENT_COMPRESS_TRIGGER_TOKENS` | `64000` | Hard limit; use deterministic local compaction if the background summary is not ready |
| `AGENT_COMPRESS_SOFT_RATIO` | `0.50` | Start background compression at this fraction of the hard limit |
| `AGENT_COMPRESS_LOOKAHEAD_TURNS` | `2` | Also start when EWMA token growth predicts the hard limit this many turns ahead |
| `AGENT_COMPRESS_KEEP_TURNS` | `4` | Keep this many recent assistant+tool rounds after compress |
| `AGENT_COMPRESS_DUMP` | `false` | Also write `step-NN-precompress-messages.json` |

Compression snapshots an immutable prefix in the background. A completed summary is applied only between turns, preserving every message appended after the snapshot. If the hard limit arrives first, the loop cancels the background request and immediately keeps deterministic state facts plus recent turns. Events include `background_compress_started`, `background_compress_ready`, `background_compress_applied`, and `context_compress_deterministic`. Summary text: `step-NN-compress.md`.

## Logs

Each `npm start` / autoplay game writes a run folder:

```text
agents/turmoil/logs/runs/<yyyyMMdd-HHmmss-mmm>/
  events.jsonl     # structured events (llm / tool / failures)
  summary.json     # ok + final text path
  messages.json    # full chat transcript (incl. reasoning_content)
  goal.txt
  final.txt
  step-NN-reasoning.txt / step-NN-content.txt
```

Autoplay also appends under the chosen session:

```text
agents/turmoil/memory/sessions/<id>/
  meta.json
  hypotheses.json
  tips.json
  tip-validation-manifests.json
  games.jsonl
  iterations.jsonl  # includes append-only memory_audit events
```

Console mirrors the same events. Use `events.jsonl` to find `actions_partial_failure`, `llm_error`, or weak tool use.

Requires the game running with `VibeGamer.Turmoil.Observer` (v0.2+) so `POST /actions` works.

See [docs/plans/2026-07-14-turmoil-agent-mvp-design.md](../../docs/plans/2026-07-14-turmoil-agent-mvp-design.md) and [docs/plans/2026-07-15-infinite-autoplay-design.md](../../docs/plans/2026-07-15-infinite-autoplay-design.md).
