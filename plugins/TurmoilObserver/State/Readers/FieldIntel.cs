using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using Turmoil;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Wells known/intel, fog sample, obstacles, pipe estimates, collectibles.
    /// </summary>
    internal static class FieldIntel
    {
        internal static float FillRatio(Fix64 supply, Fix64 storage)
        {
            var cap = (float)(Fix64)storage;
            if (cap <= 0.0001f)
            {
                return 0f;
            }

            return (float)(Fix64)supply / cap;
        }

        internal static bool IsFogged(Ground ground, GamePosition pos)
        {
            if (ground == null)
            {
                return true;
            }

            try
            {
                return ground.FogAt(pos);
            }
            catch
            {
                return true;
            }
        }

        /// <summary>
        /// Any player-visible oil contact: center/corners unfogged, OR dug terrain panels
        /// intersecting the oil polygon (mole/scanner tunnels). Does NOT imply precise center
        /// is fair to expose.
        /// </summary>
        internal static bool IsWellFogClear(Ground ground, Well well)
        {
            if (well == null)
            {
                return false;
            }

            if (IsWellCenterFogClear(ground, well))
            {
                return true;
            }

            if (CountClearedCorners(ground, well) > 0)
            {
                return true;
            }

            // Thickness-revealed panels (terrain oil / oil_edge) without FogAt on corners.
            return TerrainPanelBuilder.HasRevealedOilContact(ground, well);
        }

        /// <summary>
        /// True when visibility comes from dug terrain panels rather than FogAt corners/center.
        /// </summary>
        internal static bool IsWellTerrainOilVisible(Ground ground, Well well)
        {
            return TerrainPanelBuilder.HasRevealedOilContact(ground, well);
        }

        /// <summary>
        /// Well center cell is unfogged — only then expose exact center/radius/supply.
        /// </summary>
        internal static bool IsWellCenterFogClear(Ground ground, Well well)
        {
            if (well == null)
            {
                return false;
            }

            return !IsFogged(ground, well.Position);
        }

        internal static int CountClearedCorners(Ground ground, Well well)
        {
            if (well?.Corners == null)
            {
                return 0;
            }

            var n = 0;
            foreach (var corner in well.Corners)
            {
                if (!IsFogged(ground, corner))
                {
                    n++;
                }
            }

            return n;
        }

        internal static List<Dictionary<string, object>> CollectClearedCorners(Ground ground, Well well)
        {
            var list = new List<Dictionary<string, object>>();
            if (well?.Corners == null)
            {
                return list;
            }

            for (var i = 0; i < well.Corners.Count; i++)
            {
                var corner = well.Corners[i];
                if (IsFogged(ground, corner))
                {
                    continue;
                }

                list.Add(new Dictionary<string, object>
                {
                    ["x"] = (float)corner.I,
                    ["depth"] = (float)corner.J,
                    ["corner"] = i
                });
            }

            return list;
        }

        /// <summary>
        /// Fog-cleared ground cells that lie inside the well disk.
        /// Fair player-visible oil footprint without exposing center/radius/supply.
        /// Used for precise=false probes so agents can judge edge span (2 cells vs 20).
        /// </summary>
        internal static List<Dictionary<string, object>> CollectVisibleWellCells(
            Ground ground,
            Well well,
            int maxCells = 256)
        {
            var list = new List<Dictionary<string, object>>();
            if (ground == null || well == null ||
                ground.CellCenterI == null || ground.CellMiddleJ == null)
            {
                return list;
            }

            var cx = (float)well.Position.I;
            var cy = (float)well.Position.J;
            var r = (float)well.Radius;
            if (r <= 0f)
            {
                return list;
            }

            var r2 = r * r * 1.0001f;
            var uSize = ground.USize;
            var vSize = ground.VSize;
            if (uSize <= 0 || vSize <= 0 ||
                uSize > ground.CellCenterI.Length || vSize > ground.CellMiddleJ.Length)
            {
                return list;
            }

            for (var u = 0; u < uSize; u++)
            {
                var x = (float)ground.CellCenterI[u];
                var dx = x - cx;
                var dx2 = dx * dx;
                if (dx2 > r2)
                {
                    continue;
                }

                for (var v = 0; v < vSize; v++)
                {
                    var depth = (float)ground.CellMiddleJ[v];
                    var dy = depth - cy;
                    if (dx2 + dy * dy > r2)
                    {
                        continue;
                    }

                    var pos = new GamePosition(ground.CellCenterI[u], ground.CellMiddleJ[v]);
                    if (IsFogged(ground, pos))
                    {
                        continue;
                    }

                    list.Add(new Dictionary<string, object>
                    {
                        ["x"] = x,
                        ["depth"] = depth,
                        ["u"] = u,
                        ["v"] = v
                    });

                    if (list.Count >= maxCells)
                    {
                        return list;
                    }
                }
            }

            return list;
        }

        /// <summary>
        /// Attach sparse visible oil footprint for imprecise well hints.
        /// Merges FogAt-cleared disk cells with thickness-revealed oil-contact panels.
        /// </summary>
        internal static void AttachVisibleCells(
            Dictionary<string, object> entry,
            Ground ground,
            Well well)
        {
            if (entry == null)
            {
                return;
            }

            var cells = CollectVisibleWellCells(ground, well);
            var terrainCells = TerrainPanelBuilder.CollectRevealedOilContactCells(ground, well);
            if (terrainCells.Count > 0)
            {
                var seen = new HashSet<long>();
                foreach (var cell in cells)
                {
                    if (cell.TryGetValue("u", out var uObj) && cell.TryGetValue("v", out var vObj))
                    {
                        seen.Add(((long)Convert.ToInt32(uObj) << 32) | (uint)Convert.ToInt32(vObj));
                    }
                }

                foreach (var cell in terrainCells)
                {
                    var u = Convert.ToInt32(cell["u"]);
                    var v = Convert.ToInt32(cell["v"]);
                    var key = ((long)u << 32) | (uint)v;
                    if (!seen.Add(key))
                    {
                        continue;
                    }

                    cells.Add(cell);
                }
            }

            entry["visibleCells"] = cells;
            entry["visibleCellsCount"] = cells.Count;
        }

        /// <summary>
        /// Partial visibility from dug terrain oil contact (mole/scanner), corners may still be fogged.
        /// </summary>
        internal static Dictionary<string, object> BuildTerrainPartialHintEntry(
            int wi,
            List<Dictionary<string, object>> visibleCells)
        {
            return new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = false,
                ["probe"] = "terrainPartial",
                ["detected"] = true,
                ["clearedCorners"] = new List<Dictionary<string, object>>(),
                ["visibleCells"] = visibleCells ?? new List<Dictionary<string, object>>(),
                ["visibleCellsCount"] = visibleCells?.Count ?? 0
            };
        }

        internal static Dictionary<string, object> BuildWellSupplyEntry(int wi, Well w, bool includeSupply)
        {
            var entry = new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = true,
                ["x"] = (float)w.Position.I,
                ["depth"] = (float)w.Position.J,
                ["radius"] = (float)w.Radius
            };

            if (!includeSupply)
            {
                return entry;
            }

            entry["oil"] = (float)(Fix64)w.Supply.Oil;
            entry["gas"] = (float)(Fix64)w.Supply.Gas;
            entry["water"] = (float)(Fix64)w.Supply.Water;
            entry["oilCapacity"] = (float)(Fix64)w.Storage.Oil;
            entry["gasCapacity"] = (float)(Fix64)w.Storage.Gas;
            entry["waterCapacity"] = (float)(Fix64)w.Storage.Water;
            entry["fillOil"] = FillRatio(w.Supply.Oil, w.Storage.Oil);
            entry["fillGas"] = FillRatio(w.Supply.Gas, w.Storage.Gas);
            entry["fillWater"] = FillRatio(w.Supply.Water, w.Storage.Water);
            // Remaining supply only — Storage is capacity and stays >0 after depletion.
            entry["hasOil"] = w.Supply.Oil > Fix64.Zero;
            entry["hasGas"] = w.Supply.Gas > Fix64.Zero;
            entry["hasWater"] = w.Supply.Water > Fix64.Zero;
            entry["depleted"] = w.Supply.Oil <= Fix64.Zero;
            return entry;
        }

        /// <summary>
        /// True when the well still has remaining oil supply (not capacity).
        /// Safe to call without exposing coordinates.
        /// </summary>
        internal static bool WellHasOilSupply(Well well)
        {
            return well != null && well.Supply.Oil > Fix64.Zero;
        }

        /// <summary>
        /// Unambiguous lifecycle for agent decisions.
        /// hinted | partial | connected_live | depleted | missed
        /// </summary>
        internal static string ResolveWellLifecycle(
            bool hit,
            bool centerClear,
            bool fogPartial,
            bool dowserDone,
            bool hasOil)
        {
            if (hit)
            {
                return hasOil ? "connected_live" : "depleted";
            }

            if (centerClear)
            {
                return hasOil ? "partial" : "missed";
            }

            if (fogPartial)
            {
                return "partial";
            }

            if (dowserDone)
            {
                return "hinted";
            }

            return "partial";
        }

        /// <summary>
        /// Attach lifecycle fields. For hit wells, expose hasOil/depleted even when center fog remains
        /// (remaining supply is not a spoiler once the well was already contacted).
        /// </summary>
        internal static void AttachWellLifecycle(
            Dictionary<string, object> entry,
            Well well,
            bool hit,
            bool centerClear,
            bool fogPartial,
            bool dowserDone)
        {
            if (entry == null || well == null)
            {
                return;
            }

            var hasOil = WellHasOilSupply(well);
            // Only reveal supply flags when fair: precise center, or historical hit/contact.
            var mayExposeSupply = centerClear || hit;
            if (mayExposeSupply)
            {
                entry["hasOil"] = hasOil;
                entry["depleted"] = !hasOil;
            }
            else if (entry.ContainsKey("hasOil"))
            {
                hasOil = entry["hasOil"] is bool b && b;
            }
            else
            {
                // Unknown remaining oil for pure hints — treat as not depleted for extend flags.
                hasOil = true;
            }

            var lifecycle = ResolveWellLifecycle(hit, centerClear, fogPartial, dowserDone, hasOil);
            entry["lifecycle"] = lifecycle;
            // Historical connection vs current production.
            entry["hit"] = hit;
            // Extend only when contacted, still has oil, and center is not yet fair to snap-to.
            entry["readyToExtend"] = hit && hasOil && !centerClear;
            if (lifecycle == "depleted" || lifecycle == "missed")
            {
                entry["readyToExtend"] = false;
                entry["readyToDrill"] = false;
            }
        }

        /// <summary>
        /// Dowser-only detection: surface hintX (where the dowser stopped), no well center/radius.
        /// readyToDrill signals the agent may vertical-pipe at hintX without scanner/mole first.
        /// </summary>
        internal static Dictionary<string, object> BuildDowserHintEntry(int wi, float hintX, int dowserId)
        {
            return new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = false,
                ["probe"] = "dowser",
                ["hintX"] = hintX,
                ["done"] = true,
                ["dowserId"] = dowserId,
                ["readyToDrill"] = true,
                ["suggestToX"] = hintX
            };
        }

        /// <summary>
        /// Edge / drill contact without center fog clear: contact points only (no center/radius/amounts).
        /// readyToExtend is set later by AttachWellLifecycle from remaining supply.
        /// </summary>
        internal static Dictionary<string, object> BuildDrillHitHintEntry(
            int wi,
            List<Dictionary<string, object>> contactPoints)
        {
            return new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = false,
                ["probe"] = "drillHit",
                ["detected"] = true,
                ["contactPoints"] = contactPoints ?? new List<Dictionary<string, object>>(),
                ["readyToExtend"] = false
            };
        }

        /// <summary>
        /// Partial fog (corners visible, center still fogged): cleared corner samples only.
        /// </summary>
        internal static Dictionary<string, object> BuildFogPartialHintEntry(
            int wi,
            List<Dictionary<string, object>> clearedCorners)
        {
            return new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = false,
                ["probe"] = "fogPartial",
                ["detected"] = true,
                ["clearedCorners"] = clearedCorners ?? new List<Dictionary<string, object>>()
            };
        }

        /// <summary>
        /// Mole-found gas/water well: detection flag only (no center/radius spoiler).
        /// </summary>
        internal static Dictionary<string, object> BuildMoleWellHintEntry(int wi, string kind)
        {
            return new Dictionary<string, object>
            {
                ["id"] = wi,
                ["precise"] = false,
                ["probe"] = "mole",
                ["kind"] = kind,
                ["detected"] = true
            };
        }

        internal static bool EntryHasPreciseCoords(Dictionary<string, object> entry)
        {
            if (entry == null)
            {
                return false;
            }

            if (entry.TryGetValue("precise", out var p) && p is bool b)
            {
                return b;
            }

            return entry.ContainsKey("x") && entry.ContainsKey("depth");
        }

        internal static Dictionary<string, object> BuildMoleIntel(LevelData data)
        {
            var intel = new Dictionary<string, object>();
            var gasWells = new List<Dictionary<string, object>>();
            var waterWells = new List<Dictionary<string, object>>();
            var lavaWells = new List<Dictionary<string, object>>();
            var hardRocks = new List<Dictionary<string, object>>();

            var gasFound = ReflectionUtil.GetMemberValue<IList>(data, "GasWellsFound");
            if (gasFound != null && data.Wells != null)
            {
                foreach (var item in gasFound)
                {
                    if (!(item is Well well))
                    {
                        continue;
                    }

                    var id = data.Wells.IndexOf(well);
                    // Anti-spoiler: mole detection without exact well center/radius.
                    gasWells.Add(BuildMoleWellHintEntry(id, "gas"));
                }
            }

            var waterFound = ReflectionUtil.GetMemberValue<IList>(data, "WaterWellsFound");
            if (waterFound != null && data.Wells != null)
            {
                foreach (var item in waterFound)
                {
                    if (!(item is Well well))
                    {
                        continue;
                    }

                    var id = data.Wells.IndexOf(well);
                    waterWells.Add(BuildMoleWellHintEntry(id, "water"));
                }
            }

            var lavaFound = ReflectionUtil.GetMemberValue<IList>(data, "LavaWellsFound");
            if (lavaFound != null && data.LavaWells != null)
            {
                foreach (var item in lavaFound)
                {
                    var idx = -1;
                    if (item is int i)
                    {
                        idx = i;
                    }
                    else if (item != null)
                    {
                        int.TryParse(item.ToString(), out idx);
                    }

                    if (idx < 0 || idx >= data.LavaWells.Count)
                    {
                        continue;
                    }

                    var lw = data.LavaWells[idx];
                    // Anti-spoiler: mole lava detection without exact bounds/center.
                    lavaWells.Add(new Dictionary<string, object>
                    {
                        ["id"] = idx,
                        ["precise"] = false,
                        ["probe"] = "mole",
                        ["kind"] = "lava",
                        ["detected"] = true
                    });
                }
            }

            var hardFound = ReflectionUtil.GetMemberValue<bool[][]>(data, "HardRockWellsFound");
            if (hardFound != null && data.HardRockWells != null)
            {
                for (var k = 0; k < hardFound.Length && k < data.HardRockWells.Count; k++)
                {
                    var row = hardFound[k];
                    if (row == null)
                    {
                        continue;
                    }

                    var rockWell = data.HardRockWells[k];
                    for (var l = 0; l < row.Length; l++)
                    {
                        if (!row[l] || rockWell.Rocks == null || l >= rockWell.Rocks.Count)
                        {
                            continue;
                        }

                        var mean = rockWell.Rocks[l].GetMeanPosition();
                        hardRocks.Add(new Dictionary<string, object>
                        {
                            ["hardRockWellIndex"] = k,
                            ["triangleIndex"] = l,
                            ["x"] = (float)mean.I,
                            ["depth"] = (float)mean.J,
                            ["destroyed"] = rockWell.IsRockDestroyed != null && l < rockWell.IsRockDestroyed.Length && rockWell.IsRockDestroyed[l]
                        });
                    }
                }
            }

            intel["gasWells"] = gasWells;
            intel["waterWells"] = waterWells;
            intel["lavaWells"] = lavaWells;
            intel["hardRocks"] = hardRocks;
            return intel;
        }

        internal static string InferMoleGoalKind(Mole mole, LevelData data)
        {
            if (mole == null || data == null)
            {
                return "unknown";
            }

            const float epsSq = 16f;
            var gx = (float)mole.Goal.I;
            var gd = (float)mole.Goal.J;

            if (data.LavaWells != null)
            {
                foreach (var lw in data.LavaWells)
                {
                    var cx = (float)((lw.Left + lw.Right) * Fix32.Half);
                    var cy = (float)((lw.Top + lw.Bottom) * Fix32.Half);
                    var dx = gx - cx;
                    var dy = gd - cy;
                    if (dx * dx + dy * dy <= epsSq)
                    {
                        return "lava";
                    }
                }
            }

            if (MatchesWellGoal(ReflectionUtil.GetMemberValue<IList>(data, "GasWellsFound"), data.Wells, gx, gd, epsSq))
            {
                return "gas";
            }

            if (MatchesWellGoal(ReflectionUtil.GetMemberValue<IList>(data, "WaterWellsFound"), data.Wells, gx, gd, epsSq))
            {
                return "water";
            }

            if (MatchesHardRockGoal(data, gx, gd, epsSq))
            {
                return "hardRock";
            }

            if (mole.Done)
            {
                return "done";
            }

            return "wander";
        }

        private static bool MatchesWellGoal(IList found, IList<Well> wells, float gx, float gd, float epsSq)
        {
            if (found == null || wells == null)
            {
                return false;
            }

            foreach (var item in found)
            {
                if (!(item is Well well) || well == null)
                {
                    continue;
                }

                var dx = gx - (float)well.Position.I;
                var dy = gd - (float)well.Position.J;
                if (dx * dx + dy * dy <= epsSq)
                {
                    return true;
                }
            }

            return false;
        }

        private static bool MatchesHardRockGoal(LevelData data, float gx, float gd, float epsSq)
        {
            var hardFound = ReflectionUtil.GetMemberValue<bool[][]>(data, "HardRockWellsFound");
            if (hardFound == null || data.HardRockWells == null)
            {
                return false;
            }

            for (var k = 0; k < hardFound.Length && k < data.HardRockWells.Count; k++)
            {
                var row = hardFound[k];
                var rockWell = data.HardRockWells[k];
                if (row == null || rockWell.Rocks == null)
                {
                    continue;
                }

                for (var l = 0; l < row.Length && l < rockWell.Rocks.Count; l++)
                {
                    if (!row[l])
                    {
                        continue;
                    }

                    var mean = rockWell.Rocks[l].GetMeanPosition();
                    var dx = gx - (float)mean.I;
                    var dy = gd - (float)mean.J;
                    if (dx * dx + dy * dy <= epsSq)
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        internal static bool MatchesIntelPoint(Dictionary<string, object> moleIntel, string key, float x, float depth, float eps)
        {
            if (!moleIntel.TryGetValue(key, out var raw) || !(raw is List<Dictionary<string, object>> list))
            {
                return false;
            }

            foreach (var e in list)
            {
                if (!e.ContainsKey("x") || !e.ContainsKey("depth"))
                {
                    continue;
                }

                var ex = Convert.ToSingle(e["x"], CultureInfo.InvariantCulture);
                var ed = Convert.ToSingle(e["depth"], CultureInfo.InvariantCulture);
                if (Math.Abs(ex - x) <= eps && Math.Abs(ed - depth) <= eps)
                {
                    return true;
                }
            }

            return false;
        }

        internal static Dictionary<string, object> BuildObstacles(Level level, Dictionary<string, object> moleIntel)
        {
            var result = new Dictionary<string, object>();
            var rocks = new List<Dictionary<string, object>>();
            var lavas = new List<Dictionary<string, object>>();
            var data = level.Data;
            var ground = data?.Ground;

            var hardFoundSet = new HashSet<string>();
            if (moleIntel != null && moleIntel.TryGetValue("hardRocks", out var hrRaw) && hrRaw is List<Dictionary<string, object>> hrList)
            {
                foreach (var hr in hrList)
                {
                    hardFoundSet.Add(hr["hardRockWellIndex"] + ":" + hr["triangleIndex"]);
                }
            }

            void AddRockList(IList<RockWell> list, bool hardList)
            {
                if (list == null)
                {
                    return;
                }

                for (var i = 0; i < list.Count; i++)
                {
                    var rw = list[i];
                    if (rw.Rocks == null)
                    {
                        continue;
                    }

                    for (var j = 0; j < rw.Rocks.Count; j++)
                    {
                        var destroyed = rw.IsRockDestroyed != null && j < rw.IsRockDestroyed.Length && rw.IsRockDestroyed[j];
                        var mean = rw.Rocks[j].GetMeanPosition();
                        var fogClear = !IsFogged(ground, mean);
                        var found = hardList && hardFoundSet.Contains(i + ":" + j);
                        if (!destroyed && !fogClear && !found)
                        {
                            continue;
                        }

                        rocks.Add(new Dictionary<string, object>
                        {
                            ["kind"] = "rock",
                            ["hard"] = hardList || rw.IsHardRock,
                            ["destroyed"] = destroyed,
                            ["wellIndex"] = i,
                            ["triangleIndex"] = j,
                            ["x"] = (float)mean.I,
                            ["depth"] = (float)mean.J,
                            ["left"] = (float)rw.Left,
                            ["right"] = (float)rw.Right,
                            ["top"] = (float)rw.Top,
                            ["bottom"] = (float)rw.Bottom,
                            ["source"] = destroyed ? "destroyed" : (found ? "moleFound" : "fogClear")
                        });
                    }
                }
            }

            AddRockList(data.RockWells, hardList: false);
            AddRockList(data.HardRockWells, hardList: true);

            if (moleIntel != null && moleIntel.TryGetValue("lavaWells", out var lavaRaw) && lavaRaw is List<Dictionary<string, object>> lavaList)
            {
                foreach (var lava in lavaList)
                {
                    lavas.Add(new Dictionary<string, object>(lava)
                    {
                        ["kind"] = "lava",
                        ["source"] = "moleFound"
                    });
                }
            }

            // Also include fog-cleared lava triangles (player can see them).
            if (data.LavaWells != null)
            {
                var foundIds = new HashSet<int>();
                if (moleIntel != null && moleIntel.TryGetValue("lavaWells", out var lf) && lf is List<Dictionary<string, object>> foundLava)
                {
                    foreach (var e in foundLava)
                    {
                        if (e.ContainsKey("id"))
                        {
                            foundIds.Add(Convert.ToInt32(e["id"], CultureInfo.InvariantCulture));
                        }
                    }
                }

                for (var i = 0; i < data.LavaWells.Count; i++)
                {
                    if (foundIds.Contains(i))
                    {
                        continue;
                    }

                    var lw = data.LavaWells[i];
                    if (lw.Lavas == null || lw.Lavas.Count == 0)
                    {
                        continue;
                    }

                    var mean = lw.Lavas[0].GetMeanPosition();
                    if (IsFogged(ground, mean))
                    {
                        continue;
                    }

                    lavas.Add(new Dictionary<string, object>
                    {
                        ["kind"] = "lava",
                        ["id"] = i,
                        ["left"] = (float)lw.Left,
                        ["right"] = (float)lw.Right,
                        ["top"] = (float)lw.Top,
                        ["bottom"] = (float)lw.Bottom,
                        ["x"] = (float)((lw.Left + lw.Right) * Fix32.Half),
                        ["depth"] = (float)((lw.Top + lw.Bottom) * Fix32.Half),
                        ["source"] = "fogClear"
                    });
                }
            }

            result["rocks"] = rocks;
            result["lavas"] = lavas;
            result["rockCount"] = rocks.Count;
            result["lavaCount"] = lavas.Count;
            return result;
        }

        internal static Dictionary<string, object> BuildFogCleared(Ground ground)
        {
            var result = new Dictionary<string, object>
            {
                ["cellSize"] = 0f,
                ["uSize"] = 0,
                ["vSize"] = 0,
                ["stride"] = 1,
                ["count"] = 0,
                ["cells"] = new List<Dictionary<string, object>>()
            };

            if (ground == null)
            {
                return result;
            }

            var uSize = ground.USize;
            var vSize = ground.VSize;
            var cellSize = (float)ground.GroundCellSize;
            var stride = 1;
            // If grid is large, start with stride 2 to keep JSON bounded.
            if (uSize * vSize > 4000)
            {
                stride = 2;
            }

            var cells = new List<Dictionary<string, object>>();
            for (var u = 0; u < uSize; u += stride)
            {
                for (var v = 0; v < vSize; v += stride)
                {
                    if (ground.CellCenterI == null || ground.CellMiddleJ == null ||
                        u >= ground.CellCenterI.Length || v >= ground.CellMiddleJ.Length)
                    {
                        continue;
                    }

                    var pos = new GamePosition(ground.CellCenterI[u], ground.CellMiddleJ[v]);
                    if (IsFogged(ground, pos))
                    {
                        continue;
                    }

                    cells.Add(new Dictionary<string, object>
                    {
                        ["x"] = (float)pos.I,
                        ["depth"] = (float)pos.J,
                        ["u"] = u,
                        ["v"] = v
                    });
                }
            }

            if (cells.Count > 2000 && stride == 1)
            {
                stride = 2;
                cells.Clear();
                for (var u = 0; u < uSize; u += stride)
                {
                    for (var v = 0; v < vSize; v += stride)
                    {
                        if (ground.CellCenterI == null || ground.CellMiddleJ == null ||
                            u >= ground.CellCenterI.Length || v >= ground.CellMiddleJ.Length)
                        {
                            continue;
                        }

                        var pos = new GamePosition(ground.CellCenterI[u], ground.CellMiddleJ[v]);
                        if (IsFogged(ground, pos))
                        {
                            continue;
                        }

                        cells.Add(new Dictionary<string, object>
                        {
                            ["x"] = (float)pos.I,
                            ["depth"] = (float)pos.J,
                            ["u"] = u,
                            ["v"] = v
                        });
                    }
                }
            }

            result["cellSize"] = cellSize;
            result["uSize"] = uSize;
            result["vSize"] = vSize;
            result["stride"] = stride;
            result["count"] = cells.Count;
            result["cells"] = cells;
            return result;
        }

        internal const int MaxPipeEstimates = 24;
        internal const int MaxPipeCorridors = 16;
        internal const int PipeCorridorSamples = 8;

        /// <summary>
        /// Compact fog-along-pipe summary so the agent can treat drilling as probing
        /// without dumping the full fogCleared grid.
        /// </summary>
        internal static List<Dictionary<string, object>> BuildPipeCorridors(LevelData data)
        {
            var corridors = new List<Dictionary<string, object>>();
            if (data?.Pipes == null || data.Ground == null)
            {
                return corridors;
            }

            for (var i = 0; i < data.Pipes.Count && corridors.Count < MaxPipeCorridors; i++)
            {
                var p = data.Pipes[i];
                if (p == null || p.Destroyed)
                {
                    continue;
                }

                var start = p.StartElbow != null ? p.StartElbow.Position : default(GamePosition);
                var end = p.EndElbow != null ? p.EndElbow.Position : default(GamePosition);
                var tip = p.DrillPosition;

                var samples = new List<Dictionary<string, object>>();
                var cleared = 0;
                var fogged = 0;
                // Sample along start → current drill tip (the opened corridor).
                for (var s = 0; s < PipeCorridorSamples; s++)
                {
                    var t = PipeCorridorSamples <= 1 ? 1f : s / (float)(PipeCorridorSamples - 1);
                    var x = (float)start.I + ((float)tip.I - (float)start.I) * t;
                    var depth = (float)start.J + ((float)tip.J - (float)start.J) * t;
                    var pos = new GamePosition(new Fix32(x), new Fix32(depth));
                    var isFog = IsFogged(data.Ground, pos);
                    if (isFog)
                    {
                        fogged++;
                    }
                    else
                    {
                        cleared++;
                    }

                    // Keep endpoints + mid sparse to bound JSON (first, mid, last always).
                    if (s == 0 || s == PipeCorridorSamples / 2 || s == PipeCorridorSamples - 1 || s % 2 == 0)
                    {
                        samples.Add(new Dictionary<string, object>
                        {
                            ["x"] = x,
                            ["depth"] = depth,
                            ["fogged"] = isFog
                        });
                    }
                }

                var tipFogged = IsFogged(data.Ground, tip);
                var endElbow = p.EndElbow;
                var tipConnectedWell = endElbow != null && endElbow.Well != null;
                var tipHasOil = tipConnectedWell && endElbow.Well.Supply.Oil > Fix64.Zero;
                corridors.Add(new Dictionary<string, object>
                {
                    ["pipeId"] = i,
                    ["done"] = p.Done,
                    ["start"] = new Dictionary<string, object>
                    {
                        ["x"] = (float)start.I,
                        ["depth"] = (float)start.J
                    },
                    ["tip"] = new Dictionary<string, object>
                    {
                        ["x"] = (float)tip.I,
                        ["depth"] = (float)tip.J
                    },
                    ["end"] = new Dictionary<string, object>
                    {
                        ["x"] = (float)end.I,
                        ["depth"] = (float)end.J
                    },
                    ["progressStart"] = (float)p.ProgressStart,
                    ["progressEnd"] = (float)p.ProgressEnd,
                    ["clearedCount"] = cleared,
                    ["foggedCount"] = fogged,
                    ["tipFogged"] = tipFogged,
                    ["tipConnectedWell"] = tipConnectedWell,
                    ["tipHasOil"] = tipHasOil,
                    // Semantic: drilling clears fog; empty ahead often means keep extending.
                    ["probeNote"] = "pipe_clears_fog",
                    ["samples"] = samples
                });
            }

            return corridors;
        }

        internal static List<Dictionary<string, object>> BuildPipeEstimates(
            Level level,
            List<Dictionary<string, object>> wellsKnown)
        {
            var estimates = new List<Dictionary<string, object>>();
            var data = level.Data;
            if (data?.Elbows == null || wellsKnown == null || wellsKnown.Count == 0)
            {
                return estimates;
            }

            for (var ei = 0; ei < data.Elbows.Count && estimates.Count < MaxPipeEstimates; ei++)
            {
                var elbow = data.Elbows[ei];
                if (elbow == null || !elbow.Done || elbow.Closed || elbow.Destroyed)
                {
                    continue;
                }

                foreach (var wellEntry in wellsKnown)
                {
                    if (estimates.Count >= MaxPipeEstimates)
                    {
                        break;
                    }

                    var wellId = Convert.ToInt32(wellEntry["id"], CultureInfo.InvariantCulture);
                    var elbowWell = ReflectionUtil.GetPrivatePropertyOrFieldInt(elbow, "WellIndex");
                    if (elbowWell == wellId)
                    {
                        continue;
                    }

                    // Skip depleted / missed — no legal production candidate.
                    if (wellEntry.TryGetValue("lifecycle", out var lifeObj))
                    {
                        var life = lifeObj as string ?? lifeObj?.ToString();
                        if (life == "depleted" || life == "missed")
                        {
                            continue;
                        }
                    }

                    foreach (var target in CollectVisiblePipeTargets(wellEntry))
                    {
                        if (estimates.Count >= MaxPipeEstimates)
                        {
                            break;
                        }

                        var entry = BuildPipeEstimateEntry(level, ei, elbow, target.position, wellId);
                        if (entry == null)
                        {
                            continue;
                        }

                        entry["targetSource"] = target.source;
                        if (!EntryHasPreciseCoords(wellEntry))
                        {
                            // Imprecise wells must use toX+toDepth; keep toWell off the estimate.
                            entry.Remove("toWell");
                        }

                        estimates.Add(entry);
                    }
                }
            }

            return estimates;
        }

        private struct PipeTargetCandidate
        {
            public GamePosition position;
            public string source;
        }

        /// <summary>
        /// Visible-only drill targets: precise center, contact points, cleared corners, or visible cells.
        /// Never invents hidden well centers from dowser-only hints (hintX has no depth).
        /// </summary>
        private static List<PipeTargetCandidate> CollectVisiblePipeTargets(Dictionary<string, object> wellEntry)
        {
            var targets = new List<PipeTargetCandidate>();
            if (wellEntry == null)
            {
                return targets;
            }

            if (EntryHasPreciseCoords(wellEntry))
            {
                targets.Add(new PipeTargetCandidate
                {
                    position = new GamePosition(
                        (Fix32)Convert.ToSingle(wellEntry["x"], CultureInfo.InvariantCulture),
                        (Fix32)Convert.ToSingle(wellEntry["depth"], CultureInfo.InvariantCulture)),
                    source = "precise_center"
                });
                return targets;
            }

            AddCoordListTargets(wellEntry, "contactPoints", "contact", targets, max: 2);
            if (targets.Count > 0)
            {
                return targets;
            }

            AddCoordListTargets(wellEntry, "clearedCorners", "cleared_corner", targets, max: 2);
            if (targets.Count > 0)
            {
                return targets;
            }

            AddCoordListTargets(wellEntry, "visibleCells", "visible_cell", targets, max: 2);
            return targets;
        }

        private static void AddCoordListTargets(
            Dictionary<string, object> wellEntry,
            string key,
            string source,
            List<PipeTargetCandidate> targets,
            int max)
        {
            if (!wellEntry.TryGetValue(key, out var raw) || !(raw is IEnumerable enumerable))
            {
                return;
            }

            foreach (var item in enumerable)
            {
                if (targets.Count >= max)
                {
                    return;
                }

                if (!(item is Dictionary<string, object> d) ||
                    !d.ContainsKey("x") ||
                    !d.ContainsKey("depth"))
                {
                    continue;
                }

                targets.Add(new PipeTargetCandidate
                {
                    position = new GamePosition(
                        (Fix32)Convert.ToSingle(d["x"], CultureInfo.InvariantCulture),
                        (Fix32)Convert.ToSingle(d["depth"], CultureInfo.InvariantCulture)),
                    source = source
                });
            }
        }

        internal static Dictionary<string, object> EstimatePipeToPoint(Level level, GamePosition target)
        {
            var data = level.Data;
            if (data?.Elbows == null)
            {
                return null;
            }

            Elbow best = null;
            var bestIndex = -1;
            var bestDist = float.MaxValue;
            for (var i = 0; i < data.Elbows.Count; i++)
            {
                var e = data.Elbows[i];
                if (e == null || !e.Done || e.Closed || e.Destroyed)
                {
                    continue;
                }

                var dx = (float)(e.Position.I - target.I);
                var dy = (float)(e.Position.J - target.J);
                var d = dx * dx + dy * dy;
                if (d < bestDist)
                {
                    bestDist = d;
                    best = e;
                    bestIndex = i;
                }
            }

            if (best == null)
            {
                return null;
            }

            return BuildPipeEstimateEntry(level, bestIndex, best, target, toWell: -1);
        }

        internal static Dictionary<string, object> BuildPipeEstimateEntry(
            Level level,
            int elbowIndex,
            Elbow elbow,
            GamePosition target,
            int toWell)
        {
            try
            {
                Fix32 rockCost;
                Fix32 waterSavings;
                Fix32 hitHardRockProgress;
                var basePrice = level.EstimatePipeBuildPrice(
                    elbow,
                    target,
                    out rockCost,
                    out waterSavings,
                    out hitHardRockProgress);
                var entry = new Dictionary<string, object>
                {
                    ["fromElbow"] = elbowIndex,
                    ["toX"] = (float)target.I,
                    ["toDepth"] = (float)target.J,
                    ["basePrice"] = (float)basePrice,
                    ["rockCost"] = (float)rockCost,
                    ["waterSavings"] = (float)waterSavings,
                    ["hitHardRockProgress"] = (float)hitHardRockProgress,
                    ["totalHint"] = (float)(basePrice + rockCost)
                };
                if (toWell >= 0)
                {
                    entry["toWell"] = toWell;
                }

                return entry;
            }
            catch
            {
                return null;
            }
        }

        internal static List<Dictionary<string, object>> BuildDynamiteList(LevelData data)
        {
            var list = new List<Dictionary<string, object>>();
            if (data?.Dynamite == null)
            {
                return list;
            }

            for (var i = 0; i < data.Dynamite.Count; i++)
            {
                var d = data.Dynamite[i];
                if (d == null)
                {
                    continue;
                }

                list.Add(new Dictionary<string, object>
                {
                    ["id"] = i,
                    ["x"] = (float)d.Position.I,
                    ["depth"] = (float)d.Position.J,
                    ["goalX"] = (float)d.Goal.I,
                    ["goalDepth"] = (float)d.Goal.J,
                    ["explosionX"] = (float)d.ExplosionTarget.I,
                    ["explosionDepth"] = (float)d.ExplosionTarget.J,
                    ["droppedOff"] = d.DroppedOffDynamite,
                    ["didExplosion"] = d.DidExplosion,
                    ["done"] = d.Done,
                    ["explosionTime"] = (float)d.ExplosionTime,
                    ["goalTime"] = (float)d.GoalTime
                });
            }

            return list;
        }

        internal static List<Dictionary<string, object>> BuildDiamondList(LevelData data)
        {
            var list = new List<Dictionary<string, object>>();
            if (data?.Diamonds == null)
            {
                return list;
            }

            for (var i = 0; i < data.Diamonds.Count; i++)
            {
                var d = data.Diamonds[i];
                if (d == null)
                {
                    continue;
                }

                if (!d.PickedUp && IsFogged(data.Ground, d.Position))
                {
                    continue;
                }

                list.Add(new Dictionary<string, object>
                {
                    ["id"] = i,
                    ["x"] = (float)d.Position.I,
                    ["depth"] = (float)d.Position.J,
                    ["pickedUp"] = d.PickedUp
                });
            }

            return list;
        }

        internal static List<Dictionary<string, object>> BuildArtifactList(LevelData data)
        {
            var list = new List<Dictionary<string, object>>();
            if (data?.Artifacts == null)
            {
                return list;
            }

            for (var i = 0; i < data.Artifacts.Count; i++)
            {
                var a = data.Artifacts[i];
                if (a == null)
                {
                    continue;
                }

                if (!a.PickedUp && IsFogged(data.Ground, a.Position))
                {
                    continue;
                }

                list.Add(new Dictionary<string, object>
                {
                    ["id"] = i,
                    ["name"] = a.Name,
                    ["x"] = (float)a.Position.I,
                    ["depth"] = (float)a.Position.J,
                    ["pickedUp"] = a.PickedUp
                });
            }

            return list;
        }
    }
}
