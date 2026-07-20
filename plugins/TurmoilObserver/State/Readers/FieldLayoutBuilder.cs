using System.Collections.Generic;
using System.Linq;
using Turmoil;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Player-visible OilField topology (no full-map spoilers).
    /// Coords: x = I horizontal, depth = J downward.
    /// </summary>
    internal static class FieldLayoutBuilder
    {
        internal static Dictionary<string, object> Build(Level level)
        {
            var field = new Dictionary<string, object>();
            var data = level.Data;
            if (data == null)
            {
                return field;
            }

            field["coords"] = "x=I horizontal, depth=J downward";
            // CurrentGroundHeight grows downward over time = max legal pipe/mole/scanner depth.
            // diggableDepth is the clear name; groundHeight kept for compatibility.
            var diggableDepth = (float)data.CurrentGroundHeight;
            field["diggableDepth"] = diggableDepth;
            field["groundHeight"] = diggableDepth;

            var companies = new List<Dictionary<string, object>>();
            if (data.Companies != null)
            {
                for (var i = 0; i < data.Companies.Count; i++)
                {
                    var c = data.Companies[i];
                    if (c == null)
                    {
                        continue;
                    }

                    companies.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)c.Position,
                        ["oilPrice"] = (float)c.OilPrice,
                        ["petrolPrice"] = (float)c.PetrolPrice,
                        ["product"] = c.CurrentProduct.ToString(),
                        ["dealTaken"] = c.DealTaken,
                        ["wagonsOperating"] = level.WagonsOperating(c)
                    });
                }
            }

            field["companies"] = companies;

            var rigs = new List<Dictionary<string, object>>();
            if (data.Rigs != null)
            {
                for (var i = 0; i < data.Rigs.Count; i++)
                {
                    var r = data.Rigs[i];
                    if (r == null)
                    {
                        continue;
                    }

                    var overflowTimer = (float)r.OverflowTimer;
                    var hasDrill = r.Elbow != null && r.Elbow.HasDrill;
                    var entry = new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)r.Position,
                        ["elbowIndex"] = r.ElbowIndex,
                        ["hasDrill"] = hasDrill,
                        ["canUpgradeDrill"] = level.RigDrillUpgradeAvailable(r),
                        ["oil"] = (float)(Fix64)r.Supply.Oil,
                        ["gas"] = (float)(Fix64)r.Supply.Gas,
                        ["water"] = (float)(Fix64)r.Supply.Water,
                        ["oilFill"] = (float)r.OilFillFactor,
                        ["oilCapacity"] = (float)level.Config.RigOilCapacity,
                        ["overflowTimer"] = overflowTimer,
                        ["nearSpill"] = overflowTimer > 0f
                    };
                    rigs.Add(entry);
                }
            }

            field["rigs"] = rigs;

            var elbows = new List<Dictionary<string, object>>();
            var hitWellIndexes = new HashSet<int>();
            var hitContactsByWell = new Dictionary<int, List<Dictionary<string, object>>>();
            if (data.Elbows != null)
            {
                for (var i = 0; i < data.Elbows.Count; i++)
                {
                    var e = data.Elbows[i];
                    if (e == null)
                    {
                        continue;
                    }

                    var wellIndex = ReflectionUtil.GetPrivatePropertyOrFieldInt(e, "WellIndex");
                    if (wellIndex >= 0)
                    {
                        hitWellIndexes.Add(wellIndex);
                    }
                    else if (e.Well != null && data.Wells != null)
                    {
                        wellIndex = data.Wells.IndexOf(e.Well);
                        if (wellIndex >= 0)
                        {
                            hitWellIndexes.Add(wellIndex);
                        }
                    }

                    var pos = e.Position;
                    // hitOil/hitGas/hitWater = current remaining supply at this contact (not historical).
                    var hitOil = e.Well != null && e.Well.Supply.Oil > Fix64.Zero;
                    var hitGas = e.Well != null && e.Well.Supply.Gas > Fix64.Zero;
                    var hitWater = e.Well != null && e.Well.Supply.Water > Fix64.Zero;
                    var connectedWell = wellIndex >= 0 || e.Well != null;
                    elbows.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)pos.I,
                        ["depth"] = (float)pos.J,
                        ["done"] = e.Done,
                        ["closed"] = e.Closed,
                        ["destroyed"] = e.Destroyed,
                        ["hasDrill"] = e.HasDrill,
                        ["speedTier"] = e.SpeedTier,
                        ["wellIndex"] = wellIndex,
                        ["connectedWell"] = connectedWell,
                        ["hitOil"] = hitOil,
                        ["hitGas"] = hitGas,
                        ["hitWater"] = hitWater,
                        ["oil"] = e.Done ? (float)(Fix64)e.Supply.Oil : 0f,
                        ["connectedPipes"] = e.ConnectedPipes != null ? e.ConnectedPipes.Count : 0,
                        ["onLava"] = e.OnLava,
                        ["heat"] = (float)e.Heat
                    });

                    if (wellIndex >= 0)
                    {
                        if (!hitContactsByWell.TryGetValue(wellIndex, out var contacts))
                        {
                            contacts = new List<Dictionary<string, object>>();
                            hitContactsByWell[wellIndex] = contacts;
                        }

                        contacts.Add(new Dictionary<string, object>
                        {
                            ["elbow"] = i,
                            ["x"] = (float)pos.I,
                            ["depth"] = (float)pos.J,
                            ["done"] = e.Done,
                            // Historical: this elbow is attached to the well disk.
                            ["connectedWell"] = true,
                            // Current remaining oil at the reservoir (false when depleted).
                            ["hitOil"] = hitOil,
                            ["hitGas"] = hitGas,
                            ["hitWater"] = hitWater
                        });
                    }
                }
            }

            field["elbows"] = elbows;

            var pipes = new List<Dictionary<string, object>>();
            if (data.Pipes != null)
            {
                for (var i = 0; i < data.Pipes.Count; i++)
                {
                    var p = data.Pipes[i];
                    if (p == null)
                    {
                        continue;
                    }

                    var start = p.StartElbow != null ? p.StartElbow.Position : default(GamePosition);
                    var end = p.EndElbow != null ? p.EndElbow.Position : default(GamePosition);
                    var drill = p.DrillPosition;
                    pipes.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["startElbow"] = p.StartElbowIndex,
                        ["endElbow"] = p.EndElbowIndex,
                        ["start"] = new Dictionary<string, object>
                        {
                            ["x"] = (float)start.I,
                            ["depth"] = (float)start.J
                        },
                        ["end"] = new Dictionary<string, object>
                        {
                            ["x"] = (float)end.I,
                            ["depth"] = (float)end.J
                        },
                        ["drillTip"] = new Dictionary<string, object>
                        {
                            ["x"] = (float)drill.I,
                            ["depth"] = (float)drill.J
                        },
                        ["done"] = p.Done,
                        ["destroyed"] = p.Destroyed,
                        ["tier"] = p.Tier,
                        ["maxTier"] = level.PipeIsMaxTier(p),
                        ["length"] = (float)p.Length,
                        ["upgrading"] = p.Upgrading,
                        ["upgradeProgress"] = (float)p.UpgradeProgress,
                        ["upgradePrice"] = p.Done && !p.Destroyed && !level.PipeIsMaxTier(p)
                            ? (float)level.PipeUpgradePrice(p)
                            : -1f,
                        ["canUpgrade"] = p.Done && !p.Destroyed && !p.Upgrading && level.CanAffordPipeUpgrade(p),
                        ["progressStart"] = (float)p.ProgressStart,
                        ["progressEnd"] = (float)p.ProgressEnd,
                        ["flowOil"] = (float)(Fix64)p.Flow.Oil,
                        ["flowGas"] = (float)(Fix64)p.Flow.Gas,
                        ["flowWater"] = (float)(Fix64)p.Flow.Water
                    });
                }
            }

            field["pipes"] = pipes;

            // wellsHit: contact-only unless center fog is clear (anti-spoiler).
            var wellsHit = new List<Dictionary<string, object>>();
            if (data.Wells != null)
            {
                foreach (var wi in hitWellIndexes.OrderBy(x => x))
                {
                    if (wi < 0 || wi >= data.Wells.Count)
                    {
                        continue;
                    }

                    var w = data.Wells[wi];
                    if (w == null)
                    {
                        continue;
                    }

                    var centerClearHit = FieldIntel.IsWellCenterFogClear(data.Ground, w);
                    var fogPartialHit = FieldIntel.IsWellFogClear(data.Ground, w) && !centerClearHit;
                    Dictionary<string, object> hitEntry;
                    if (centerClearHit)
                    {
                        hitEntry = FieldIntel.BuildWellSupplyEntry(wi, w, includeSupply: true);
                    }
                    else
                    {
                        hitContactsByWell.TryGetValue(wi, out var contacts);
                        hitEntry = FieldIntel.BuildDrillHitHintEntry(wi, contacts);
                        FieldIntel.AttachVisibleCells(hitEntry, data.Ground, w);
                    }

                    FieldIntel.AttachWellLifecycle(
                        hitEntry,
                        w,
                        hit: true,
                        centerClear: centerClearHit,
                        fogPartial: fogPartialHit,
                        dowserDone: false);
                    wellsHit.Add(hitEntry);
                }
            }

            field["wellsHit"] = wellsHit;
            field["wellsHitCount"] = wellsHit.Count;

            // Dowser hints only after Done (human only sees the stop surface X then).
            var dowserHintByWell = new Dictionary<int, (float hintX, int dowserId)>();
            if (data.Dowsers != null)
            {
                for (var di = 0; di < data.Dowsers.Count; di++)
                {
                    var d = data.Dowsers[di];
                    if (d == null || !d.Done)
                    {
                        continue;
                    }

                    var tw = ReflectionUtil.GetPrivatePropertyOrFieldInt(d, "TargetWellIndex");
                    if (tw < 0)
                    {
                        continue;
                    }

                    // Surface X where the dowser stopped (noisy vs true well center).
                    dowserHintByWell[tw] = ((float)d.Position, di);
                }
            }

            var fogClearWellIndexes = new HashSet<int>();
            var wellsVisible = new List<Dictionary<string, object>>();
            var wellsKnown = new List<Dictionary<string, object>>();
            if (data.Wells != null)
            {
                for (var wi = 0; wi < data.Wells.Count; wi++)
                {
                    var w = data.Wells[wi];
                    if (w == null)
                    {
                        continue;
                    }

                    var fogPartial = FieldIntel.IsWellFogClear(data.Ground, w);
                    var centerClear = FieldIntel.IsWellCenterFogClear(data.Ground, w);
                    var terrainOil = !centerClear && FieldIntel.IsWellTerrainOilVisible(data.Ground, w);
                    var fogCornerClear = !centerClear && FieldIntel.CountClearedCorners(data.Ground, w) > 0;
                    if (fogPartial)
                    {
                        fogClearWellIndexes.Add(wi);
                    }

                    var hit = hitWellIndexes.Contains(wi);
                    var dowserDone = dowserHintByWell.ContainsKey(wi);
                    if (!hit && !fogPartial && !dowserDone)
                    {
                        continue;
                    }

                    var sources = new List<string>();
                    if (hit)
                    {
                        sources.Add("hit");
                    }

                    if (centerClear)
                    {
                        sources.Add("fogClear");
                    }
                    else if (fogCornerClear)
                    {
                        sources.Add("fogPartial");
                    }

                    if (terrainOil)
                    {
                        sources.Add("terrainReveal");
                    }

                    if (dowserDone)
                    {
                        sources.Add("dowserTarget");
                    }

                    Dictionary<string, object> entry;
                    if (centerClear)
                    {
                        // Precise only when well CENTER fog is cleared.
                        entry = FieldIntel.BuildWellSupplyEntry(wi, w, includeSupply: true);
                    }
                    else if (hit)
                    {
                        hitContactsByWell.TryGetValue(wi, out var contacts);
                        entry = FieldIntel.BuildDrillHitHintEntry(wi, contacts);
                        if (fogPartial)
                        {
                            entry["clearedCorners"] = FieldIntel.CollectClearedCorners(data.Ground, w);
                        }

                        FieldIntel.AttachVisibleCells(entry, data.Ground, w);
                    }
                    else if (fogPartial)
                    {
                        var clearedCorners = FieldIntel.CollectClearedCorners(data.Ground, w);
                        if (terrainOil && clearedCorners.Count == 0)
                        {
                            // Mole/scanner dig visibility: no FogAt corners, only thickness panels.
                            entry = FieldIntel.BuildTerrainPartialHintEntry(wi, null);
                            FieldIntel.AttachVisibleCells(entry, data.Ground, w);
                        }
                        else
                        {
                            entry = FieldIntel.BuildFogPartialHintEntry(wi, clearedCorners);
                            FieldIntel.AttachVisibleCells(entry, data.Ground, w);
                            if (terrainOil)
                            {
                                // Mixed fog + terrain contact — keep fogPartial probe, note terrain.
                                entry["terrainReveal"] = true;
                            }
                        }
                    }
                    else
                    {
                        var hint = dowserHintByWell[wi];
                        entry = FieldIntel.BuildDowserHintEntry(wi, hint.hintX, hint.dowserId);
                    }

                    entry["sources"] = sources;
                    entry["fogClear"] = centerClear;
                    entry["fogPartial"] = fogPartial && !centerClear;
                    entry["terrainReveal"] = terrainOil;
                    entry["dowserTarget"] = dowserDone;
                    FieldIntel.AttachWellLifecycle(
                        entry,
                        w,
                        hit: hit,
                        centerClear: centerClear,
                        fogPartial: fogPartial && !centerClear,
                        dowserDone: dowserDone);
                    wellsKnown.Add(entry);

                    if (centerClear)
                    {
                        var visible = new Dictionary<string, object>
                        {
                            ["id"] = wi,
                            ["precise"] = true,
                            ["x"] = (float)w.Position.I,
                            ["depth"] = (float)w.Position.J,
                            ["radius"] = (float)w.Radius,
                            ["oil"] = (float)(Fix64)w.Supply.Oil,
                            ["gas"] = (float)(Fix64)w.Supply.Gas,
                            ["water"] = (float)(Fix64)w.Supply.Water,
                            ["hit"] = hit,
                            ["hasOil"] = FieldIntel.WellHasOilSupply(w),
                            ["depleted"] = !FieldIntel.WellHasOilSupply(w)
                        };
                        FieldIntel.AttachWellLifecycle(
                            visible,
                            w,
                            hit: hit,
                            centerClear: true,
                            fogPartial: false,
                            dowserDone: dowserDone);
                        wellsVisible.Add(visible);
                    }
                }
            }

            field["wellsVisible"] = wellsVisible;
            field["wellsVisibleCount"] = wellsVisible.Count;
            field["wellsKnown"] = wellsKnown;
            field["wellsKnownCount"] = wellsKnown.Count;

            var silos = new List<Dictionary<string, object>>();
            if (data.Silos != null)
            {
                for (var i = 0; i < data.Silos.Count; i++)
                {
                    var s = data.Silos[i];
                    if (s == null)
                    {
                        continue;
                    }

                    silos.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)s.Position,
                        ["tier"] = s.Tier,
                        ["merged"] = s.Merged,
                        ["converted"] = s.Converted,
                        ["oil"] = (float)(Fix64)s.Supply.Oil,
                        ["gas"] = (float)(Fix64)s.Supply.Gas,
                        ["water"] = (float)(Fix64)s.Supply.Water,
                        ["petrol"] = (float)(Fix64)s.Supply.Petrol,
                        ["oilStorage"] = (float)s.OilStorage,
                        ["fill"] = (float)s.OilFillFraction
                    });
                }
            }

            field["silos"] = silos;

            var superSilos = new List<Dictionary<string, object>>();
            if (data.SuperSilos != null)
            {
                for (var i = 0; i < data.SuperSilos.Count; i++)
                {
                    var s = data.SuperSilos[i];
                    if (s == null)
                    {
                        continue;
                    }

                    superSilos.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)s.Position,
                        ["oil"] = (float)(Fix64)s.Supply.Oil,
                        ["gas"] = (float)(Fix64)s.Supply.Gas,
                        ["water"] = (float)(Fix64)s.Supply.Water,
                        ["petrol"] = (float)(Fix64)s.Supply.Petrol
                    });
                }
            }

            field["superSilos"] = superSilos;

            var wagons = new List<Dictionary<string, object>>();
            if (data.Wagons != null)
            {
                for (var i = 0; i < data.Wagons.Count; i++)
                {
                    var w = data.Wagons[i];
                    if (w == null)
                    {
                        continue;
                    }

                    var entry = new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)w.Position,
                        ["speed"] = (float)w.Speed,
                        ["operation"] = w.Operation.ToString(),
                        ["atGoal"] = w.AtGoal,
                        ["wharfing"] = w.Wharfing,
                        ["oil"] = (float)(Fix64)w.Supply.Oil,
                        ["gas"] = (float)(Fix64)w.Supply.Gas,
                        ["water"] = (float)(Fix64)w.Supply.Water,
                        ["petrol"] = (float)(Fix64)w.Supply.Petrol,
                        ["shouldTargetOil"] = w.ShouldTargetOil,
                        ["shouldTargetPetrol"] = w.ShouldTargetPetrol,
                        ["targetSilo"] = ReflectionUtil.GetPrivatePropertyOrFieldInt(w, "TargetSiloIndex"),
                        ["targetSuperSilo"] = ReflectionUtil.GetPrivatePropertyOrFieldInt(w, "TargetSuperSiloIndex"),
                        ["targetRig"] = ReflectionUtil.GetPrivatePropertyOrFieldInt(w, "TargetRigIndex"),
                        ["targetCompany"] = ReflectionUtil.GetPrivatePropertyOrFieldInt(w, "TargetCompanyIndex"),
                        ["targetRefinery"] = ReflectionUtil.GetPrivatePropertyOrFieldInt(w, "TargetRefineryIndex")
                    };
                    wagons.Add(entry);
                }
            }

            field["wagons"] = wagons;
            field["wagonTier"] = data.WagonTier;

            var dowsers = new List<Dictionary<string, object>>();
            if (data.Dowsers != null)
            {
                for (var i = 0; i < data.Dowsers.Count; i++)
                {
                    var d = data.Dowsers[i];
                    if (d == null)
                    {
                        continue;
                    }

                    var targetWell = -1;
                    // Only expose target well id after Done (avoids pre-search spoiler linkage).
                    if (d.Done && d.TargetWell != null && data.Wells != null)
                    {
                        targetWell = data.Wells.IndexOf(d.TargetWell);
                    }

                    dowsers.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)d.Position,
                        ["done"] = d.Done,
                        ["timer"] = (float)d.CurrentTimer,
                        ["targetX"] = (float)d.Target,
                        ["finalTarget"] = d.FinalTarget,
                        ["hintX"] = d.Done ? (float)d.Position : (float)d.Target,
                        ["targetWell"] = targetWell,
                        ["waypoints"] = d.NumWaypoints
                    });
                }
            }

            field["dowsers"] = dowsers;

            var moles = new List<Dictionary<string, object>>();
            var moleIntel = FieldIntel.BuildMoleIntel(data);
            if (data.Moles != null)
            {
                for (var i = 0; i < data.Moles.Count; i++)
                {
                    var m = data.Moles[i];
                    if (m == null)
                    {
                        continue;
                    }

                    var goalKind = FieldIntel.InferMoleGoalKind(m, data);
                    var moleEntry = new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)m.Position.I,
                        ["depth"] = (float)m.Position.J,
                        ["goals"] = m.Goals,
                        ["goalTime"] = (float)m.GoalTime,
                        ["done"] = m.Done,
                        ["goalKind"] = goalKind
                    };

                    // Anti-spoiler: do not publish exact goal when it is a resource well center.
                    if (goalKind == "wander" || goalKind == "done" || goalKind == "unknown")
                    {
                        moleEntry["goalX"] = (float)m.Goal.I;
                        moleEntry["goalDepth"] = (float)m.Goal.J;
                    }
                    else
                    {
                        moleEntry["goalHidden"] = true;
                    }

                    moles.Add(moleEntry);
                }
            }

            field["moles"] = moles;
            field["moleIntel"] = moleIntel;
            field["obstacles"] = FieldIntel.BuildObstacles(level, moleIntel);
            field["fogCleared"] = FieldIntel.BuildFogCleared(data.Ground);
            field["terrain"] = TerrainPanelBuilder.Build(level);
            field["pipeCorridors"] = FieldIntel.BuildPipeCorridors(data);
            field["pipeEstimates"] = FieldIntel.BuildPipeEstimates(level, wellsKnown);
            field["dynamite"] = FieldIntel.BuildDynamiteList(data);
            field["diamonds"] = FieldIntel.BuildDiamondList(data);
            field["artifacts"] = FieldIntel.BuildArtifactList(data);

            var scanners = new List<Dictionary<string, object>>();
            if (data.Scanners != null)
            {
                for (var i = 0; i < data.Scanners.Count; i++)
                {
                    var sc = data.Scanners[i];
                    if (sc == null)
                    {
                        continue;
                    }

                    scanners.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)sc.Position.I,
                        ["depth"] = (float)sc.Position.J,
                        ["radius"] = (float)sc.Radius,
                        ["age"] = sc.Age,
                        ["nextUncoverTime"] = (float)sc.NextUncoverTime
                    });
                }
            }

            field["scanners"] = scanners;

            if (data.ScannerGhost != null)
            {
                var g = data.ScannerGhost;
                field["scannerGhost"] = new Dictionary<string, object>
                {
                    ["x"] = (float)g.Position.I,
                    ["depth"] = (float)g.Position.J,
                    ["stillTime"] = (float)g.StillTime,
                    ["radius"] = (float)g.Radius,
                    ["price"] = (float)(Fix64)g.Price,
                    ["inBounds"] = g.InBounds
                };
            }

            var refineries = new List<Dictionary<string, object>>();
            if (data.Refineries != null)
            {
                for (var i = 0; i < data.Refineries.Count; i++)
                {
                    var rf = data.Refineries[i];
                    if (rf == null)
                    {
                        continue;
                    }

                    refineries.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["x"] = (float)rf.Position,
                        ["oil"] = (float)(Fix64)rf.OilSupply,
                        ["petrol"] = (float)(Fix64)rf.PetrolSupply,
                        ["water"] = (float)(Fix64)rf.WaterSupply,
                        ["producingPetrol"] = rf.IsProducingPetrol,
                        ["burningOil"] = rf.IsBurningOil,
                        ["overheating"] = rf.IsOverheating,
                        ["leaking"] = rf.IsLeaking
                    });
                }
            }

            field["refineries"] = refineries;

            field["counts"] = new Dictionary<string, object>
            {
                ["rigs"] = rigs.Count,
                ["elbows"] = elbows.Count,
                ["pipes"] = pipes.Count,
                ["wellsHit"] = wellsHit.Count,
                ["wellsVisible"] = wellsVisible.Count,
                ["wellsKnown"] = wellsKnown.Count,
                ["silos"] = silos.Count,
                ["superSilos"] = superSilos.Count,
                ["wagons"] = wagons.Count,
                ["dowsers"] = dowsers.Count,
                ["moles"] = moles.Count,
                ["scanners"] = scanners.Count,
                ["refineries"] = refineries.Count,
                ["companies"] = companies.Count,
                ["dynamite"] = ((List<Dictionary<string, object>>)field["dynamite"]).Count,
                ["diamonds"] = ((List<Dictionary<string, object>>)field["diamonds"]).Count,
                ["artifacts"] = ((List<Dictionary<string, object>>)field["artifacts"]).Count
            };

            return field;
        }
    }
}
