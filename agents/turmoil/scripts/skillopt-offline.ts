/**
 * Offline Skill Optimizer (SkillOpt-style).
 *
 * Usage:
 *   npm run skillopt:offline -- --memory <sessionId>
 *   npm run skillopt:offline -- --dir path/to/session --force
 *   npm run skillopt:offline -- --memory <id> --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import { config } from "../src/config.js";
import { runSkillOptOffline } from "../src/skillopt/runOffline.js";

function parseArgs(argv: string[]): {
  memory?: string;
  dir?: string;
  force: boolean;
  dryRun: boolean;
} {
  let memory: string | undefined;
  let dir: string | undefined;
  let force = false;
  let dryRun = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--memory" || a === "-m") {
      memory = argv[++i];
    } else if (a === "--dir") {
      dir = argv[++i];
    } else if (a === "--force") {
      force = true;
    } else if (a === "--no-dry-run") {
      dryRun = false;
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    }
  }
  return { memory, dir, force, dryRun };
}

function printHelp(): void {
  console.log(`Offline Skill Optimizer

  --memory <id>   Session id under AGENT_MEMORY_DIR/sessions/<id>
  --dir <path>    Absolute/relative session directory
  --force         Ignore trigger thresholds
  --dry-run       Deterministic reflect (default; no extra LLM)
  --no-dry-run    Reserved for future LLM reflect path (still gate-local)

Env: AGENT_SKILLOPT_* (see env/.env.example)
`);
}

function resolveSessionDir(args: ReturnType<typeof parseArgs>): string {
  if (args.dir) {
    const resolved = path.resolve(args.dir);
    if (!fs.existsSync(resolved)) {
      throw new Error(`session dir not found: ${resolved}`);
    }
    return resolved;
  }
  if (args.memory) {
    const resolved = path.join(
      config.agentMemoryDir,
      "sessions",
      args.memory,
    );
    if (!fs.existsSync(resolved)) {
      throw new Error(`session not found: ${resolved}`);
    }
    return resolved;
  }
  throw new Error("provide --memory <id> or --dir <path>");
}

const args = parseArgs(process.argv.slice(2));
const sessionDir = resolveSessionDir(args);

const result = runSkillOptOffline(sessionDir, {
  triggerGames: config.agentSkilloptTriggerGames,
  minFailures: config.agentSkilloptMinFailures,
  batchSize: config.agentSkilloptBatchSize,
  minibatchSize: config.agentSkilloptMinibatchSize,
  editBudget: config.agentSkilloptEditBudget,
  maxChars: config.agentSkilloptMaxChars,
  hiddenRegressionMax: config.agentSkilloptHiddenRegressionMax,
  failureOnly: config.agentSkilloptFailureOnly,
  force: args.force,
  dryRun: args.dryRun,
});

console.log(
  JSON.stringify(
    {
      skipped: result.skipped,
      reason: result.reason,
      promoted: result.promoted,
      version: result.version,
      gateReason: result.gateReason,
      bestPath: result.bestPath,
      reportPath: result.reportPath,
      failures: result.harvest.failures.length,
      games: result.harvest.gameCount,
    },
    null,
    2,
  ),
);

if (result.skipped) process.exit(0);
if (!result.promoted) {
  console.error(`[skillopt] candidate rejected: ${result.gateReason}`);
  process.exit(2);
}
console.log(`[skillopt] promoted v${result.version} → ${result.bestPath}`);
