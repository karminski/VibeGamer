import fs from "node:fs";
import path from "node:path";
import type { Hypothesis, HypothesisStoreFile } from "./hypothesisStore.js";
import { MemoryAuditLog, atomicWriteJson, snapshotHash } from "./memoryAudit.js";
import {
  applyTipEvidenceDelta,
  type Tip,
  type TipEvidenceDelta,
  type TipStoreFile,
} from "./tipStore.js";

export interface ReplayResult {
  hypotheses: HypothesisStoreFile;
  tips: TipStoreFile;
  duplicateEventIds: string[];
  invalidEvents: string[];
  snapshotMatches: {
    hypotheses: boolean;
    tips: boolean;
  };
}

export function replayMemory(
  memoryDir: string,
  opts: { repair?: boolean } = {},
): ReplayResult {
  const events = new MemoryAuditLog(memoryDir).read();
  const hypotheses = new Map<string, Hypothesis>();
  const tips = new Map<string, Tip>();
  const seen = new Set<string>();
  const duplicateEventIds = new Set<string>();
  const invalidEvents: string[] = [];

  for (const event of events) {
    if (seen.has(event.eventId)) {
      duplicateEventIds.add(event.eventId);
      continue;
    }
    seen.add(event.eventId);
    if (event.entityKind === "hypothesis") {
      if (event.action === "tombstoned") {
        hypotheses.delete(event.entityId);
        continue;
      }
      if (event.after && typeof event.after === "object") {
        hypotheses.set(event.entityId, event.after as Hypothesis);
      } else {
        invalidEvents.push(`${event.eventId}:missing_hypothesis_after`);
      }
      continue;
    }

    if (event.after && typeof event.after === "object") {
      tips.set(event.entityId, event.after as Tip);
      continue;
    }
    const current = tips.get(event.entityId);
    const delta = event.patch?.delta as TipEvidenceDelta | undefined;
    if (current && delta) {
      tips.set(event.entityId, {
        ...current,
        evidence: applyTipEvidenceDelta(current.evidence, delta),
        updatedAt: event.ts,
      });
    } else {
      invalidEvents.push(`${event.eventId}:unreplayable_tip_event`);
    }
  }

  const hypothesisFile: HypothesisStoreFile = {
    version: 4,
    hypotheses: [...hypotheses.values()],
  };
  const tipFile: TipStoreFile = { version: 1, tips: [...tips.values()] };
  const hypothesisPath = path.join(memoryDir, "hypotheses.json");
  const tipPath = path.join(memoryDir, "tips.json");
  const result: ReplayResult = {
    hypotheses: hypothesisFile,
    tips: tipFile,
    duplicateEventIds: [...duplicateEventIds],
    invalidEvents,
    snapshotMatches: {
      hypotheses: fileHash(hypothesisPath) === snapshotHash(hypothesisFile),
      tips: fileHash(tipPath) === snapshotHash(tipFile),
    },
  };

  if (
    opts.repair &&
    duplicateEventIds.size === 0 &&
    invalidEvents.length === 0
  ) {
    atomicWriteJson(hypothesisPath, hypothesisFile);
    atomicWriteJson(tipPath, tipFile);
  }
  return result;
}

function fileHash(filePath: string): string | null {
  try {
    return snapshotHash(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}
