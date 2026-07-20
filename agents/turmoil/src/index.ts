import { config } from "./config.js";
import { HttpGameOps } from "./game/HttpGameOps.js";
import { createLlmClient } from "./llm/client.js";
import { runAgentLoop } from "./agent/loop.js";
import { AgentLogger } from "./log/AgentLogger.js";

async function main(): Promise<void> {
  const log = AgentLogger.create({
    logRoot: config.agentLogDir,
    maxToolChars: config.agentLogMaxChars,
  });

  log.info("run_start", {
    runId: log.runId,
    runDir: log.runDir,
    envPath: config.envPath,
    model: config.openaiModel,
    baseUrl: config.openaiBaseUrl,
    gameBaseUrl: config.gameBaseUrl,
    dryRun: config.gameDryRun,
    userAgent: config.httpUserAgent,
    maxSteps: config.agentMaxSteps,
    // never log api key
    apiKeyLen: config.openaiApiKey.length,
  });

  const ops = new HttpGameOps(config);
  try {
    const health = await ops.health();
    log.info("game_health", health as unknown as Record<string, unknown>);
    if (!health.ok) {
      throw new Error(`Game health not ok: ${JSON.stringify(health)}`);
    }
  } catch (err) {
    log.error("game_health_failed", {
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const goal =
    process.argv.slice(2).join(" ").trim() ||
    "你在 Turmoil 中。用 get_state 观察油田，再执行若干合理的瞬时动作（例如买工具，或在负担得起时向已知井钻探）。最后用中文总结你做了什么以及新状态。思考与回复一律用中文。";

  log.info("user_goal", { goal });
  log.writeText("goal.txt", goal);

  const client = createLlmClient(config);
  let answer: string;
  let stopReason = "unknown";
  let failed = false;
  try {
    const result = await runAgentLoop({
      client,
      ops,
      cfg: config,
      userGoal: goal,
      log,
    });
    answer = result.finalText;
    stopReason = result.stopReason;
  } catch (err) {
    failed = true;
    const status = (err as { status?: number })?.status;
    const msg = err instanceof Error ? err.message : String(err);
    log.error("run_failed", {
      status,
      message: msg,
      type: (err as { error?: { type?: string } })?.error?.type,
    });
    if (status === 401 || /invalid.?authentication/i.test(msg)) {
      console.error(`
Authentication failed (401) talking to ${config.openaiBaseUrl}.
Your OPENAI_API_KEY / MOONSHOT_API_KEY was rejected by the server (key length=${config.openaiApiKey.length}).

Fix:
  1. Open https://platform.kimi.com/console/api-keys (or Moonshot console) and create a NEW key
  2. Put it in env/.env as OPENAI_API_KEY=sk-...  (no quotes)
  3. Match region: try OPENAI_BASE_URL=https://api.moonshot.ai/v1
     or for CN console keys: https://api.moonshot.cn/v1
  4. Re-run npm start

This is not a game/plugin issue — /health already succeeded.
Log dir: ${log.runDir}
`);
    }
    log.writeSummary({
      runId: log.runId,
      ok: false,
      error: msg,
      status,
      runDir: log.runDir,
    });
    throw err;
  }

  log.writeText("final.txt", answer);
  log.writeSummary({
    runId: log.runId,
    ok: !failed,
    stopReason,
    final: answer,
    runDir: log.runDir,
    eventsPath: log.jsonlPath,
  });

  console.log("\n=== Agent final ===\n");
  console.log(answer);
  console.log(`\n=== Logs ===\n${log.runDir}\n  events.jsonl  summary.json  messages.json  final.txt\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
