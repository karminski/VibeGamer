import { readFile } from "node:fs/promises";

type Range = [number, number, number, number];
type Orientation = "top" | "left" | "right" | "bottom";
type RangeMap = Partial<Record<Orientation, Range[]>>;

const orientations: Orientation[] = ["top", "left", "right", "bottom"];
const edgeDirections = new Set(["E", "NE", "N", "NW", "W", "SW", "S", "SE"]);
const featureNames = new Set([
  "oil",
  "oil_edge",
  "rock",
  "hard_rock",
  "destroyed_rock",
  "destroyed_hard_rock",
  "lava",
]);

async function loadInput(source?: string): Promise<{ state: unknown; bytes: number }> {
  if (source && !/^https?:\/\//i.test(source)) {
    const text = await readFile(source, "utf8");
    return { state: JSON.parse(text) as unknown, bytes: Buffer.byteLength(text) };
  }

  const url = source ?? "http://127.0.0.1:17890/state?views=terrain";
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GET ${url} -> ${response.status}: ${text}`);
  }
  return { state: JSON.parse(text) as unknown, bytes: Buffer.byteLength(text) };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value as number;
}

function terrainFromState(state: unknown): Record<string, unknown> {
  const root = asRecord(state, "state");
  const values = asRecord(root.values, "state.values");
  if (values.reviewTerrain !== undefined) {
    return asRecord(values.reviewTerrain, "state.values.reviewTerrain");
  }
  const field = asRecord(values.field, "state.values.field");
  return asRecord(field.terrain, "state.values.field.terrain");
}

function decodeRanges(
  raw: unknown,
  uSize: number,
  vSize: number,
  label: string,
): { panels: Set<string>; ranges: number } {
  const map = asRecord(raw, label);
  const panels = new Set<string>();
  let rangeCount = 0;

  for (const key of Object.keys(map)) {
    if (!orientations.includes(key as Orientation)) {
      throw new Error(`${label}.${key} is not a valid panel orientation`);
    }
  }

  for (const orientation of orientations) {
    const ranges = map[orientation];
    if (ranges === undefined) continue;
    if (!Array.isArray(ranges)) {
      throw new Error(`${label}.${orientation} must be an array`);
    }

    for (const [index, value] of ranges.entries()) {
      if (
        !Array.isArray(value) ||
        value.length !== 4 ||
        !value.every((entry) => Number.isInteger(entry))
      ) {
        throw new Error(`${label}.${orientation}[${index}] must contain four integers`);
      }

      const [uStart, vStart, uEnd, vEnd] = value as Range;
      if (
        uStart < 0 ||
        vStart < 0 ||
        uEnd < uStart ||
        vEnd < vStart ||
        uEnd >= uSize ||
        vEnd >= vSize
      ) {
        throw new Error(`${label}.${orientation}[${index}] is out of bounds`);
      }

      rangeCount++;
      for (let u = uStart; u <= uEnd; u++) {
        for (let v = vStart; v <= vEnd; v++) {
          const panel = `${orientation}:${u}:${v}`;
          if (panels.has(panel)) {
            throw new Error(`${label} contains overlapping ranges at ${panel}`);
          }
          panels.add(panel);
        }
      }
    }
  }

  return { panels, ranges: rangeCount };
}

function assertSubset(candidate: Set<string>, explored: Set<string>, label: string): void {
  for (const panel of candidate) {
    if (!explored.has(panel)) {
      throw new Error(`${label} exposes unexplored panel ${panel}`);
    }
  }
}

function validateGrid(terrain: Record<string, unknown>): {
  uSize: number;
  vSize: number;
} {
  const grid = asRecord(terrain.grid, "terrain.grid");
  const uSize = asInteger(grid.uSize, "terrain.grid.uSize");
  const vSize = asInteger(grid.vSize, "terrain.grid.vSize");
  for (const key of ["cellSize", "originX", "originDepth"]) {
    if (typeof grid[key] !== "number" || !Number.isFinite(grid[key])) {
      throw new Error(`terrain.grid.${key} must be a finite number`);
    }
  }
  asRecord(grid.panelCenterOffsets, "terrain.grid.panelCenterOffsets");
  return { uSize, vSize };
}

function validateFeatures(
  rawFeatures: unknown,
  uSize: number,
  vSize: number,
  explored?: Set<string>,
): { featurePanels: number; rangeCount: number } {
  const features = asRecord(rawFeatures, "terrain.features");
  let featurePanels = 0;
  let rangeCount = 0;
  for (const [feature, raw] of Object.entries(features)) {
    if (!featureNames.has(feature)) {
      throw new Error(`invalid terrain feature ${feature}`);
    }
    if (feature === "oil_edge") {
      const directions = asRecord(raw, "terrain.features.oil_edge");
      for (const [direction, directionRaw] of Object.entries(directions)) {
        if (!edgeDirections.has(direction)) {
          throw new Error(`invalid oil edge direction ${direction}`);
        }
        const decoded = decodeRanges(
          directionRaw,
          uSize,
          vSize,
          `terrain.features.oil_edge.${direction}`,
        );
        if (explored) {
          assertSubset(decoded.panels, explored, `oil_edge.${direction}`);
        }
        featurePanels += decoded.panels.size;
        rangeCount += decoded.ranges;
      }
      continue;
    }

    const decoded = decodeRanges(raw, uSize, vSize, `terrain.features.${feature}`);
    if (explored) {
      assertSubset(decoded.panels, explored, feature);
    }
    featurePanels += decoded.panels.size;
    rangeCount += decoded.ranges;
  }
  return { featurePanels, rangeCount };
}

async function main(): Promise<void> {
  const { state, bytes } = await loadInput(process.argv[2]);
  const terrain = terrainFromState(state);
  const { uSize, vSize } = validateGrid(terrain);

  if (terrain.encoding === "postgame-panel-rect-v1") {
    if (uSize === 0 || vSize === 0) {
      throw new Error("post-game terrain grid must be non-empty");
    }
    if (terrain.allRevealed !== true || typeof terrain.beforeRevealExact !== "boolean") {
      throw new Error("post-game terrain must declare allRevealed and beforeRevealExact");
    }
    const explored = decodeRanges(
      terrain.exploredBeforeReveal,
      uSize,
      vSize,
      "terrain.exploredBeforeReveal",
    );
    if (terrain.beforeRevealExact === false && explored.panels.size !== 0) {
      throw new Error("inexact pre-reveal capture must not expose explored ranges");
    }
    const features = validateFeatures(terrain.features, uSize, vSize);
    const stats = asRecord(terrain.stats, "terrain.stats");
    const expectedTotal = uSize * vSize * orientations.length;
    if (stats.totalPanels !== expectedTotal) {
      throw new Error(`totalPanels mismatch: ${String(stats.totalPanels)} != ${expectedTotal}`);
    }
    if (stats.exploredBeforeRevealPanels !== explored.panels.size) {
      throw new Error("exploredBeforeRevealPanels mismatch");
    }
    if (stats.exploredBeforeRevealRanges !== explored.ranges) {
      throw new Error("exploredBeforeRevealRanges mismatch");
    }
    if (stats.finalFeaturePanels !== features.featurePanels) {
      throw new Error("finalFeaturePanels mismatch");
    }
    if (stats.finalFeatureRanges !== features.rangeCount) {
      throw new Error("finalFeatureRanges mismatch");
    }
    if (stats.valid !== true) {
      throw new Error("plugin-side post-game terrain validation failed");
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          encoding: terrain.encoding,
          grid: { uSize, vSize },
          beforeRevealExact: terrain.beforeRevealExact,
          exploredBeforeRevealPanels: explored.panels.size,
          finalFeaturePanels: features.featurePanels,
          finalFeatureRanges: features.rangeCount,
          responseBytes: bytes,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (terrain.encoding !== "panel-rect-v1") {
    throw new Error(`unexpected terrain encoding: ${String(terrain.encoding)}`);
  }

  const exploredResult = decodeRanges(terrain.explored, uSize, vSize, "terrain.explored");
  const features = validateFeatures(
    terrain.features,
    uSize,
    vSize,
    exploredResult.panels,
  );
  const stats = asRecord(terrain.stats, "terrain.stats");
  if (stats.exploredPanels !== exploredResult.panels.size) {
    throw new Error(
      `exploredPanels mismatch: ${String(stats.exploredPanels)} != ${exploredResult.panels.size}`,
    );
  }
  if (stats.featurePanels !== features.featurePanels) {
    throw new Error(
      `featurePanels mismatch: ${String(stats.featurePanels)} != ${features.featurePanels}`,
    );
  }
  const rangeCount = exploredResult.ranges + features.rangeCount;
  if (stats.rangeCount !== rangeCount) {
    throw new Error(`rangeCount mismatch: ${String(stats.rangeCount)} != ${rangeCount}`);
  }
  if (stats.valid !== true) {
    throw new Error("plugin-side terrain validation failed");
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        encoding: terrain.encoding,
        grid: { uSize, vSize },
        exploredPanels: exploredResult.panels.size,
        featurePanels: features.featurePanels,
        rangeCount,
        responseBytes: bytes,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
