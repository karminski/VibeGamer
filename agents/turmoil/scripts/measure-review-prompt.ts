/**
 * Rough size of a review user prompt from a finished run's artifacts.
 * Usage: npx tsx scripts/measure-review-prompt.ts [runDir]
 */
import fs from "node:fs";
import path from "node:path";

const runDir =
  process.argv[2] ??
  (() => {
    const root = path.resolve("logs/runs");
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    return path.join(root, dirs[dirs.length - 1]!);
  })();

function sizeOf(name: string): number {
  const p = path.join(runDir, name);
  return fs.existsSync(p) ? fs.statSync(p).size : 0;
}

function truncateJson(value: unknown, max: number): { chars: number; truncated: boolean } {
  const full = JSON.stringify(value ?? null);
  return { chars: Math.min(full.length, max), truncated: full.length > max };
}

const terrainPath = path.join(runDir, "review-terrain.json");
const eventsPath = path.join(runDir, "events.jsonl");
const terrain = fs.existsSync(terrainPath)
  ? JSON.parse(fs.readFileSync(terrainPath, "utf8"))
  : null;
const t = truncateJson(terrain, 16000);

console.log("run", runDir);
console.log("files", {
  reviewTerrainBytes: sizeOf("review-terrain.json"),
  messagesBytes: sizeOf("messages.json"),
  reviewJsonBytes: sizeOf("review.json"),
});
console.log("reviewTerrainInPrompt", t);

if (fs.existsSync(eventsPath)) {
  const lines = fs.readFileSync(eventsPath, "utf8").trim().split(/\n/);
  const reqs = lines
    .filter((l) => l.includes('"event":"llm_request"'))
    .map((l) => JSON.parse(l) as {
      step?: number;
      lastPromptTokens?: number;
      estimateTokens?: number;
      ts?: string;
    });
  const retries = lines.filter((l) => l.includes("llm_retry"));
  console.log("llm_request last5", reqs.slice(-5));
  console.log("llm_retry count", retries.length);
  console.log("llm_retry last", retries.slice(-2));
}
