import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./memoryAudit.js";

/**
 * Versioned SkillArtifact store (SkillOpt-style deployable skill document).
 * Online play injects best_skill.md only; offline optimizer writes candidates.
 */

export interface SkillEdit {
  op: "add" | "replace" | "delete" | "protect";
  target: string;
  content?: string;
  rationale?: string;
}

export interface SkillArtifactVersion {
  version: number;
  createdAt: string;
  parentVersion: number | null;
  contentHash: string;
  /** Characters of markdown body. */
  charCount: number;
  selectionScore: number | null;
  hiddenScore: number | null;
  edits: SkillEdit[];
  /** Digest of rejected edits considered when producing this version. */
  rejectedEditDigest?: string;
  note?: string;
}

export interface RejectedEditEntry {
  ts: string;
  digest: string;
  summary: string;
  selectionScore: number | null;
  candidateScore: number | null;
  reason: string;
}

export interface SkillArtifactManifest {
  version: 1;
  bestVersion: number | null;
  latestVersion: number;
  versions: SkillArtifactVersion[];
  rejectedBuffer: RejectedEditEntry[];
  /** Last optimizer step gameIndex (for trigger gating). */
  lastOptimizeGameIndex: number;
  updatedAt: string;
}

const PROTECTED_HEADER = "## Protected lessons";
const SKILL_DIR = "skills";

export class SkillArtifactStore {
  readonly dir: string;
  readonly manifestPath: string;
  readonly bestPath: string;

  constructor(memoryDir: string) {
    this.dir = path.join(memoryDir, SKILL_DIR);
    this.manifestPath = path.join(this.dir, "manifest.json");
    this.bestPath = path.join(this.dir, "best_skill.md");
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(this.manifestPath)) {
      this.saveManifest(emptyManifest());
    }
  }

  loadManifest(): SkillArtifactManifest {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.manifestPath, "utf8"),
      ) as Partial<SkillArtifactManifest>;
      return {
        version: 1,
        bestVersion:
          typeof parsed.bestVersion === "number" ? parsed.bestVersion : null,
        latestVersion:
          typeof parsed.latestVersion === "number" ? parsed.latestVersion : 0,
        versions: Array.isArray(parsed.versions) ? parsed.versions : [],
        rejectedBuffer: Array.isArray(parsed.rejectedBuffer)
          ? parsed.rejectedBuffer
          : [],
        lastOptimizeGameIndex:
          typeof parsed.lastOptimizeGameIndex === "number"
            ? parsed.lastOptimizeGameIndex
            : 0,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date().toISOString(),
      };
    } catch {
      return emptyManifest();
    }
  }

  saveManifest(manifest: SkillArtifactManifest): void {
    atomicWriteJson(this.manifestPath, {
      ...manifest,
      updatedAt: new Date().toISOString(),
    } satisfies SkillArtifactManifest);
  }

  versionPath(version: number): string {
    return path.join(this.dir, `v${version}.md`);
  }

  readVersion(version: number): string | null {
    const p = this.versionPath(version);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, "utf8");
  }

  readBest(): string | null {
    if (!fs.existsSync(this.bestPath)) return null;
    return fs.readFileSync(this.bestPath, "utf8");
  }

  bestMeta(): SkillArtifactVersion | null {
    const m = this.loadManifest();
    if (m.bestVersion == null) return null;
    return m.versions.find((v) => v.version === m.bestVersion) ?? null;
  }

  /**
   * Write a candidate version without promoting to best.
   */
  writeCandidate(opts: {
    content: string;
    parentVersion: number | null;
    edits: SkillEdit[];
    selectionScore: number | null;
    hiddenScore: number | null;
    rejectedEditDigest?: string;
    note?: string;
  }): SkillArtifactVersion {
    const m = this.loadManifest();
    const version = m.latestVersion + 1;
    const content = opts.content.trimEnd() + "\n";
    fs.writeFileSync(this.versionPath(version), content, "utf8");
    const meta: SkillArtifactVersion = {
      version,
      createdAt: new Date().toISOString(),
      parentVersion: opts.parentVersion,
      contentHash: hashContent(content),
      charCount: content.length,
      selectionScore: opts.selectionScore,
      hiddenScore: opts.hiddenScore,
      edits: opts.edits,
      rejectedEditDigest: opts.rejectedEditDigest,
      note: opts.note,
    };
    m.latestVersion = version;
    m.versions.push(meta);
    this.saveManifest(m);
    return meta;
  }

  /** Strict promote: copy candidate → best_skill.md and update pointer. */
  promote(version: number): SkillArtifactVersion {
    const m = this.loadManifest();
    const meta = m.versions.find((v) => v.version === version);
    if (!meta) throw new Error(`skill version not found: ${version}`);
    const content = this.readVersion(version);
    if (content == null) throw new Error(`missing skill file v${version}`);
    fs.writeFileSync(this.bestPath, content, "utf8");
    m.bestVersion = version;
    this.saveManifest(m);
    return meta;
  }

  /** Roll back best pointer to a previous version (file must exist). */
  rollback(toVersion: number): SkillArtifactVersion {
    return this.promote(toVersion);
  }

  pushRejected(entry: Omit<RejectedEditEntry, "ts">): void {
    const m = this.loadManifest();
    m.rejectedBuffer.push({
      ...entry,
      ts: new Date().toISOString(),
    });
    // Keep a bounded buffer (SkillOpt-style negative memory).
    if (m.rejectedBuffer.length > 40) {
      m.rejectedBuffer = m.rejectedBuffer.slice(-40);
    }
    this.saveManifest(m);
  }

  markOptimized(gameIndex: number): void {
    const m = this.loadManifest();
    m.lastOptimizeGameIndex = Math.max(m.lastOptimizeGameIndex, gameIndex);
    this.saveManifest(m);
  }

  rejectedDigestText(limit = 8): string {
    const recent = this.loadManifest().rejectedBuffer.slice(-limit);
    if (recent.length === 0) return "";
    return recent
      .map((e) => `- [${e.digest.slice(0, 8)}] ${e.summary} (${e.reason})`)
      .join("\n");
  }
}

export function emptyManifest(): SkillArtifactManifest {
  return {
    version: 1,
    bestVersion: null,
    latestVersion: 0,
    versions: [],
    rejectedBuffer: [],
    lastOptimizeGameIndex: 0,
    updatedAt: new Date().toISOString(),
  };
}

export function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/** Ensure protected lessons block exists and is never dropped by patches. */
export function ensureProtectedSection(content: string, lessons: string[]): string {
  const body = content.trimEnd();
  const block =
    lessons.length === 0
      ? ""
      : `${PROTECTED_HEADER}\n\n${lessons.map((l) => `- ${l}`).join("\n")}`;
  if (!block) {
    if (body.includes(PROTECTED_HEADER)) return `${body}\n`;
    return `${body}\n`;
  }
  if (body.includes(PROTECTED_HEADER)) {
    // Replace existing protected section content.
    const re = /## Protected lessons[\s\S]*?(?=\n## |\n*$)/;
    return `${body.replace(re, block.trimEnd())}\n`;
  }
  return `${body}\n\n${block}\n`;
}

export function extractProtectedLessons(content: string): string[] {
  const idx = content.indexOf(PROTECTED_HEADER);
  if (idx < 0) return [];
  const rest = content.slice(idx + PROTECTED_HEADER.length);
  const next = rest.search(/\n## /);
  const section = next >= 0 ? rest.slice(0, next) : rest;
  return section
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*-\s*/, "").trim())
    .filter(Boolean);
}

export { PROTECTED_HEADER };
