import fs from "node:fs";
import path from "node:path";
import { config } from "../src/config.js";
import { replayMemory } from "../src/memory/replayMemory.js";

const args = process.argv.slice(2);
const repair = args.includes("--repair");
const target = args.find((arg) => !arg.startsWith("-"));
if (!target) {
  throw new Error(
    "Usage: npm run memory:verify -- <session-id-or-path> [--repair]",
  );
}
const direct = path.resolve(target);
const memoryDir = fs.existsSync(direct)
  ? direct
  : path.join(config.agentMemoryDir, "sessions", target);
if (!fs.existsSync(memoryDir)) {
  throw new Error(`Memory session not found: ${memoryDir}`);
}

const result = replayMemory(memoryDir, { repair });
console.log(
  JSON.stringify(
    {
      memoryDir,
      repair,
      duplicateEventIds: result.duplicateEventIds,
      invalidEvents: result.invalidEvents,
      snapshotMatches: result.snapshotMatches,
      hypothesisCount: result.hypotheses.hypotheses.length,
      tipCount: result.tips.tips.length,
    },
    null,
    2,
  ),
);
if (result.duplicateEventIds.length > 0 || result.invalidEvents.length > 0) {
  process.exitCode = 1;
}
