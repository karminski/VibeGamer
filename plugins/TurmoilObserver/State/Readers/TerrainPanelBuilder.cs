using System;
using System.Collections.Generic;
using System.Linq;
using Turmoil;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Builds an anti-spoiler terrain raster at the same four-triangle granularity
    /// used by Ground fog. Revealed panels are compressed into deterministic rectangles.
    /// </summary>
    internal static class TerrainPanelBuilder
    {
        private static readonly string[] Orientations = { "top", "left", "right", "bottom" };
        private static readonly string[] EdgeDirections = { "E", "NE", "N", "NW", "W", "SW", "S", "SE" };
        private static Ground _cachedGround;
        private static long _cachedFingerprint;
        private static Dictionary<string, object> _cachedResult;

        internal static Dictionary<string, object> Build(Level level)
        {
            return BuildInternal(level, revealAll: false);
        }

        internal static Dictionary<string, object> BuildExploredRanges(Level level)
        {
            var ground = level?.Data?.Ground;
            if (ground == null || ground.USize <= 0 || ground.VSize <= 0)
            {
                return new Dictionary<string, object>();
            }

            var masks = CreateOrientationMasks(ground.USize, ground.VSize);
            for (var u = 0; u < ground.USize; u++)
            {
                for (var v = 0; v < ground.VSize; v++)
                {
                    foreach (var orientation in Orientations)
                    {
                        masks[orientation][u, v] = IsPanelRevealed(ground, orientation, u, v);
                    }
                }
            }

            return CompressOrientationMasks(masks);
        }

        /// <summary>
        /// True when a dug panel (thickness=0) intersects an oil well polygon.
        /// Matches mole/scanner tunnels that expose oil edges without FogAt clearing
        /// well center/corners — the same visibility Terrain features.oil / oil_edge use.
        /// </summary>
        internal static bool HasRevealedOilContact(Ground ground, Well well)
        {
            return CollectRevealedOilContactCells(ground, well, maxCells: 1).Count > 0;
        }

        /// <summary>
        /// Panel-center samples for thickness-revealed oil contact (anti-spoiler, no well center).
        /// </summary>
        internal static List<Dictionary<string, object>> CollectRevealedOilContactCells(
            Ground ground,
            Well well,
            int maxCells = 256)
        {
            var list = new List<Dictionary<string, object>>();
            if (ground == null || well?.Corners == null || well.Corners.Count < 3 ||
                well.Storage.Oil <= Fix64.Zero ||
                ground.CellCenterI == null || ground.CellMiddleJ == null)
            {
                return list;
            }

            var uSize = ground.USize;
            var vSize = ground.VSize;
            if (uSize <= 0 || vSize <= 0 ||
                uSize > ground.CellCenterI.Length || vSize > ground.CellMiddleJ.Length ||
                uSize > ground.CellLeftI.Length || vSize > ground.CellTopJ.Length)
            {
                return list;
            }

            var polygon = well.Corners
                .Select(p => new FloatPoint((float)p.I, (float)p.J))
                .ToList();
            var seen = new HashSet<long>();

            for (var u = 0; u < uSize; u++)
            {
                for (var v = 0; v < vSize; v++)
                {
                    var hit = false;
                    foreach (var orientation in Orientations)
                    {
                        if (!IsPanelRevealed(ground, orientation, u, v))
                        {
                            continue;
                        }

                        var panel = BuildPanelTriangle(ground, orientation, u, v);
                        if (TriangleIntersectsPolygon(panel, polygon))
                        {
                            hit = true;
                            break;
                        }
                    }

                    if (!hit)
                    {
                        continue;
                    }

                    var key = ((long)u << 32) | (uint)v;
                    if (!seen.Add(key))
                    {
                        continue;
                    }

                    list.Add(new Dictionary<string, object>
                    {
                        ["x"] = (float)ground.CellCenterI[u],
                        ["depth"] = (float)ground.CellMiddleJ[v],
                        ["u"] = u,
                        ["v"] = v,
                        ["source"] = "terrainReveal"
                    });

                    if (list.Count >= maxCells)
                    {
                        return list;
                    }
                }
            }

            return list;
        }

        internal static Dictionary<string, object> BuildReviewTerrain(
            Level level,
            Dictionary<string, object> exploredBeforeReveal,
            bool beforeRevealExact)
        {
            var full = BuildInternal(level, revealAll: true);
            var grid = full.TryGetValue("grid", out var gridValue)
                ? gridValue
                : new Dictionary<string, object>();
            var features = full.TryGetValue("features", out var featureValue)
                ? featureValue
                : new Dictionary<string, object>();
            var fullStats = full.TryGetValue("stats", out var statsValue) &&
                            statsValue is Dictionary<string, object> stats
                ? stats
                : new Dictionary<string, object>();
            var explored = exploredBeforeReveal ?? new Dictionary<string, object>();
            var uSize = ReadInt(grid, "uSize");
            var vSize = ReadInt(grid, "vSize");
            var exploredPanelCount = CountCompressedPanels(explored);
            var exploredRangeCount = CountRanges(explored);
            var finalRangeCount = CountFeatureRanges(features);

            return new Dictionary<string, object>
            {
                ["encoding"] = "postgame-panel-rect-v1",
                ["rangeFormat"] = "[uStart,vStart,uEnd,vEnd] inclusive",
                ["grid"] = grid,
                ["exploredBeforeReveal"] = explored,
                ["beforeRevealExact"] = beforeRevealExact,
                ["allRevealed"] = true,
                ["features"] = features,
                ["stats"] = new Dictionary<string, object>
                {
                    ["totalPanels"] = uSize * vSize * Orientations.Length,
                    ["exploredBeforeRevealPanels"] = exploredPanelCount,
                    ["exploredBeforeRevealRanges"] = exploredRangeCount,
                    ["finalFeaturePanels"] = ReadInt(fullStats, "featurePanels"),
                    ["finalFeatureRanges"] = finalRangeCount,
                    ["valid"] = ReadBool(fullStats, "valid")
                }
            };
        }

        private static Dictionary<string, object> BuildInternal(Level level, bool revealAll)
        {
            var result = CreateEmpty();
            var data = level?.Data;
            var ground = data?.Ground;
            if (ground == null || ground.USize <= 0 || ground.VSize <= 0)
            {
                return result;
            }

            var fingerprint = ComputeFingerprint(data);
            if (!revealAll &&
                ReferenceEquals(ground, _cachedGround) &&
                fingerprint == _cachedFingerprint &&
                _cachedResult != null)
            {
                return _cachedResult;
            }

            var uSize = ground.USize;
            var vSize = ground.VSize;
            var explored = CreateOrientationMasks(uSize, vSize);
            var features = new Dictionary<string, Dictionary<string, bool[,]>>(StringComparer.Ordinal)
            {
                ["oil"] = CreateOrientationMasks(uSize, vSize),
                ["rock"] = CreateOrientationMasks(uSize, vSize),
                ["hard_rock"] = CreateOrientationMasks(uSize, vSize),
                ["destroyed_rock"] = CreateOrientationMasks(uSize, vSize),
                ["destroyed_hard_rock"] = CreateOrientationMasks(uSize, vSize),
                ["lava"] = CreateOrientationMasks(uSize, vSize)
            };
            var oilEdges = new Dictionary<string, Dictionary<string, bool[,]>>(StringComparer.Ordinal);
            foreach (var direction in EdgeDirections)
            {
                oilEdges[direction] = CreateOrientationMasks(uSize, vSize);
            }

            for (var u = 0; u < uSize; u++)
            {
                for (var v = 0; v < vSize; v++)
                {
                    foreach (var orientation in Orientations)
                    {
                        if (!revealAll && !IsPanelRevealed(ground, orientation, u, v))
                        {
                            continue;
                        }

                        explored[orientation][u, v] = true;
                        var panel = BuildPanelTriangle(ground, orientation, u, v);
                        ClassifyWells(data.Wells, panel, orientation, u, v, features["oil"], oilEdges);
                        ClassifyRockWells(
                            data.RockWells,
                            panel,
                            orientation,
                            u,
                            v,
                            features["rock"],
                            revealAll ? features["destroyed_rock"] : null);
                        ClassifyRockWells(
                            data.HardRockWells,
                            panel,
                            orientation,
                            u,
                            v,
                            features["hard_rock"],
                            revealAll ? features["destroyed_hard_rock"] : null);
                        ClassifyLavaWells(data.LavaWells, panel, orientation, u, v, features["lava"]);
                    }
                }
            }

            var exploredOutput = CompressOrientationMasks(explored);
            var featuresOutput = new Dictionary<string, object>(StringComparer.Ordinal);
            var featurePanelCount = 0;
            var rangeCount = CountRanges(exploredOutput);
            var valid = ValidateCompression(explored, exploredOutput);

            var featureNames = revealAll
                ? new[] { "oil", "rock", "hard_rock", "destroyed_rock", "destroyed_hard_rock", "lava" }
                : new[] { "oil", "rock", "hard_rock", "lava" };
            foreach (var featureName in featureNames)
            {
                var masks = features[featureName];
                var output = CompressOrientationMasks(masks);
                if (CountPanels(masks) == 0)
                {
                    continue;
                }

                featuresOutput[featureName] = output;
                featurePanelCount += CountPanels(masks);
                rangeCount += CountRanges(output);
                valid &= IsSubset(masks, explored) && ValidateCompression(masks, output);
            }

            var edgeOutput = new Dictionary<string, object>(StringComparer.Ordinal);
            foreach (var direction in EdgeDirections)
            {
                var masks = oilEdges[direction];
                var count = CountPanels(masks);
                if (count == 0)
                {
                    continue;
                }

                var output = CompressOrientationMasks(masks);
                edgeOutput[direction] = output;
                featurePanelCount += count;
                rangeCount += CountRanges(output);
                valid &= IsSubset(masks, explored) && ValidateCompression(masks, output);
            }

            if (edgeOutput.Count > 0)
            {
                featuresOutput["oil_edge"] = edgeOutput;
            }

            var cellSize = (float)ground.GroundCellSize;
            result["grid"] = new Dictionary<string, object>
            {
                ["uSize"] = uSize,
                ["vSize"] = vSize,
                ["cellSize"] = cellSize,
                ["originX"] = ground.CellLeftI != null && ground.CellLeftI.Length > 0 ? (float)ground.CellLeftI[0] : 0f,
                ["originDepth"] = ground.CellTopJ != null && ground.CellTopJ.Length > 0 ? (float)ground.CellTopJ[0] : 0f,
                ["panelCenterOffsets"] = BuildPanelCenterOffsets(ground, cellSize)
            };
            result["explored"] = exploredOutput;
            result["features"] = featuresOutput;
            result["stats"] = new Dictionary<string, object>
            {
                ["exploredPanels"] = CountPanels(explored),
                ["featurePanels"] = featurePanelCount,
                ["rangeCount"] = rangeCount,
                ["valid"] = valid
            };
            if (!revealAll)
            {
                _cachedGround = ground;
                _cachedFingerprint = fingerprint;
                _cachedResult = result;
            }
            return result;
        }

        private static Dictionary<string, object> CreateEmpty()
        {
            return new Dictionary<string, object>
            {
                ["encoding"] = "panel-rect-v1",
                ["rangeFormat"] = "[uStart,vStart,uEnd,vEnd] inclusive",
                ["grid"] = new Dictionary<string, object>
                {
                    ["uSize"] = 0,
                    ["vSize"] = 0,
                    ["cellSize"] = 0f,
                    ["originX"] = 0f,
                    ["originDepth"] = 0f,
                    ["panelCenterOffsets"] = new Dictionary<string, object>()
                },
                ["explored"] = new Dictionary<string, object>(),
                ["features"] = new Dictionary<string, object>(),
                ["stats"] = new Dictionary<string, object>
                {
                    ["exploredPanels"] = 0,
                    ["featurePanels"] = 0,
                    ["rangeCount"] = 0,
                    ["valid"] = true
                }
            };
        }

        private static Dictionary<string, object> BuildPanelCenterOffsets(Ground ground, float cellSize)
        {
            if (cellSize <= 0f ||
                ground.CellLeftI == null || ground.CellTopJ == null ||
                ground.CellLeftI.Length == 0 || ground.CellTopJ.Length == 0)
            {
                return new Dictionary<string, object>();
            }

            var x0 = (float)ground.CellLeftI[0];
            var y0 = (float)ground.CellTopJ[0];
            return new Dictionary<string, object>
            {
                ["top"] = Offset((float)ground.PanelTopI[0], (float)ground.PanelTopJ[0], x0, y0, cellSize),
                ["left"] = Offset((float)ground.PanelLeftI[0], (float)ground.PanelLeftJ[0], x0, y0, cellSize),
                ["right"] = Offset((float)ground.PanelRightI[0], (float)ground.PanelRightJ[0], x0, y0, cellSize),
                ["bottom"] = Offset((float)ground.PanelBottomI[0], (float)ground.PanelBottomJ[0], x0, y0, cellSize)
            };
        }

        private static List<float> Offset(float x, float y, float x0, float y0, float cellSize)
        {
            return new List<float> { (x - x0) / cellSize, (y - y0) / cellSize };
        }

        private static Dictionary<string, bool[,]> CreateOrientationMasks(int uSize, int vSize)
        {
            var result = new Dictionary<string, bool[,]>(StringComparer.Ordinal);
            foreach (var orientation in Orientations)
            {
                result[orientation] = new bool[uSize, vSize];
            }

            return result;
        }

        private static bool IsPanelRevealed(Ground ground, string orientation, int u, int v)
        {
            switch (orientation)
            {
                case "top":
                    return ground.ThicknessTop[u, v] <= Fix32.Zero;
                case "left":
                    return ground.ThicknessLeft[u, v] <= Fix32.Zero;
                case "right":
                    return ground.ThicknessRight[u, v] <= Fix32.Zero;
                case "bottom":
                    return ground.ThicknessBottom[u, v] <= Fix32.Zero;
                default:
                    return false;
            }
        }

        private static long ComputeFingerprint(LevelData data)
        {
            unchecked
            {
                var hash = 1469598103934665603L;
                var ground = data.Ground;
                for (var u = 0; u < ground.USize; u++)
                {
                    for (var v = 0; v < ground.VSize; v++)
                    {
                        hash = Mix(hash, ground.ThicknessTop[u, v] <= Fix32.Zero ? 1 : 0);
                        hash = Mix(hash, ground.ThicknessLeft[u, v] <= Fix32.Zero ? 1 : 0);
                        hash = Mix(hash, ground.ThicknessRight[u, v] <= Fix32.Zero ? 1 : 0);
                        hash = Mix(hash, ground.ThicknessBottom[u, v] <= Fix32.Zero ? 1 : 0);
                    }
                }

                if (data.Wells != null)
                {
                    foreach (var well in data.Wells)
                    {
                        if (well?.Corners == null)
                        {
                            hash = Mix(hash, 0);
                            continue;
                        }

                        hash = Mix(hash, well.Corners.Count);
                        hash = Mix(hash, well.Storage.Oil > Fix64.Zero ? 1 : 0);
                        foreach (var corner in well.Corners)
                        {
                            hash = Mix(hash, ((float)corner.I).GetHashCode());
                            hash = Mix(hash, ((float)corner.J).GetHashCode());
                        }
                    }
                }

                hash = MixRockState(hash, data.RockWells);
                hash = MixRockState(hash, data.HardRockWells);
                return hash;
            }
        }

        private static long MixRockState(long hash, IList<RockWell> wells)
        {
            unchecked
            {
                if (wells == null)
                {
                    return Mix(hash, 0);
                }

                hash = Mix(hash, wells.Count);
                foreach (var well in wells)
                {
                    var destroyed = well.IsRockDestroyed;
                    hash = Mix(hash, destroyed?.Length ?? 0);
                    if (destroyed == null)
                    {
                        continue;
                    }

                    foreach (var value in destroyed)
                    {
                        hash = Mix(hash, value ? 1 : 0);
                    }
                }

                return hash;
            }
        }

        private static long Mix(long hash, int value)
        {
            unchecked
            {
                return (hash ^ value) * 1099511628211L;
            }
        }

        private static FloatTriangle BuildPanelTriangle(Ground ground, string orientation, int u, int v)
        {
            var left = (float)ground.CellLeftI[u];
            var right = (float)ground.CellRightI[u];
            var top = (float)ground.CellTopJ[v];
            var bottom = (float)ground.CellBottomJ[v];
            var center = new FloatPoint((float)ground.CellCenterI[u], (float)ground.CellMiddleJ[v]);

            switch (orientation)
            {
                case "top":
                    return new FloatTriangle(new FloatPoint(left, top), new FloatPoint(right, top), center);
                case "left":
                    return new FloatTriangle(new FloatPoint(left, top), new FloatPoint(left, bottom), center);
                case "right":
                    return new FloatTriangle(new FloatPoint(right, top), new FloatPoint(right, bottom), center);
                default:
                    return new FloatTriangle(new FloatPoint(left, bottom), new FloatPoint(right, bottom), center);
            }
        }

        private static void ClassifyWells(
            IList<Well> wells,
            FloatTriangle panel,
            string orientation,
            int u,
            int v,
            Dictionary<string, bool[,]> oil,
            Dictionary<string, Dictionary<string, bool[,]>> oilEdges)
        {
            if (wells == null)
            {
                return;
            }

            foreach (var well in wells)
            {
                if (well?.Corners == null || well.Corners.Count < 3 ||
                    well.Storage.Oil <= Fix64.Zero)
                {
                    continue;
                }

                var polygon = well.Corners
                    .Select(p => new FloatPoint((float)p.I, (float)p.J))
                    .ToList();
                if (!TriangleIntersectsPolygon(panel, polygon))
                {
                    continue;
                }

                var boundaryDirections = VisibleBoundaryDirections(panel, polygon).ToList();
                if (boundaryDirections.Count > 0)
                {
                    foreach (var direction in boundaryDirections)
                    {
                        oilEdges[direction][orientation][u, v] = true;
                    }
                }
                else if (PointInPolygon(panel.A, polygon) &&
                    PointInPolygon(panel.B, polygon) &&
                    PointInPolygon(panel.C, polygon))
                {
                    oil[orientation][u, v] = true;
                }
            }
        }

        private static void ClassifyRockWells(
            IList<RockWell> wells,
            FloatTriangle panel,
            string orientation,
            int u,
            int v,
            Dictionary<string, bool[,]> output,
            Dictionary<string, bool[,]> destroyedOutput)
        {
            if (wells == null)
            {
                return;
            }

            foreach (var well in wells)
            {
                if (well.Rocks == null)
                {
                    continue;
                }

                for (var i = 0; i < well.Rocks.Count; i++)
                {
                    var destroyed = well.IsRockDestroyed != null &&
                                    i < well.IsRockDestroyed.Length &&
                                    well.IsRockDestroyed[i];
                    if (!TrianglesIntersect(panel, FromGameTriangle(well.Rocks[i])))
                    {
                        continue;
                    }

                    if (destroyed)
                    {
                        if (destroyedOutput != null)
                        {
                            destroyedOutput[orientation][u, v] = true;
                        }
                    }
                    else
                    {
                        output[orientation][u, v] = true;
                    }
                }
            }
        }

        private static void ClassifyLavaWells(
            IList<LavaWell> wells,
            FloatTriangle panel,
            string orientation,
            int u,
            int v,
            Dictionary<string, bool[,]> output)
        {
            if (wells == null)
            {
                return;
            }

            foreach (var well in wells)
            {
                if (well.Lavas == null)
                {
                    continue;
                }

                foreach (var lava in well.Lavas)
                {
                    if (TrianglesIntersect(panel, FromGameTriangle(lava)))
                    {
                        output[orientation][u, v] = true;
                        return;
                    }
                }
            }
        }

        private static FloatTriangle FromGameTriangle(Triangle triangle)
        {
            return new FloatTriangle(
                new FloatPoint((float)triangle.P1.I, (float)triangle.P1.J),
                new FloatPoint((float)triangle.P2.I, (float)triangle.P2.J),
                new FloatPoint((float)triangle.P3.I, (float)triangle.P3.J));
        }

        private static bool TriangleIntersectsPolygon(FloatTriangle triangle, IList<FloatPoint> polygon)
        {
            if (PointInPolygon(triangle.A, polygon) ||
                PointInPolygon(triangle.B, polygon) ||
                PointInPolygon(triangle.C, polygon))
            {
                return true;
            }

            if (polygon.Any(p => PointInTriangle(p, triangle)))
            {
                return true;
            }

            var triangleEdges = triangle.Edges;
            for (var i = 0; i < polygon.Count; i++)
            {
                var a = polygon[i];
                var b = polygon[(i + 1) % polygon.Count];
                foreach (var edge in triangleEdges)
                {
                    if (SegmentsIntersect(a, b, edge.A, edge.B))
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        private static bool TrianglesIntersect(FloatTriangle a, FloatTriangle b)
        {
            if (PointInTriangle(a.A, b) || PointInTriangle(a.B, b) || PointInTriangle(a.C, b) ||
                PointInTriangle(b.A, a) || PointInTriangle(b.B, a) || PointInTriangle(b.C, a))
            {
                return true;
            }

            foreach (var ae in a.Edges)
            {
                foreach (var be in b.Edges)
                {
                    if (SegmentsIntersect(ae.A, ae.B, be.A, be.B))
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        private static bool PointInPolygon(FloatPoint point, IList<FloatPoint> polygon)
        {
            var inside = false;
            for (var i = 0; i < polygon.Count; i++)
            {
                var j = (i + polygon.Count - 1) % polygon.Count;
                var a = polygon[i];
                var b = polygon[j];
                if (PointOnSegment(point, a, b))
                {
                    return true;
                }

                var intersects = (a.Y > point.Y) != (b.Y > point.Y) &&
                                 point.X < (b.X - a.X) * (point.Y - a.Y) / (b.Y - a.Y) + a.X;
                if (intersects)
                {
                    inside = !inside;
                }
            }

            return inside;
        }

        private static bool PointInTriangle(FloatPoint point, FloatTriangle triangle)
        {
            var d1 = Cross(point, triangle.A, triangle.B);
            var d2 = Cross(point, triangle.B, triangle.C);
            var d3 = Cross(point, triangle.C, triangle.A);
            var hasNegative = d1 < -0.0001f || d2 < -0.0001f || d3 < -0.0001f;
            var hasPositive = d1 > 0.0001f || d2 > 0.0001f || d3 > 0.0001f;
            return !(hasNegative && hasPositive);
        }

        private static float Cross(FloatPoint p, FloatPoint a, FloatPoint b)
        {
            return (p.X - b.X) * (a.Y - b.Y) - (a.X - b.X) * (p.Y - b.Y);
        }

        private static bool SegmentsIntersect(FloatPoint a, FloatPoint b, FloatPoint c, FloatPoint d)
        {
            var abC = Cross(c, a, b);
            var abD = Cross(d, a, b);
            var cdA = Cross(a, c, d);
            var cdB = Cross(b, c, d);
            if (((abC > 0f && abD < 0f) || (abC < 0f && abD > 0f)) &&
                ((cdA > 0f && cdB < 0f) || (cdA < 0f && cdB > 0f)))
            {
                return true;
            }

            return Math.Abs(abC) <= 0.0001f && PointOnSegment(c, a, b) ||
                   Math.Abs(abD) <= 0.0001f && PointOnSegment(d, a, b) ||
                   Math.Abs(cdA) <= 0.0001f && PointOnSegment(a, c, d) ||
                   Math.Abs(cdB) <= 0.0001f && PointOnSegment(b, c, d);
        }

        private static bool PointOnSegment(FloatPoint p, FloatPoint a, FloatPoint b)
        {
            const float epsilon = 0.0001f;
            return p.X >= Math.Min(a.X, b.X) - epsilon &&
                   p.X <= Math.Max(a.X, b.X) + epsilon &&
                   p.Y >= Math.Min(a.Y, b.Y) - epsilon &&
                   p.Y <= Math.Max(a.Y, b.Y) + epsilon &&
                   Math.Abs(Cross(p, a, b)) <= epsilon;
        }

        private static IEnumerable<string> VisibleBoundaryDirections(
            FloatTriangle panel,
            IList<FloatPoint> polygon)
        {
            var directions = new HashSet<string>(StringComparer.Ordinal);
            var signedArea = 0f;
            for (var i = 0; i < polygon.Count; i++)
            {
                var a = polygon[i];
                var b = polygon[(i + 1) % polygon.Count];
                signedArea += a.X * b.Y - b.X * a.Y;
            }

            for (var i = 0; i < polygon.Count; i++)
            {
                var a = polygon[i];
                var b = polygon[(i + 1) % polygon.Count];
                if (!SegmentHasVisibleLengthInTriangle(a, b, panel))
                {
                    continue;
                }

                var dx = b.X - a.X;
                var dy = b.Y - a.Y;
                // Positive signed area is clockwise in the game's downward-positive coordinate system.
                var inwardX = signedArea >= 0f ? -dy : dy;
                var inwardY = signedArea >= 0f ? dx : -dx;
                directions.Add(QuantizeDirection(inwardX, inwardY));
            }

            return directions;
        }

        private static bool SegmentHasVisibleLengthInTriangle(
            FloatPoint a,
            FloatPoint b,
            FloatTriangle triangle)
        {
            var points = new List<FloatPoint>();
            if (PointInTriangle(a, triangle))
            {
                AddUnique(points, a);
            }
            if (PointInTriangle(b, triangle))
            {
                AddUnique(points, b);
            }

            foreach (var edge in triangle.Edges)
            {
                if (TrySegmentIntersectionPoint(a, b, edge.A, edge.B, out var intersection))
                {
                    AddUnique(points, intersection);
                }
                if (PointOnSegment(edge.A, a, b))
                {
                    AddUnique(points, edge.A);
                }
                if (PointOnSegment(edge.B, a, b))
                {
                    AddUnique(points, edge.B);
                }
            }

            for (var i = 0; i < points.Count; i++)
            {
                for (var j = i + 1; j < points.Count; j++)
                {
                    var dx = points[i].X - points[j].X;
                    var dy = points[i].Y - points[j].Y;
                    if (dx * dx + dy * dy > 0.0001f)
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        private static bool TrySegmentIntersectionPoint(
            FloatPoint a,
            FloatPoint b,
            FloatPoint c,
            FloatPoint d,
            out FloatPoint intersection)
        {
            var rx = b.X - a.X;
            var ry = b.Y - a.Y;
            var sx = d.X - c.X;
            var sy = d.Y - c.Y;
            var denominator = rx * sy - ry * sx;
            if (Math.Abs(denominator) <= 0.0001f)
            {
                intersection = default(FloatPoint);
                return false;
            }

            var qpx = c.X - a.X;
            var qpy = c.Y - a.Y;
            var t = (qpx * sy - qpy * sx) / denominator;
            var u = (qpx * ry - qpy * rx) / denominator;
            if (t < -0.0001f || t > 1.0001f || u < -0.0001f || u > 1.0001f)
            {
                intersection = default(FloatPoint);
                return false;
            }

            intersection = new FloatPoint(a.X + t * rx, a.Y + t * ry);
            return true;
        }

        private static void AddUnique(List<FloatPoint> points, FloatPoint candidate)
        {
            foreach (var point in points)
            {
                var dx = point.X - candidate.X;
                var dy = point.Y - candidate.Y;
                if (dx * dx + dy * dy <= 0.0001f)
                {
                    return;
                }
            }

            points.Add(candidate);
        }

        private static string QuantizeDirection(float x, float y)
        {
            if (Math.Abs(x) <= 0.0001f && Math.Abs(y) <= 0.0001f)
            {
                return "E";
            }

            // Game depth increases downward, so negative Y is north.
            var angle = Math.Atan2(-y, x) * 180.0 / Math.PI;
            if (angle < 0)
            {
                angle += 360.0;
            }

            var index = (int)Math.Floor((angle + 22.5) / 45.0) % 8;
            return EdgeDirections[index];
        }

        private static Dictionary<string, object> CompressOrientationMasks(Dictionary<string, bool[,]> masks)
        {
            var result = new Dictionary<string, object>(StringComparer.Ordinal);
            foreach (var orientation in Orientations)
            {
                var ranges = Compress(masks[orientation]);
                if (ranges.Count > 0)
                {
                    result[orientation] = ranges;
                }
            }

            return result;
        }

        private static List<List<int>> Compress(bool[,] mask)
        {
            var uSize = mask.GetLength(0);
            var vSize = mask.GetLength(1);
            var completed = new List<PanelRect>();
            var active = new Dictionary<string, PanelRect>(StringComparer.Ordinal);

            for (var v = 0; v < vSize; v++)
            {
                var next = new Dictionary<string, PanelRect>(StringComparer.Ordinal);
                var u = 0;
                while (u < uSize)
                {
                    if (!mask[u, v])
                    {
                        u++;
                        continue;
                    }

                    var start = u;
                    while (u + 1 < uSize && mask[u + 1, v])
                    {
                        u++;
                    }

                    var end = u;
                    var key = start + ":" + end;
                    if (active.TryGetValue(key, out var rectangle))
                    {
                        rectangle.VEnd = v;
                        next[key] = rectangle;
                    }
                    else
                    {
                        next[key] = new PanelRect(start, v, end, v);
                    }

                    u++;
                }

                foreach (var pair in active)
                {
                    if (!next.ContainsKey(pair.Key))
                    {
                        completed.Add(pair.Value);
                    }
                }

                active = next;
            }

            completed.AddRange(active.Values);
            return completed
                .OrderBy(r => r.VStart)
                .ThenBy(r => r.UStart)
                .Select(r => new List<int> { r.UStart, r.VStart, r.UEnd, r.VEnd })
                .ToList();
        }

        private static int CountPanels(Dictionary<string, bool[,]> masks)
        {
            var count = 0;
            foreach (var mask in masks.Values)
            {
                for (var u = 0; u < mask.GetLength(0); u++)
                {
                    for (var v = 0; v < mask.GetLength(1); v++)
                    {
                        if (mask[u, v])
                        {
                            count++;
                        }
                    }
                }
            }

            return count;
        }

        private static int CountRanges(Dictionary<string, object> compressed)
        {
            var count = 0;
            foreach (var value in compressed.Values)
            {
                if (value is List<List<int>> ranges)
                {
                    count += ranges.Count;
                }
            }

            return count;
        }

        private static int CountCompressedPanels(Dictionary<string, object> compressed)
        {
            var count = 0;
            foreach (var value in compressed.Values)
            {
                if (!(value is List<List<int>> ranges))
                {
                    continue;
                }

                foreach (var range in ranges)
                {
                    if (range == null || range.Count != 4)
                    {
                        continue;
                    }

                    count += (range[2] - range[0] + 1) * (range[3] - range[1] + 1);
                }
            }

            return count;
        }

        private static int CountFeatureRanges(object value)
        {
            if (value is List<List<int>> ranges)
            {
                return ranges.Count;
            }

            if (!(value is Dictionary<string, object> dictionary))
            {
                return 0;
            }

            var count = 0;
            foreach (var child in dictionary.Values)
            {
                count += CountFeatureRanges(child);
            }

            return count;
        }

        private static int ReadInt(object value, string key)
        {
            if (!(value is Dictionary<string, object> dictionary) ||
                !dictionary.TryGetValue(key, out var raw) ||
                raw == null)
            {
                return 0;
            }

            try
            {
                return Convert.ToInt32(raw);
            }
            catch
            {
                return 0;
            }
        }

        private static bool ReadBool(Dictionary<string, object> dictionary, string key)
        {
            if (dictionary == null || !dictionary.TryGetValue(key, out var raw) || raw == null)
            {
                return false;
            }

            try
            {
                return Convert.ToBoolean(raw);
            }
            catch
            {
                return false;
            }
        }

        private static bool IsSubset(
            Dictionary<string, bool[,]> candidate,
            Dictionary<string, bool[,]> superset)
        {
            foreach (var orientation in Orientations)
            {
                var child = candidate[orientation];
                var parent = superset[orientation];
                for (var u = 0; u < child.GetLength(0); u++)
                {
                    for (var v = 0; v < child.GetLength(1); v++)
                    {
                        if (child[u, v] && !parent[u, v])
                        {
                            return false;
                        }
                    }
                }
            }

            return true;
        }

        private static bool ValidateCompression(
            Dictionary<string, bool[,]> masks,
            Dictionary<string, object> compressed)
        {
            foreach (var orientation in Orientations)
            {
                var source = masks[orientation];
                var rebuilt = new bool[source.GetLength(0), source.GetLength(1)];
                if (compressed.TryGetValue(orientation, out var raw) && raw is List<List<int>> ranges)
                {
                    foreach (var range in ranges)
                    {
                        if (range == null || range.Count != 4 ||
                            range[0] < 0 || range[1] < 0 ||
                            range[2] < range[0] || range[3] < range[1] ||
                            range[2] >= source.GetLength(0) || range[3] >= source.GetLength(1))
                        {
                            return false;
                        }

                        for (var u = range[0]; u <= range[2]; u++)
                        {
                            for (var v = range[1]; v <= range[3]; v++)
                            {
                                if (rebuilt[u, v])
                                {
                                    return false;
                                }

                                rebuilt[u, v] = true;
                            }
                        }
                    }
                }

                for (var u = 0; u < source.GetLength(0); u++)
                {
                    for (var v = 0; v < source.GetLength(1); v++)
                    {
                        if (source[u, v] != rebuilt[u, v])
                        {
                            return false;
                        }
                    }
                }
            }

            return true;
        }

        private readonly struct FloatPoint
        {
            internal FloatPoint(float x, float y)
            {
                X = x;
                Y = y;
            }

            internal float X { get; }
            internal float Y { get; }
        }

        private readonly struct FloatSegment
        {
            internal FloatSegment(FloatPoint a, FloatPoint b)
            {
                A = a;
                B = b;
            }

            internal FloatPoint A { get; }
            internal FloatPoint B { get; }
        }

        private readonly struct FloatTriangle
        {
            internal FloatTriangle(FloatPoint a, FloatPoint b, FloatPoint c)
            {
                A = a;
                B = b;
                C = c;
            }

            internal FloatPoint A { get; }
            internal FloatPoint B { get; }
            internal FloatPoint C { get; }
            internal IEnumerable<FloatSegment> Edges
            {
                get
                {
                    yield return new FloatSegment(A, B);
                    yield return new FloatSegment(B, C);
                    yield return new FloatSegment(C, A);
                }
            }
        }

        private sealed class PanelRect
        {
            internal PanelRect(int uStart, int vStart, int uEnd, int vEnd)
            {
                UStart = uStart;
                VStart = vStart;
                UEnd = uEnd;
                VEnd = vEnd;
            }

            internal int UStart { get; }
            internal int VStart { get; }
            internal int UEnd { get; }
            internal int VEnd { get; set; }
        }
    }
}
