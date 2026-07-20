using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Newtonsoft.Json.Linq;
using VibeGamer.Turmoil.Observer.Action;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Projects a full GameState into compact HTTP responses (optional detail views).
    /// </summary>
    public static class CompactProjector
    {
        public static HashSet<string> ParseViews(string query)
        {
            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(query))
            {
                return set;
            }

            // query like "?views=field,wells" or "views=full"
            var q = query.TrimStart('?');
            foreach (var part in q.Split('&'))
            {
                var kv = part.Split(new[] { '=' }, 2);
                if (kv.Length != 2)
                {
                    continue;
                }

                if (!string.Equals(Uri.UnescapeDataString(kv[0]), "views", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var raw = Uri.UnescapeDataString(kv[1] ?? "");
                foreach (var v in raw.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    set.Add(v.Trim().ToLowerInvariant());
                }
            }

            return set;
        }

        /// <summary>
        /// Returns either the full state object or a compact dictionary suitable for JSON.
        /// </summary>
        public static object Project(GameState full, HashSet<string> views)
        {
            if (full == null)
            {
                return GameState.CreateEmpty();
            }

            if (views != null && views.Contains("full"))
            {
                // Full snapshot historically omitted pending/planQueue (compact-only fields).
                // Attach them so agents diagnosing waits can see the queue.
                var fullField = GetDict(full.values, "field");
                var jo = JObject.FromObject(full);
                jo["pending"] = JToken.FromObject(BuildPending(fullField));
                jo["planQueue"] = JToken.FromObject(PlanScheduler.Instance.SnapshotForState());
                jo["planQueueCount"] = PlanScheduler.Instance.QueuedCount;
                jo["terminal"] = IsTerminal(full);
                return jo;
            }

            var wantHud = Has(views, "hud");
            var wantField = Has(views, "field");
            var wantWells = Has(views, "wells");
            var wantPipes = Has(views, "pipes");
            var wantWagons = Has(views, "wagons");
            var wantTerrain = Has(views, "terrain");
            // Compact always includes actions + pending (agent decision essentials).
            var wantExcerpt = Has(views, "excerpt") || IsTerminal(full);

            var terminal = IsTerminal(full);
            var values = full.values ?? new Dictionary<string, object>();
            var field = GetDict(values, "field");

            var compactValues = new Dictionary<string, object>();
            CopyIfPresent(values, compactValues, "money");
            CopyIfPresent(values, compactValues, "day");
            CopyIfPresent(values, compactValues, "totalDays");
            CopyIfPresent(values, compactValues, "wagonCount");
            CopyIfPresent(values, compactValues, "ownedRigs");
            CopyIfPresent(values, compactValues, "oilStored");
            CopyIfPresent(values, compactValues, "seed");
            CopyIfPresent(values, compactValues, "profit");
            CopyIfPresent(values, compactValues, "debt");
            CopyIfPresent(values, compactValues, "oilPrice0");
            CopyIfPresent(values, compactValues, "depthReached");
            // Always expose pause/timeScale for agent time-control awareness.
            CopyIfPresent(values, compactValues, "control");
            // Loan intel for cash decisions without requiring views=hud.
            CopyIfPresent(values, compactValues, "loan");

            if (field != null)
            {
                var compactField = new Dictionary<string, object>();
                if (field.TryGetValue("counts", out var counts))
                {
                    compactField["counts"] = counts;
                }

                if (field.TryGetValue("companies", out var companiesObj))
                {
                    compactField["companies"] = SummarizeCompanies(companiesObj);
                }

                compactField["wellsKnown"] = SummarizeWellsKnown(field);
                compactField["wellsKnownCount"] = field.TryGetValue("wellsKnownCount", out var wkc) ? wkc : 0;
                // Always expose diggable depth ceiling (grows with time). Not surface elevation.
                CopyIfPresent(field, compactField, "diggableDepth");
                CopyIfPresent(field, compactField, "groundHeight");
                // Always expose pipe fog corridors (bounded) — pipe-as-probe without full fog dump.
                if (field.TryGetValue("pipeCorridors", out var corridors) && corridors != null)
                {
                    compactField["pipeCorridors"] = corridors;
                }

                // Bounded legal pipe candidates (precise + visible partial contacts).
                if (field.TryGetValue("pipeEstimates", out var pipeEstimates) && pipeEstimates != null)
                {
                    compactField["pipeEstimates"] = pipeEstimates;
                }

                if (wantField)
                {
                    // Topology without fog cell dump.
                    CopyIfPresent(field, compactField, "coords");
                    CopyIfPresent(field, compactField, "diggableDepth");
                    CopyIfPresent(field, compactField, "groundHeight");
                    CopyIfPresent(field, compactField, "rigs");
                    CopyIfPresent(field, compactField, "elbows");
                    CopyIfPresent(field, compactField, "pipes");
                    CopyIfPresent(field, compactField, "silos");
                    CopyIfPresent(field, compactField, "superSilos");
                    CopyIfPresent(field, compactField, "dowsers");
                    CopyIfPresent(field, compactField, "moles");
                    CopyIfPresent(field, compactField, "scanners");
                    CopyIfPresent(field, compactField, "refineries");
                    if (field.TryGetValue("companies", out var fullCompanies))
                    {
                        compactField["companies"] = fullCompanies;
                    }
                }

                if (wantWells)
                {
                    CopyIfPresent(field, compactField, "wellsKnown");
                    CopyIfPresent(field, compactField, "wellsHit");
                    CopyIfPresent(field, compactField, "wellsVisible");
                    CopyIfPresent(field, compactField, "moleIntel");
                    CopyIfPresent(field, compactField, "obstacles");
                }

                if (wantPipes)
                {
                    CopyIfPresent(field, compactField, "pipes");
                    CopyIfPresent(field, compactField, "pipeEstimates");
                    CopyIfPresent(field, compactField, "elbows");
                }

                if (wantWagons)
                {
                    CopyIfPresent(field, compactField, "wagons");
                    CopyIfPresent(field, compactField, "wagonTier");
                }

                if (wantTerrain)
                {
                    CopyIfPresent(field, compactField, "terrain");
                }

                // Fact-only summary derived from already-projected visible fields (no fog spoilers).
                compactField["explorationSummary"] = BuildExplorationSummary(compactField, values);

                compactValues["field"] = compactField;
                compactValues["opsSignals"] = BuildOpsSignals(field, values);
            }

            if (wantHud)
            {
                CopyIfPresent(values, compactValues, "interaction");
                CopyIfPresent(values, compactValues, "prices");
                CopyIfPresent(values, compactValues, "control");
            }

            if (terminal || wantExcerpt)
            {
                var excerpt = new Dictionary<string, object>();
                CopyIfPresent(values, excerpt, "income");
                CopyIfPresent(values, excerpt, "expenses");
                CopyIfPresent(values, excerpt, "spendings");
                CopyIfPresent(values, excerpt, "profit");
                CopyIfPresent(values, excerpt, "bankDebt");
                CopyIfPresent(values, excerpt, "startingMoney");
                CopyIfPresent(values, excerpt, "interest");
                CopyIfPresent(values, excerpt, "earlyWithdrawalBonus");
                CopyIfPresent(values, excerpt, "landLeasePayback");
                CopyIfPresent(values, excerpt, "oilDepletedBonus");
                CopyIfPresent(values, excerpt, "gasDepletedBonus");
                CopyIfPresent(values, excerpt, "waterDepletedBonus");
                CopyIfPresent(values, excerpt, "allOilSoldBonus");
                CopyIfPresent(values, excerpt, "noSpillageBonus");
                CopyIfPresent(values, excerpt, "spillageFine");
                CopyIfPresent(values, excerpt, "incomeDetails");
                CopyIfPresent(values, excerpt, "expensesBreakdown");
                CopyIfPresent(values, excerpt, "graphs");
                CopyIfPresent(values, excerpt, "statsFinalized");
                if (excerpt.Count > 0)
                {
                    compactValues["excerpt"] = excerpt;
                }

                CopyIfPresent(values, compactValues, "reviewTerrain");
            }

            var result = new Dictionary<string, object>
            {
                ["schemaVersion"] = full.schemaVersion,
                ["capturedAt"] = full.capturedAt,
                ["unity"] = full.unity,
                ["screen"] = full.screen,
                ["values"] = compactValues,
                ["view"] = views == null || views.Count == 0 ? "compact" : string.Join(",", views.OrderBy(x => x)),
                ["terminal"] = terminal
            };

            result["actions"] = full.actions;
            result["pending"] = BuildPending(field);
            result["planQueue"] = PlanScheduler.Instance.SnapshotForState();
            result["planQueueCount"] = PlanScheduler.Instance.QueuedCount;

            return result;
        }

        public static bool IsTerminal(GameState state)
        {
            var id = state?.screen?.id;
            if (string.IsNullOrEmpty(id))
            {
                return false;
            }

            return string.Equals(id, "LevelExcerpt", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(id, "MainMenu", StringComparison.OrdinalIgnoreCase);
        }

        public static List<Dictionary<string, object>> BuildPending(Dictionary<string, object> field)
        {
            var pending = new List<Dictionary<string, object>>();
            if (field == null)
            {
                return pending;
            }

            if (field.TryGetValue("pipes", out var pipesObj) && pipesObj is IEnumerable pipesEnum)
            {
                foreach (var item in pipesEnum)
                {
                    if (!(item is Dictionary<string, object> p))
                    {
                        continue;
                    }

                    var id = GetInt(p, "id", -1);
                    var done = GetBool(p, "done");
                    var upgrading = GetBool(p, "upgrading");
                    var destroyed = GetBool(p, "destroyed");
                    if (destroyed)
                    {
                        continue;
                    }

                    if (!done)
                    {
                        var tip = p.TryGetValue("drillTip", out var tipObj) && tipObj is Dictionary<string, object> tipDict
                            ? tipDict
                            : null;
                        var row = new Dictionary<string, object>
                        {
                            ["kind"] = "pipe_drill",
                            ["id"] = id,
                            ["done"] = false,
                            ["progressStart"] = GetFloat(p, "progressStart"),
                            ["progressEnd"] = GetFloat(p, "progressEnd")
                        };
                        if (tip != null)
                        {
                            row["tipX"] = GetFloat(tip, "x");
                            row["tipDepth"] = GetFloat(tip, "depth");
                        }

                        if (p.TryGetValue("start", out var startObj) && startObj is Dictionary<string, object> startDict)
                        {
                            row["startX"] = GetFloat(startDict, "x");
                            row["startDepth"] = GetFloat(startDict, "depth");
                        }

                        pending.Add(row);
                    }

                    if (upgrading)
                    {
                        pending.Add(new Dictionary<string, object>
                        {
                            ["kind"] = "pipe_upgrade",
                            ["id"] = id,
                            ["done"] = false,
                            ["tier"] = GetInt(p, "tier", 0),
                            ["upgradeProgress"] = GetFloat(p, "upgradeProgress")
                        });
                    }
                }
            }

            if (field.TryGetValue("dowsers", out var dowsersObj) && dowsersObj is IEnumerable dowsersEnum)
            {
                foreach (var item in dowsersEnum)
                {
                    if (!(item is Dictionary<string, object> d))
                    {
                        continue;
                    }

                    if (GetBool(d, "done"))
                    {
                        continue;
                    }

                    pending.Add(new Dictionary<string, object>
                    {
                        ["kind"] = "dowser",
                        ["id"] = GetInt(d, "id", -1),
                        ["done"] = false,
                        ["x"] = GetFloat(d, "x"),
                        ["targetX"] = GetFloat(d, "targetX")
                    });
                }
            }

            if (field.TryGetValue("moles", out var molesObj) && molesObj is IEnumerable molesEnum)
            {
                foreach (var item in molesEnum)
                {
                    if (!(item is Dictionary<string, object> m))
                    {
                        continue;
                    }

                    if (GetBool(m, "done"))
                    {
                        continue;
                    }

                    pending.Add(new Dictionary<string, object>
                    {
                        ["kind"] = "mole",
                        ["id"] = GetInt(m, "id", -1),
                        ["done"] = false,
                        ["goals"] = GetInt(m, "goals", 0),
                        ["goalKind"] = m.TryGetValue("goalKind", out var gk) ? gk : null
                    });
                }
            }

            return pending;
        }

        private static bool Has(HashSet<string> views, string name)
        {
            return views != null && views.Contains(name);
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> parent, string key)
        {
            if (parent != null && parent.TryGetValue(key, out var v) && v is Dictionary<string, object> d)
            {
                return d;
            }

            return null;
        }

        private static void CopyIfPresent(Dictionary<string, object> src, Dictionary<string, object> dst, string key)
        {
            if (src != null && src.TryGetValue(key, out var v) && v != null)
            {
                dst[key] = v;
            }
        }

        private static List<Dictionary<string, object>> SummarizeCompanies(object companiesObj)
        {
            var list = new List<Dictionary<string, object>>();
            if (!(companiesObj is IEnumerable enumerable))
            {
                return list;
            }

            foreach (var item in enumerable)
            {
                if (!(item is Dictionary<string, object> c))
                {
                    continue;
                }

                var row = new Dictionary<string, object>
                {
                    ["id"] = GetInt(c, "id", -1),
                    ["oilPrice"] = GetFloat(c, "oilPrice"),
                    ["product"] = c.TryGetValue("product", out var p) ? p : null
                };
                if (c.ContainsKey("wagonsOperating"))
                {
                    row["wagonsOperating"] = c["wagonsOperating"];
                }

                list.Add(row);
            }

            return list;
        }

        private static Dictionary<string, object> BuildOpsSignals(
            Dictionary<string, object> field,
            Dictionary<string, object> values)
        {
            var anyNearSpill = false;
            var maxRigOilFill = 0f;
            var maxOverflowTimer = 0f;
            var producingRigCount = 0;
            if (field.TryGetValue("rigs", out var rigsObj) && rigsObj is IEnumerable rigs)
            {
                foreach (var item in rigs)
                {
                    if (!(item is Dictionary<string, object> rig))
                    {
                        continue;
                    }

                    var oilFill = GetFloat(rig, "oilFill");
                    var overflowTimer = GetFloat(rig, "overflowTimer");
                    maxRigOilFill = Math.Max(maxRigOilFill, oilFill);
                    maxOverflowTimer = Math.Max(maxOverflowTimer, overflowTimer);
                    anyNearSpill = anyNearSpill || GetBool(rig, "nearSpill") || overflowTimer > 0f;
                    if (GetFloat(rig, "oil") > 0f || oilFill > 0f)
                    {
                        producingRigCount++;
                    }
                }
            }

            var sumPipeFlowOil = 0f;
            var upgradingPipeCount = 0;
            if (field.TryGetValue("pipes", out var pipesObj) && pipesObj is IEnumerable pipes)
            {
                foreach (var item in pipes)
                {
                    if (!(item is Dictionary<string, object> pipe))
                    {
                        continue;
                    }

                    sumPipeFlowOil += Math.Abs(GetFloat(pipe, "flowOil"));
                    if (GetBool(pipe, "upgrading"))
                    {
                        upgradingPipeCount++;
                    }
                }
            }

            var wellsHitCount = 0;
            if (field.TryGetValue("wellsHitCount", out var wellsHitCountObj))
            {
                try
                {
                    wellsHitCount = Convert.ToInt32(wellsHitCountObj, CultureInfo.InvariantCulture);
                }
                catch
                {
                    wellsHitCount = 0;
                }
            }

            // Live producers: hit wells that still have remaining oil supply.
            var producingWellCount = 0;
            if (field.TryGetValue("wellsKnown", out var wellsKnownObj) && wellsKnownObj is IEnumerable wellsKnown)
            {
                foreach (var item in wellsKnown)
                {
                    if (!(item is Dictionary<string, object> w))
                    {
                        continue;
                    }

                    var lifecycle = w.TryGetValue("lifecycle", out var lifeObj) ? lifeObj as string : null;
                    if (lifecycle == "connected_live" ||
                        (GetBool(w, "hit") && GetBool(w, "hasOil")))
                    {
                        producingWellCount++;
                    }
                }
            }

            var wagonCount = 0;
            if (values != null && values.TryGetValue("wagonCount", out var wagons))
            {
                try
                {
                    wagonCount = Convert.ToInt32(wagons, CultureInfo.InvariantCulture);
                }
                catch
                {
                    wagonCount = 0;
                }
            }

            return new Dictionary<string, object>
            {
                ["anyNearSpill"] = anyNearSpill,
                ["maxRigOilFill"] = maxRigOilFill,
                ["maxOverflowTimer"] = maxOverflowTimer,
                ["sumPipeFlowOil"] = sumPipeFlowOil,
                ["wagonCount"] = wagonCount,
                ["producingRigCount"] = producingRigCount,
                ["producingWellCount"] = producingWellCount,
                ["wellsHitCount"] = wellsHitCount,
                ["upgradingPipeCount"] = upgradingPipeCount
            };
        }

        private const int MaxContactPointsCompact = 6;
        private const int MaxClearedCornersCompact = 4;

        private static List<Dictionary<string, object>> SummarizeWellsKnown(Dictionary<string, object> field)
        {
            var list = new List<Dictionary<string, object>>();
            if (!field.TryGetValue("wellsKnown", out var wk) || !(wk is IEnumerable enumerable))
            {
                return list;
            }

            foreach (var item in enumerable)
            {
                if (!(item is Dictionary<string, object> w))
                {
                    continue;
                }

                var precise = GetBool(w, "precise");
                var row = new Dictionary<string, object>
                {
                    ["id"] = GetInt(w, "id", -1),
                    ["precise"] = precise
                };
                if (w.TryGetValue("probe", out var probe))
                {
                    row["probe"] = probe;
                }

                if (w.TryGetValue("sources", out var sources))
                {
                    row["sources"] = sources;
                }

                CopyIfPresent(w, row, "hintX");
                CopyIfPresent(w, row, "suggestToX");
                CopyIfPresent(w, row, "readyToDrill");
                CopyIfPresent(w, row, "readyToExtend");
                CopyIfPresent(w, row, "hit");
                CopyIfPresent(w, row, "hasOil");
                CopyIfPresent(w, row, "depleted");
                CopyIfPresent(w, row, "lifecycle");
                CopyIfPresent(w, row, "fogClear");
                CopyIfPresent(w, row, "fogPartial");
                CopyIfPresent(w, row, "terrainReveal");
                CopyIfPresent(w, row, "dowserTarget");

                if (w.TryGetValue("contactPoints", out var cp) && cp is IEnumerable cpEnum)
                {
                    var allContacts = new List<Dictionary<string, object>>();
                    foreach (var cItem in cpEnum)
                    {
                        if (cItem is Dictionary<string, object> cd)
                        {
                            allContacts.Add(cd);
                        }
                    }

                    row["contactPointsCount"] = allContacts.Count;
                    row["contactPoints"] = SampleList(allContacts, MaxContactPointsCompact);
                }

                if (w.TryGetValue("clearedCorners", out var corners) && corners is IEnumerable cornerEnum)
                {
                    var allCorners = new List<Dictionary<string, object>>();
                    foreach (var cItem in cornerEnum)
                    {
                        if (cItem is Dictionary<string, object> cd)
                        {
                            allCorners.Add(cd);
                        }
                    }

                    row["clearedCorners"] = SampleList(allCorners, MaxClearedCornersCompact);
                }

                // Fair edge-span signal for imprecise wells (keep sparse coords in compact).
                if (w.TryGetValue("visibleCellsCount", out var vcc))
                {
                    row["visibleCellsCount"] = vcc;
                }

                if (w.TryGetValue("visibleCells", out var vc) && vc != null)
                {
                    row["visibleCells"] = vc;
                }

                if (precise)
                {
                    CopyIfPresent(w, row, "x");
                    CopyIfPresent(w, row, "depth");
                    CopyIfPresent(w, row, "radius");
                    CopyIfPresent(w, row, "oil");
                }

                list.Add(row);
            }

            return list;
        }

        /// <summary>
        /// Visible-fact exploration digest. Only reads already-projected compact fields —
        /// never LevelData.Wells, true centers, radii, reserves, or hidden map totals.
        /// Does not suggest best drill points or strategy.
        /// </summary>
        private static Dictionary<string, object> BuildExplorationSummary(
            Dictionary<string, object> compactField,
            Dictionary<string, object> values)
        {
            var liveKnown = new List<Dictionary<string, object>>();
            var depletedKnown = new List<Dictionary<string, object>>();
            var dowserHints = new List<Dictionary<string, object>>();
            var partialKnown = new List<Dictionary<string, object>>();

            if (compactField != null &&
                compactField.TryGetValue("wellsKnown", out var wk) &&
                wk is IEnumerable wells)
            {
                foreach (var item in wells)
                {
                    if (!(item is Dictionary<string, object> w))
                    {
                        continue;
                    }

                    var id = GetInt(w, "id", -1);
                    var lifecycle = w.TryGetValue("lifecycle", out var lifeObj)
                        ? (lifeObj as string ?? lifeObj?.ToString())
                        : null;
                    var evidence = new List<string>();
                    if (GetBool(w, "hit"))
                    {
                        evidence.Add("hit");
                    }

                    if (GetBool(w, "fogClear"))
                    {
                        evidence.Add("fogClear");
                    }
                    else if (GetBool(w, "fogPartial"))
                    {
                        evidence.Add("fogPartial");
                    }

                    if (GetBool(w, "terrainReveal"))
                    {
                        evidence.Add("terrainReveal");
                    }

                    if (GetBool(w, "dowserTarget") || w.ContainsKey("hintX"))
                    {
                        evidence.Add("dowser");
                    }

                    if (lifecycle == "connected_live" || (GetBool(w, "hit") && GetBool(w, "hasOil")))
                    {
                        liveKnown.Add(new Dictionary<string, object>
                        {
                            ["id"] = id,
                            ["lifecycle"] = lifecycle ?? "connected_live",
                            ["evidence"] = evidence
                        });
                    }
                    else if (lifecycle == "depleted" || GetBool(w, "depleted"))
                    {
                        depletedKnown.Add(new Dictionary<string, object>
                        {
                            ["id"] = id,
                            ["lifecycle"] = "depleted",
                            ["evidence"] = evidence
                        });
                    }
                    else if (lifecycle == "hinted" || (w.ContainsKey("hintX") && !GetBool(w, "hit")))
                    {
                        var hint = new Dictionary<string, object>
                        {
                            ["id"] = id,
                            ["lifecycle"] = "hinted",
                            ["evidence"] = evidence
                        };
                        CopyIfPresent(w, hint, "hintX");
                        dowserHints.Add(hint);
                    }
                    else if (lifecycle == "partial" || GetBool(w, "fogPartial") ||
                             (w.TryGetValue("probe", out var probe) &&
                              (Equals(probe, "fogPartial") ||
                               Equals(probe, "terrainPartial") ||
                               Equals(probe, "drillHit"))))
                    {
                        partialKnown.Add(new Dictionary<string, object>
                        {
                            ["id"] = id,
                            ["lifecycle"] = lifecycle ?? "partial",
                            ["evidence"] = evidence,
                            ["readyToExtend"] = GetBool(w, "readyToExtend")
                        });
                    }
                }
            }

            var recentEmptyDrills = new List<Dictionary<string, object>>();
            if (compactField != null &&
                compactField.TryGetValue("pipeCorridors", out var corridorsObj) &&
                corridorsObj is IEnumerable corridors)
            {
                foreach (var item in corridors)
                {
                    if (!(item is Dictionary<string, object> c))
                    {
                        continue;
                    }

                    // Empty drill: finished corridor whose tip elbow is not on a live oil well.
                    if (!GetBool(c, "done") || GetBool(c, "tipHasOil") || GetBool(c, "tipConnectedWell"))
                    {
                        continue;
                    }

                    var row = new Dictionary<string, object>
                    {
                        ["pipeId"] = GetInt(c, "pipeId", -1),
                        ["clearedCount"] = GetInt(c, "clearedCount", 0),
                        ["tipFogged"] = GetBool(c, "tipFogged"),
                        ["tipConnectedWell"] = false,
                        ["tipHasOil"] = false,
                        ["evidence"] = "pipeCorridor.tipHasOil=false"
                    };
                    if (c.TryGetValue("tip", out var tip) && tip is Dictionary<string, object> tipDict)
                    {
                        row["tipX"] = GetFloat(tipDict, "x");
                        row["tipDepth"] = GetFloat(tipDict, "depth");
                    }

                    recentEmptyDrills.Add(row);
                    if (recentEmptyDrills.Count >= 6)
                    {
                        break;
                    }
                }
            }

            var day = values != null ? GetInt(values, "day", 0) : 0;
            var totalDays = values != null ? GetInt(values, "totalDays", 0) : 0;
            var remainingDays = totalDays > 0 ? Math.Max(0, totalDays - day) : 0;
            var depthReached = values != null ? GetFloat(values, "depthReached") : 0f;
            var diggableDepth = 0f;
            if (compactField != null)
            {
                diggableDepth = GetFloat(compactField, "diggableDepth");
                if (diggableDepth <= 0f)
                {
                    diggableDepth = GetFloat(compactField, "groundHeight");
                }
            }

            var unexploredDepthBelow = Math.Max(0f, diggableDepth - depthReached);
            var depthFillRatio = diggableDepth > 0.01f
                ? Math.Min(1f, depthReached / diggableDepth)
                : 0f;

            return new Dictionary<string, object>
            {
                ["liveKnownWells"] = liveKnown,
                ["liveKnownWellCount"] = liveKnown.Count,
                ["depletedKnownWells"] = depletedKnown,
                ["depletedKnownWellCount"] = depletedKnown.Count,
                ["partialKnownWells"] = partialKnown,
                ["partialKnownWellCount"] = partialKnown.Count,
                ["dowserHints"] = dowserHints,
                ["dowserHintCount"] = dowserHints.Count,
                ["recentEmptyDrills"] = recentEmptyDrills,
                ["recentEmptyDrillCount"] = recentEmptyDrills.Count,
                ["remainingDays"] = remainingDays,
                ["day"] = day,
                ["totalDays"] = totalDays,
                ["depthReached"] = depthReached,
                ["diggableDepth"] = diggableDepth,
                ["unexploredDepthBelow"] = unexploredDepthBelow,
                ["depthFillRatio"] = depthFillRatio,
                ["note"] =
                    "Visible facts only. No best-drill targets. hit=historical connection; hasOil/lifecycle=current supply. " +
                    "diggableDepth=CurrentGroundHeight (grows downward over time; NOT surface elevation). " +
                    "depthReached=deepest pipe tip so far. Shallow empty drills do not prove deeper bands empty."
            };
        }

        private static List<Dictionary<string, object>> SampleList(
            List<Dictionary<string, object>> all,
            int max)
        {
            if (all == null || all.Count == 0)
            {
                return new List<Dictionary<string, object>>();
            }

            if (all.Count <= max)
            {
                return all;
            }

            var sampled = new List<Dictionary<string, object>>();
            for (var i = 0; i < max; i++)
            {
                var idx = (int)Math.Round(i * (all.Count - 1) / (double)(max - 1));
                sampled.Add(all[idx]);
            }

            return sampled;
        }

        private static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null || !d.TryGetValue(key, out var v) || v == null)
            {
                return fallback;
            }

            try
            {
                return Convert.ToInt32(v, CultureInfo.InvariantCulture);
            }
            catch
            {
                return fallback;
            }
        }

        private static float GetFloat(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.TryGetValue(key, out var v) || v == null)
            {
                return 0f;
            }

            try
            {
                return Convert.ToSingle(v, CultureInfo.InvariantCulture);
            }
            catch
            {
                return 0f;
            }
        }

        private static bool GetBool(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.TryGetValue(key, out var v) || v == null)
            {
                return false;
            }

            try
            {
                return Convert.ToBoolean(v, CultureInfo.InvariantCulture);
            }
            catch
            {
                return false;
            }
        }
    }
}
