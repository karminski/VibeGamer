#!/usr/bin/env node
/**
 * Analyze a Turmoil agent run for framework/tooling issues
 * (not AI skill). Focus: info leaks, missing ops, misleading state,
 * failed actions, truncation, wait/poll inefficiency.
 *
 * Usage: node scripts/analyze-run.mjs <runDir>
 */
import fs from "node:fs";
import path from "node:path";

const runDir = process.argv[2];
if (!runDir || !fs.existsSync(runDir)) {
  console.error("Usage: node scripts/analyze-run.mjs <runDir>");
  process.exit(1);
}

const eventsPath = path.join(runDir, "events.jsonl");
const lines = fs.readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
const events = lines.map((l, i) => {
  try {
    return JSON.parse(l);
  } catch (e) {
    return { _parseError: true, line: i + 1, preview: l.slice(0, 120) };
  }
});

const out = {
  runId: path.basename(runDir),
  eventCount: events.length,
  steps: { max: 0, llm: 0, get_state: 0, submit_actions: 0 },
  actions: {
    byOp: {},
    ok: 0,
    fail: 0,
    failuresByError: {},
    failureSamples: [],
  },
  state: {
    truncatedGets: 0,
    truncatedSamples: [],
    moneySeries: [],
    daySeries: [],
    wellsKnownSamples: [],
    preciseLeakSuspects: [],
    missingKeysNotes: [],
  },
  reasoning: {
    spoilerMentions: [],
    confusionMentions: [],
    waitMentions: [],
    unknownOpMentions: [],
  },
  frameworkFindings: [],
};

function bump(map, key, n = 1) {
  map[key] = (map[key] || 0) + n;
}

function walkWellsKnown(result, step) {
  const field = result?.values?.field;
  if (!field) return;
  const known = field.wellsKnown;
  if (!Array.isArray(known)) return;

  const summary = known.map((w) => ({
    id: w.id,
    precise: w.precise,
    probe: w.probe,
    sources: w.sources,
    hasCenter: w.x != null && w.depth != null,
    hasRadius: w.radius != null,
    hasHintX: w.hintX != null,
    hasContacts: Array.isArray(w.contactPoints) && w.contactPoints.length > 0,
  }));
  if (out.state.wellsKnownSamples.length < 12) {
    out.state.wellsKnownSamples.push({ step, wells: summary });
  }

  for (const w of known) {
    // Suspect: non-precise probe but still has center/radius (leak)
    if (w.precise === false && (w.x != null || w.radius != null)) {
      out.state.preciseLeakSuspects.push({
        step,
        id: w.id,
        probe: w.probe,
        sources: w.sources,
        x: w.x,
        depth: w.depth,
        radius: w.radius,
      });
    }
    // Suspect: dowserTarget/hit with full center (this run predates latest tighten partially)
    if (
      Array.isArray(w.sources) &&
      w.sources.includes("dowserTarget") &&
      !w.sources.includes("hit") &&
      !w.sources.includes("fogClear") &&
      w.x != null
    ) {
      out.state.preciseLeakSuspects.push({
        step,
        kind: "dowser_with_center",
        id: w.id,
        x: w.x,
        depth: w.depth,
        radius: w.radius,
      });
    }
  }
}

for (const ev of events) {
  if (ev._parseError) continue;
  if (typeof ev.step === "number") out.steps.max = Math.max(out.steps.max, ev.step);

  if (ev.event === "llm_response") out.steps.llm += 1;

  if (ev.event === "tool_call") {
    if (ev.name === "get_state") out.steps.get_state += 1;
    if (ev.name === "submit_actions") {
      out.steps.submit_actions += 1;
      let args = ev.args;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      const actions = args?.actions || [];
      for (const a of actions) {
        bump(out.actions.byOp, a.op || "missing_op");
      }
    }
  }

  if (ev.event === "tool_result" && ev.name === "get_state") {
    const result = ev.result;
    if (result?._truncated) {
      out.state.truncatedGets += 1;
      if (out.state.truncatedSamples.length < 5) {
        out.state.truncatedSamples.push({
          step: ev.step,
          length: result.length,
          previewHead: String(result.preview || "").slice(0, 200),
        });
      }
    } else if (result?.values) {
      const v = result.values;
      if (typeof v.money === "number") {
        out.state.moneySeries.push({ step: ev.step, money: v.money, day: v.day });
      }
      if (typeof v.day === "number") {
        out.state.daySeries.push({ step: ev.step, day: v.day });
      }
      walkWellsKnown(result, ev.step);
    }
  }

  if (ev.event === "tool_result" && ev.name === "submit_actions") {
    const results = ev.result?.results || [];
    for (const r of results) {
      if (r.ok) out.actions.ok += 1;
      else {
        out.actions.fail += 1;
        bump(out.actions.failuresByError, r.error || "unknown");
        if (out.actions.failureSamples.length < 40) {
          out.actions.failureSamples.push({
            step: ev.step,
            op: r.op,
            error: r.error,
            detail: r.detail,
            id: r.id,
          });
        }
      }
    }
  }

  if (ev.event === "actions_partial_failure") {
    // already counted in tool_result
  }
}

// Scan reasoning files for framework-related confusion
const reasoningFiles = fs
  .readdirSync(runDir)
  .filter((f) => /^step-\d+-reasoning\.txt$/.test(f))
  .sort();

const spoilerRe =
  /precisely|exact (center|x=)|radius\s*[=:]|well \d+ is actually at|revealed well \d+ precisely/i;
const confusionRe =
  /unknown_op|need_coords|anti-spoiler|precise=false|guess|don't know depth|cannot see|missing|truncated|_truncated|wait|poll|stuck|jostling|maybe the op/i;
const waitRe = /wait (for|a bit|until)|poll get_state|call get_state again|sleep|later/i;

for (const f of reasoningFiles) {
  const step = Number(f.match(/step-(\d+)/)?.[1] || 0);
  const text = fs.readFileSync(path.join(runDir, f), "utf8");
  if (spoilerRe.test(text)) {
    out.reasoning.spoilerMentions.push({
      step,
      excerpt: text.slice(0, 280).replace(/\s+/g, " "),
    });
  }
  if (confusionRe.test(text)) {
    out.reasoning.confusionMentions.push({
      step,
      excerpt: text.slice(0, 220).replace(/\s+/g, " "),
    });
  }
  if (waitRe.test(text)) {
    out.reasoning.waitMentions.push({ step });
  }
}

// Derive framework findings
const findings = out.frameworkFindings;

if (out.state.truncatedGets > 0) {
  findings.push({
    severity: "high",
    category: "state_truncation",
    title: "get_state results truncated in agent logs / tool payload",
    detail: `${out.state.truncatedGets} get_state results were truncated (logger maxToolChars). Agent may also receive truncated JSON mid-run if the same limit applies to the model tool result.`,
    evidence: out.state.truncatedSamples,
  });
}

if (out.state.preciseLeakSuspects.length > 0) {
  findings.push({
    severity: "high",
    category: "info_leak",
    title: "Well center/radius exposed before fair reveal",
    detail: `${out.state.preciseLeakSuspects.length} suspect well entries with center while not fully revealed (this run may predate later anti-spoiler patches).`,
    evidence: out.state.preciseLeakSuspects.slice(0, 15),
  });
}

if (out.reasoning.spoilerMentions.length > 0) {
  findings.push({
    severity: "high",
    category: "info_leak_used",
    title: "Model reasoning cites exact well geometry after probe",
    detail: "Agent explicitly used precise center/radius from state after exploratory drill — framework leak, not skill.",
    evidence: out.reasoning.spoilerMentions.slice(0, 8),
  });
}

const fail = out.actions.failuresByError;
if (fail.unknown_op) {
  findings.push({
    severity: "high",
    category: "version_skew",
    title: "unknown_op failures (agent tools ahead of plugin or vice versa)",
    detail: `${fail.unknown_op} actions failed with unknown_op.`,
    evidence: out.actions.failureSamples.filter((s) => s.error === "unknown_op").slice(0, 10),
  });
}

if (fail.need_coords || fail.missing_x || fail.invalid_delta) {
  findings.push({
    severity: "medium",
    category: "api_friction",
    title: "Parameter / contract friction on actions",
    detail: "Failures suggest schema/prompt mismatch (required x, delta±1, need_coords).",
    evidence: {
      need_coords: fail.need_coords || 0,
      missing_x: fail.missing_x || 0,
      invalid_delta: fail.invalid_delta || 0,
      samples: out.actions.failureSamples
        .filter((s) => ["need_coords", "missing_x", "invalid_delta"].includes(s.error))
        .slice(0, 12),
    },
  });
}

if (fail.cannot_assign || fail.cannot_afford || fail.buy_failed) {
  findings.push({
    severity: "medium",
    category: "action_feedback",
    title: "Game-rule rejections without rich preflight in state",
    detail: "Agent wasted turns on cannot_assign/cannot_afford/buy_failed — candidates/actions[] may be incomplete or stale.",
    evidence: {
      cannot_assign: fail.cannot_assign || 0,
      cannot_afford: fail.cannot_afford || 0,
      buy_failed: fail.buy_failed || 0,
    },
  });
}

const getVsAct = out.steps.get_state / Math.max(1, out.steps.submit_actions);
if (getVsAct > 3) {
  findings.push({
    severity: "medium",
    category: "no_wait_dsl",
    title: "High get_state / submit_actions ratio (busy-wait polling)",
    detail: `Ratio ${getVsAct.toFixed(2)} (${out.steps.get_state} gets / ${out.steps.submit_actions} submits). No wait/pipe-done signal forces blind polling.`,
    evidence: { waitReasoningSteps: out.reasoning.waitMentions.length },
  });
}

// Ops coverage
const usefulOps = [
  "buy_rig",
  "buy_pipe",
  "upgrade_pipe",
  "toggle_elbow",
  "assign_wagon_company",
  "buy_wagon",
  "upgrade_wagon",
  "buy_dowser",
  "buy_mole",
  "buy_silo",
];
const used = Object.keys(out.actions.byOp);
const unused = usefulOps.filter((o) => !used.includes(o));
if (unused.length) {
  findings.push({
    severity: "low",
    category: "ops_underuse_or_missing_signal",
    title: "Some available ops never used",
    detail:
      "May be model choice OR missing prompt/state affordances (e.g. toggle_elbow, upgrade_pipe visibility). Investigate if prompt/candidates make them salient.",
    evidence: { unused, usedCounts: out.actions.byOp },
  });
}

// Day progression stalls
const days = out.state.daySeries;
if (days.length >= 4) {
  let stalls = 0;
  for (let i = 1; i < days.length; i++) {
    if (days[i].day === days[i - 1].day) stalls += 1;
  }
  const stallRate = stalls / (days.length - 1);
  if (stallRate > 0.5) {
    findings.push({
      severity: "medium",
      category: "time_control",
      title: "Many get_state calls with unchanged day (game frozen or agent not advancing time)",
      detail: `Day-unchanged fraction among consecutive gets: ${(stallRate * 100).toFixed(0)}%. Framework may lack pause/unpause or speed control ops.`,
      evidence: {
        firstDay: days[0],
        lastDay: days[days.length - 1],
        samples: days.filter((_, i) => i % 10 === 0).slice(0, 15),
      },
    });
  }
}

// Money end
if (out.state.moneySeries.length) {
  const first = out.state.moneySeries[0];
  const last = out.state.moneySeries[out.state.moneySeries.length - 1];
  out.state.moneySpan = { first, last };
}

const reportPath = path.join(runDir, "framework-analysis.json");
fs.writeFileSync(reportPath, JSON.stringify(out, null, 2), "utf8");

// Markdown summary for humans
const md = [];
md.push(`# Framework analysis: ${out.runId}`);
md.push("");
md.push(`Events: ${out.eventCount} | Steps: ${out.steps.max} | get_state: ${out.steps.get_state} | submit_actions: ${out.steps.submit_actions}`);
md.push(`Actions ok/fail: ${out.actions.ok}/${out.actions.fail}`);
md.push("");
md.push("## Action ops used");
md.push("```");
md.push(JSON.stringify(out.actions.byOp, null, 2));
md.push("```");
md.push("");
md.push("## Failures by error");
md.push("```");
md.push(JSON.stringify(out.actions.failuresByError, null, 2));
md.push("```");
md.push("");
md.push("## Findings (framework-focused)");
for (const f of findings) {
  md.push(`### [${f.severity}] ${f.category}: ${f.title}`);
  md.push(f.detail);
  md.push("");
}
md.push(`Full JSON: ${reportPath}`);

const mdPath = path.join(runDir, "framework-analysis.md");
fs.writeFileSync(mdPath, md.join("\n"), "utf8");

console.log(md.join("\n"));
console.error(`\nWrote ${reportPath}`);
console.error(`Wrote ${mdPath}`);
