import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { canonicalSeed } from "./gameLog.js";

export interface MemorySessionMeta {
  id: string;
  createdAt: string;
  label?: string;
  /**
   * When true, this session (or the current process) is single-seed refinement.
   * Metrics must not be treated as generalization / hidden-eval scores.
   */
  nonGeneralization?: boolean;
  refinementSeed?: string;
}

export interface ResolvedMemorySession {
  id: string;
  dir: string;
  meta: MemorySessionMeta;
  isNew: boolean;
}

function stampId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function sanitizeId(raw: string): string {
  const s = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error("invalid memory session id");
  return s;
}

export function sessionsRoot(memoryRoot: string): string {
  return path.join(memoryRoot, "sessions");
}

export function listMemorySessions(memoryRoot: string): MemorySessionMeta[] {
  const root = sessionsRoot(memoryRoot);
  if (!fs.existsSync(root)) return [];
  const out: MemorySessionMeta[] = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const metaPath = path.join(dir, "meta.json");
    try {
      if (fs.existsSync(metaPath)) {
        out.push(JSON.parse(fs.readFileSync(metaPath, "utf8")) as MemorySessionMeta);
      } else {
        out.push({ id: name, createdAt: "" });
      }
    } catch {
      out.push({ id: name, createdAt: "" });
    }
  }
  return out.sort((a, b) => (b.createdAt || b.id).localeCompare(a.createdAt || a.id));
}

export function createMemorySession(
  memoryRoot: string,
  idOrLabel?: string,
): ResolvedMemorySession {
  const id = sanitizeId(idOrLabel?.trim() || stampId());
  const dir = path.join(sessionsRoot(memoryRoot), id);
  if (fs.existsSync(dir)) {
    throw new Error(`memory session already exists: ${id}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const meta: MemorySessionMeta = {
    id,
    createdAt: new Date().toISOString(),
    label: idOrLabel?.trim() || id,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dir, "hypotheses.json"),
    JSON.stringify({ version: 4, hypotheses: [] }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "tips.json"),
    JSON.stringify({ version: 1, tips: [] }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "seed-registry.json"),
    JSON.stringify(
      {
        version: 1,
        train: [],
        selection: [],
        hidden: [],
        hiddenCursor: 0,
        updatedAt: meta.createdAt,
      },
      null,
      2,
    ),
    "utf8",
  );
  return { id, dir, meta, isNew: true };
}

/** Persist non-generalization / refinement markers on session meta. */
export function markSessionNonGeneralization(
  sessionDir: string,
  refinementSeed: string,
): MemorySessionMeta {
  const metaPath = path.join(sessionDir, "meta.json");
  let meta: MemorySessionMeta = {
    id: path.basename(sessionDir),
    createdAt: new Date().toISOString(),
  };
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as MemorySessionMeta;
    } catch {
      // keep defaults
    }
  }
  meta.nonGeneralization = true;
  meta.refinementSeed = refinementSeed;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
  return meta;
}

export function openMemorySession(
  memoryRoot: string,
  id: string,
): ResolvedMemorySession {
  const safe = sanitizeId(id);
  const dir = path.join(sessionsRoot(memoryRoot), safe);
  if (!fs.existsSync(dir)) {
    throw new Error(`memory session not found: ${safe}`);
  }
  const metaPath = path.join(dir, "meta.json");
  let meta: MemorySessionMeta = { id: safe, createdAt: "" };
  if (fs.existsSync(metaPath)) {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as MemorySessionMeta;
  }
  return { id: safe, dir, meta, isNew: false };
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export type MemoryCliArgs = {
  fresh?: string | true;
  memory?: string;
  list?: boolean;
  /** Canonical 10-digit seed for single-seed refinement mode. */
  seed?: string;
};

/** Parse `npm run autoplay -- --fresh [name] | --memory <id> | --list | --seed <10 digits>` */
export function parseMemoryCliArgs(argv: string[]): MemoryCliArgs {
  const out: MemoryCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") {
      out.list = true;
    } else if (a === "--fresh") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        out.fresh = next;
        i += 1;
      } else {
        out.fresh = true;
      }
    } else if (a === "--memory" || a === "--session") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`${a} requires a session id`);
      }
      out.memory = next;
      i += 1;
    } else if (a === "--seed") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--seed requires a 10-digit seed");
      }
      const seed = canonicalSeed(next);
      if (!seed) {
        throw new Error(
          `--seed must be exactly 10 digits (got ${JSON.stringify(next)})`,
        );
      }
      out.seed = seed;
      i += 1;
    } else if (a === "--help" || a === "-h") {
      console.log(`Usage:
  npm run autoplay -- --fresh [name]     Start a new empty memory session
  npm run autoplay -- --memory <id>      Continue an existing session
  npm run autoplay -- --list             List sessions
  npm run autoplay -- --seed <10digits>  Single-seed refinement (explore/Tip A-B-C fixed)
  Combine --seed with --fresh / --memory. Without --seed, explore uses random seeds.
`);
      process.exit(0);
    }
  }
  return out;
}

/** Tip A/B/C seed: prefer --seed, else last recorded game seed. */
export function resolveTipBundleSeed(opts: {
  requestedSeed: string | null | undefined;
  lastGameSeed?: string | null;
}): string | null {
  return opts.requestedSeed ?? opts.lastGameSeed ?? null;
}

/** Explore boot mode under optional --seed refinement. */
export function resolveExploreBoot(opts: {
  requestedSeed: string | null | undefined;
}): { mode: "random" } | { mode: "fixed"; fixedSeed: string } {
  return opts.requestedSeed
    ? { mode: "fixed", fixedSeed: opts.requestedSeed }
    : { mode: "random" };
}

/**
 * Resolve which memory session to use for this autoplay process.
 */
export async function resolveMemorySession(
  memoryRoot: string,
  args: MemoryCliArgs,
): Promise<ResolvedMemorySession> {
  if (args.list) {
    const sessions = listMemorySessions(memoryRoot);
    if (sessions.length === 0) {
      console.log("(no memory sessions yet)");
    } else {
      for (const s of sessions) {
        console.log(`- ${s.id}  created=${s.createdAt || "?"}  label=${s.label || ""}`);
      }
    }
    process.exit(0);
  }

  if (args.fresh !== undefined) {
    const name = args.fresh === true ? undefined : args.fresh;
    return createMemorySession(memoryRoot, name);
  }

  if (args.memory) {
    return openMemorySession(memoryRoot, args.memory);
  }

  const envSession = process.env.AGENT_MEMORY_SESSION?.trim();
  if (envSession) {
    return openMemorySession(memoryRoot, envSession);
  }

  const sessions = listMemorySessions(memoryRoot);
  if (!process.stdin.isTTY) {
    // Non-interactive: always start fresh
    return createMemorySession(memoryRoot);
  }

  console.log("\nMemory sessions (hypotheses / games / iterations):");
  if (sessions.length === 0) {
    console.log("  (none — will create a new session)");
  } else {
    sessions.forEach((s, i) => {
      console.log(`  [${i + 1}] ${s.id}  (${s.createdAt || "unknown"})`);
    });
  }
  console.log("  [n] new session from zero");
  const answer = await ask("Choose session number, id, or n [n]: ");
  if (!answer || answer.toLowerCase() === "n" || answer.toLowerCase() === "new") {
    const name = await ask("Optional new session name (Enter = timestamp): ");
    return createMemorySession(memoryRoot, name || undefined);
  }
  const asNum = Number(answer);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= sessions.length) {
    return openMemorySession(memoryRoot, sessions[asNum - 1]!.id);
  }
  return openMemorySession(memoryRoot, answer);
}
