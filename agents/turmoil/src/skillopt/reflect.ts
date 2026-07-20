import type { Hypothesis } from "../memory/hypothesisStore.js";
import type { Tip } from "../memory/tipStore.js";
import {
  ensureProtectedSection,
  extractProtectedLessons,
  type SkillEdit,
} from "../memory/skillArtifact.js";
import type { HarvestTrajectory } from "./harvest.js";

export interface ReflectOptions {
  currentSkill: string;
  failures: HarvestTrajectory[];
  successes: HarvestTrajectory[];
  validated: Hypothesis[];
  activeTips: Tip[];
  rejectedBufferText: string;
  editBudget: number;
  maxChars: number;
  /** When true, skip LLM and build a deterministic compact skill. */
  dryRun: boolean;
}

export interface ReflectResult {
  content: string;
  edits: SkillEdit[];
  protectedLessons: string[];
  truncated: boolean;
}

/**
 * Bounded skill patch from a minibatch of trajectories.
 * Dry-run path is deterministic (no LLM) for offline verify / no-UI harvest.
 */
export function reflectMinibatch(opts: ReflectOptions): ReflectResult {
  const budget = Math.max(1, opts.editBudget);
  const protectedLessons = [
    ...extractProtectedLessons(opts.currentSkill),
    ...deriveSlowLessons(opts.failures).slice(0, 3),
  ];
  // Dedupe lessons
  const uniqueLessons = [...new Set(protectedLessons.map((l) => l.trim()).filter(Boolean))];

  const edits: SkillEdit[] = [];
  const sections: string[] = [];

  sections.push("# Turmoil Skill Playbook");
  sections.push(
    "Compact transferable principles. No seed-specific well maps or coordinates.",
  );

  // Edit 1: validated principles (compressed)
  const principles = opts.validated
    .slice()
    .sort((a, b) => (b.validation?.delta ?? 0) - (a.validation?.delta ?? 0))
    .slice(0, Math.min(8, budget + 2));
  if (principles.length > 0) {
    edits.push({
      op: "add",
      target: "Validated principles",
      rationale: "compress validated hypotheses",
    });
    sections.push("## Validated principles");
    for (const h of principles) {
      const delta =
        h.validation?.delta != null ? ` (Δ${h.validation.delta.toFixed(0)})` : "";
      sections.push(`- ${h.claim}${delta}`);
      if (h.constraints) sections.push(`  - when: ${h.constraints}`);
    }
  }

  // Edit 2: active tips (top confidence)
  const tips = [...opts.activeTips]
    .sort((a, b) => b.evidence.confidence - a.evidence.confidence)
    .slice(0, 4);
  if (tips.length > 0 && edits.length < budget) {
    edits.push({
      op: "add",
      target: "Local tips",
      rationale: "include high-confidence tips",
    });
    sections.push("## Local tips");
    for (const tip of tips) {
      sections.push(
        `- [${tip.decisionKey}] ${tip.title}: ${tip.action} (trigger: ${tip.trigger})`,
      );
    }
  }

  // Edit 3: anti-patterns from failure minibatch
  const antis = summarizeFailures(opts.failures).slice(0, 6);
  if (antis.length > 0 && edits.length < budget) {
    edits.push({
      op: "add",
      target: "Anti-patterns",
      rationale: "minibatch failure reflect",
      content: antis.join("\n"),
    });
    sections.push("## Anti-patterns");
    for (const line of antis) sections.push(`- ${line}`);
  }

  // Edit 4: rejected buffer assimilation
  if (opts.rejectedBufferText.trim() && edits.length < budget) {
    edits.push({
      op: "add",
      target: "Rejected edits (do not repeat)",
      rationale: "negative buffer",
    });
    sections.push("## Rejected edits (do not repeat)");
    sections.push(opts.rejectedBufferText.trim());
  }

  // Success reinforcement (optional)
  if (opts.successes.length > 0 && edits.length < budget) {
    edits.push({
      op: "add",
      target: "What worked",
      rationale: "success minibatch",
    });
    sections.push("## What worked");
    for (const s of opts.successes.slice(0, 4)) {
      sections.push(`- ${s.summary}`);
    }
  }

  // Protect slow lessons
  if (uniqueLessons.length > 0) {
    edits.push({
      op: "protect",
      target: "Protected lessons",
      rationale: "epoch slow lessons",
      content: uniqueLessons.join("\n"),
    });
  }

  // Bound edit count to budget (keep protect)
  const bounded = boundEdits(edits, budget);
  let content = sections.join("\n\n");
  content = ensureProtectedSection(content, uniqueLessons);

  let truncated = false;
  if (content.length > opts.maxChars) {
    content = content.slice(0, opts.maxChars - 20).trimEnd() + "\n\n…\n";
    truncated = true;
  }

  // If parent skill had unique protected lines we didn't regenerate, keep them.
  if (opts.currentSkill.trim() && !opts.currentSkill.includes("Turmoil Skill")) {
    // Prefer freshly built compact skill over appending legacy ledger.
  }

  return {
    content,
    edits: bounded,
    protectedLessons: uniqueLessons,
    truncated,
  };
}

/** Merge several minibatch reflect results with edit budget L total. */
export function mergeReflectResults(
  results: ReflectResult[],
  editBudget: number,
  maxChars: number,
): ReflectResult {
  if (results.length === 0) {
    return {
      content: "# Turmoil Skill Playbook\n\n(empty)\n",
      edits: [],
      protectedLessons: [],
      truncated: false,
    };
  }
  if (results.length === 1) return results[0]!;

  const lessons = [
    ...new Set(results.flatMap((r) => r.protectedLessons)),
  ];
  const edits = boundEdits(
    results.flatMap((r) => r.edits),
    editBudget,
  );

  // Prefer last (most recent minibatch) body, then re-apply protect.
  let content = results[results.length - 1]!.content;
  // Merge anti-pattern bullets from earlier batches.
  const antis = new Set<string>();
  for (const r of results) {
    const section = extractSection(r.content, "Anti-patterns");
    for (const line of section) antis.add(line);
  }
  if (antis.size > 0) {
    content = upsertSection(
      content,
      "Anti-patterns",
      [...antis].slice(0, 10).map((l) => `- ${l}`).join("\n"),
    );
  }
  content = ensureProtectedSection(content, lessons);
  let truncated = results.some((r) => r.truncated);
  if (content.length > maxChars) {
    content = content.slice(0, maxChars - 20).trimEnd() + "\n\n…\n";
    truncated = true;
  }
  return { content, edits, protectedLessons: lessons, truncated };
}

function deriveSlowLessons(failures: HarvestTrajectory[]): string[] {
  const lessons: string[] = [];
  const rejected = failures.filter((f) => f.kind === "rejected").length;
  const abandoned = failures.filter((f) => f.kind === "abandoned").length;
  const inconclusive = failures.filter((f) => f.kind === "inconclusive").length;
  if (abandoned >= 2) {
    lessons.push("Abandon early when cash is trapped with no income path.");
  }
  if (rejected >= 2) {
    lessons.push("Do not re-propose strategies already rejected on the same metric.");
  }
  if (inconclusive >= 2) {
    lessons.push("Ensure the target policy is actually exercised before claiming a win.");
  }
  return lessons;
}

function summarizeFailures(failures: HarvestTrajectory[]): string[] {
  const out: string[] = [];
  for (const f of failures) {
    if (f.kind === "rejected" && f.summary) {
      out.push(f.summary.replace(/^rejected:\s*/i, "Avoid: "));
    } else if (f.kind === "tip_negative") {
      out.push(f.summary.replace(/^tip_negative:\s*/i, "Tip failed: "));
    } else if (f.kind === "inconclusive") {
      out.push(f.summary.replace(/^inconclusive:\s*/i, "Unproven: "));
    } else if (f.kind === "abandoned") {
      out.push("Avoid dead-end cash traps that force abandon.");
    }
  }
  return [...new Set(out)];
}

function boundEdits(edits: SkillEdit[], budget: number): SkillEdit[] {
  const protect = edits.filter((e) => e.op === "protect");
  const rest = edits.filter((e) => e.op !== "protect");
  const kept = rest.slice(0, Math.max(0, budget - (protect.length > 0 ? 1 : 0)));
  return protect.length > 0 ? [...kept, protect[0]!] : kept;
}

function extractSection(content: string, title: string): string[] {
  const header = `## ${title}`;
  const idx = content.indexOf(header);
  if (idx < 0) return [];
  const rest = content.slice(idx + header.length);
  const next = rest.search(/\n## /);
  const section = next >= 0 ? rest.slice(0, next) : rest;
  return section
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*-\s*/, "").trim())
    .filter(Boolean);
}

function upsertSection(content: string, title: string, body: string): string {
  const header = `## ${title}`;
  const block = `${header}\n\n${body}`;
  if (!content.includes(header)) {
    return `${content.trimEnd()}\n\n${block}\n`;
  }
  const re = new RegExp(`${header}[\\s\\S]*?(?=\\n## |\\n*$)`);
  return `${content.replace(re, block.trimEnd())}\n`;
}
