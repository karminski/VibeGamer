import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./memoryAudit.js";
import { canonicalSeed } from "./gameLog.js";

export type SeedRole = "train" | "selection" | "hidden";

export interface SeedRegistryFile {
  version: 1;
  /** Seeds used for explore / causal validate. */
  train: string[];
  /** Seeds that contributed to playbook promotion evidence. */
  selection: string[];
  /** Held-out seeds for host-only generalization measurement. */
  hidden: string[];
  /** Round-robin cursor into hidden for next eval. */
  hiddenCursor: number;
  updatedAt: string;
}

export interface SeedRegistryOptions {
  /** Comma/space-separated 10-digit seeds from env. */
  hiddenSeedsEnv?: string;
  selectionSeedsEnv?: string;
}

/**
 * Session-level train / selection / hidden seed registry.
 * Hidden results must never be injected into the agent prompt.
 */
export class SeedRegistry {
  readonly filePath: string;

  constructor(
    memoryDir: string,
    options: SeedRegistryOptions = {},
  ) {
    this.filePath = path.join(memoryDir, "seed-registry.json");
    if (!fs.existsSync(this.filePath)) {
      const hidden = parseSeedList(options.hiddenSeedsEnv);
      const selection = parseSeedList(options.selectionSeedsEnv);
      this.save({
        version: 1,
        train: [],
        selection,
        hidden,
        hiddenCursor: 0,
        updatedAt: new Date().toISOString(),
      });
    } else if (options.hiddenSeedsEnv || options.selectionSeedsEnv) {
      // Merge env seeds into an existing registry without wiping history.
      const file = this.load();
      const hidden = parseSeedList(options.hiddenSeedsEnv);
      const selection = parseSeedList(options.selectionSeedsEnv);
      let dirty = false;
      for (const seed of hidden) {
        if (!file.hidden.includes(seed)) {
          file.hidden.push(seed);
          dirty = true;
        }
      }
      for (const seed of selection) {
        if (!file.selection.includes(seed)) {
          file.selection.push(seed);
          dirty = true;
        }
      }
      if (dirty) this.save(file);
    }
  }

  load(): SeedRegistryFile {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as Partial<SeedRegistryFile>;
      return {
        version: 1,
        train: normalizeSeedList(parsed.train),
        selection: normalizeSeedList(parsed.selection),
        hidden: normalizeSeedList(parsed.hidden),
        hiddenCursor:
          typeof parsed.hiddenCursor === "number" && parsed.hiddenCursor >= 0
            ? Math.floor(parsed.hiddenCursor)
            : 0,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date().toISOString(),
      };
    } catch {
      return {
        version: 1,
        train: [],
        selection: [],
        hidden: [],
        hiddenCursor: 0,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  save(file: SeedRegistryFile): void {
    atomicWriteJson(this.filePath, {
      ...file,
      updatedAt: new Date().toISOString(),
    } satisfies SeedRegistryFile);
  }

  observeTrain(seed: string): void {
    const canon = canonicalSeed(seed);
    if (!canon) return;
    const file = this.load();
    if (file.hidden.includes(canon)) {
      // Keep roles disjoint: hidden seeds are never train.
      return;
    }
    if (!file.train.includes(canon)) {
      file.train.push(canon);
      this.save(file);
    }
  }

  observeSelection(seed: string): void {
    const canon = canonicalSeed(seed);
    if (!canon) return;
    const file = this.load();
    if (file.hidden.includes(canon)) return;
    let dirty = false;
    if (!file.selection.includes(canon)) {
      file.selection.push(canon);
      dirty = true;
    }
    if (!file.train.includes(canon)) {
      file.train.push(canon);
      dirty = true;
    }
    if (dirty) this.save(file);
  }

  roleOf(seed: string): SeedRole | "unknown" {
    const canon = canonicalSeed(seed);
    if (!canon) return "unknown";
    const file = this.load();
    if (file.hidden.includes(canon)) return "hidden";
    if (file.selection.includes(canon)) return "selection";
    if (file.train.includes(canon)) return "train";
    return "unknown";
  }

  hiddenSeeds(): string[] {
    return this.load().hidden;
  }

  hasHiddenSeeds(): boolean {
    return this.hiddenSeeds().length > 0;
  }

  /** Next hidden seed for eval (round-robin). */
  peekNextHidden(): string | null {
    const file = this.load();
    if (file.hidden.length === 0) return null;
    const idx = file.hiddenCursor % file.hidden.length;
    return file.hidden[idx] ?? null;
  }

  advanceHiddenCursor(): void {
    const file = this.load();
    if (file.hidden.length === 0) return;
    file.hiddenCursor = (file.hiddenCursor + 1) % file.hidden.length;
    this.save(file);
  }
}

export function parseSeedList(raw?: string): string[] {
  if (!raw?.trim()) return [];
  const out: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const seed = canonicalSeed(part);
    if (seed && !out.includes(seed)) out.push(seed);
  }
  return out;
}

function normalizeSeedList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const seed = typeof entry === "string" ? canonicalSeed(entry) : null;
    if (seed && !out.includes(seed)) out.push(seed);
  }
  return out;
}
