import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "../../memory/memoryAudit.js";
import type { TipValidationManifest } from "./bundlePlanner.js";

export interface TipManifestIndex {
  version: 1;
  activeBatchId: string | null;
  manifests: TipValidationManifest[];
}

export class TipManifestStore {
  readonly filePath: string;

  constructor(memoryDir: string) {
    this.filePath = path.join(memoryDir, "tip-validation-manifests.json");
    if (!fs.existsSync(this.filePath)) {
      atomicWriteJson(this.filePath, {
        version: 1,
        activeBatchId: null,
        manifests: [],
      } satisfies TipManifestIndex);
    }
  }

  list(): TipValidationManifest[] {
    return this.load().manifests;
  }

  active(): TipValidationManifest | undefined {
    const file = this.load();
    return file.manifests.find(
      (manifest) => manifest.batchId === file.activeBatchId,
    );
  }

  upsert(manifest: TipValidationManifest, activate = true): void {
    const file = this.load();
    const index = file.manifests.findIndex(
      (entry) => entry.batchId === manifest.batchId,
    );
    const manifests =
      index >= 0
        ? file.manifests.map((entry, i) => (i === index ? manifest : entry))
        : [...file.manifests, manifest];
    const terminal =
      manifest.status === "complete" || manifest.status === "uncertain";
    atomicWriteJson(this.filePath, {
      version: 1,
      activeBatchId:
        terminal && file.activeBatchId === manifest.batchId
          ? null
          : activate
            ? manifest.batchId
            : file.activeBatchId,
      manifests,
    } satisfies TipManifestIndex);
  }

  private load(): TipManifestIndex {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as TipManifestIndex;
      return {
        version: 1,
        activeBatchId:
          typeof parsed.activeBatchId === "string"
            ? parsed.activeBatchId
            : null,
        manifests: Array.isArray(parsed.manifests) ? parsed.manifests : [],
      };
    } catch {
      return { version: 1, activeBatchId: null, manifests: [] };
    }
  }
}
