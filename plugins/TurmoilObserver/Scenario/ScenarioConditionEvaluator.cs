using System;
using System.Collections.Generic;
using System.Globalization;
using Turmoil;
using UnityEngine;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Scenario
{
    /// <summary>
    /// Game-semantic wait conditions for scenario steps (mirrors PlanScheduler waits).
    /// </summary>
    public static class ScenarioConditionEvaluator
    {
        public static string NormalizeWhen(string when)
        {
            if (string.IsNullOrWhiteSpace(when))
            {
                return "immediate";
            }

            when = when.Trim();
            if (string.Equals(when, "immediate", StringComparison.OrdinalIgnoreCase))
            {
                return "immediate";
            }

            if (string.Equals(when, "dowser_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:dowser";
            }

            if (string.Equals(when, "pipe_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:pipe_drill";
            }

            if (string.Equals(when, "mole_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:mole";
            }

            return when;
        }

        public static bool IsKnownWhen(string when)
        {
            when = NormalizeWhen(when);
            if (string.Equals(when, "immediate", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(when, "pending_empty", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (when.StartsWith("pending_kind:", StringComparison.OrdinalIgnoreCase))
            {
                return when.Length > "pending_kind:".Length;
            }

            if (when.StartsWith("pipe_done:", StringComparison.OrdinalIgnoreCase) ||
                when.StartsWith("dowser_done:", StringComparison.OrdinalIgnoreCase) ||
                when.StartsWith("mole_done:", StringComparison.OrdinalIgnoreCase) ||
                when.StartsWith("day_at:", StringComparison.OrdinalIgnoreCase) ||
                when.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
            {
                return ParseTrailingInt(when) >= 0;
            }

            return false;
        }

        public static bool TryParseDayPlus(string when, out int n)
        {
            n = -1;
            when = NormalizeWhen(when);
            if (!when.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            n = ParseTrailingInt(when);
            return n >= 0;
        }

        public static bool IsSatisfied(string when, int dayPlusTarget)
        {
            when = NormalizeWhen(when);
            if (string.Equals(when, "immediate", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (string.Equals(when, "pending_empty", StringComparison.OrdinalIgnoreCase))
            {
                return PendingCount() == 0;
            }

            if (when.StartsWith("pending_kind:", StringComparison.OrdinalIgnoreCase))
            {
                var kind = when.Substring("pending_kind:".Length);
                return !PendingHasKind(kind);
            }

            if (when.StartsWith("pipe_done:", StringComparison.OrdinalIgnoreCase))
            {
                return PipeDone(ParseTrailingInt(when));
            }

            if (when.StartsWith("dowser_done:", StringComparison.OrdinalIgnoreCase))
            {
                return DowserDone(ParseTrailingInt(when));
            }

            if (when.StartsWith("mole_done:", StringComparison.OrdinalIgnoreCase))
            {
                return MoleDone(ParseTrailingInt(when));
            }

            if (when.StartsWith("day_at:", StringComparison.OrdinalIgnoreCase))
            {
                var n = ParseTrailingInt(when);
                return n >= 0 && CurrentDayOrZero() >= n;
            }

            if (when.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
            {
                return dayPlusTarget >= 0 && CurrentDayOrZero() >= dayPlusTarget;
            }

            return false;
        }

        public static int CurrentDayOrZero()
        {
            try
            {
                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                if (levelScript?.level != null)
                {
                    return levelScript.level.CurrentDay;
                }
            }
            catch
            {
                // ignore
            }

            return 0;
        }

        private static int ParseTrailingInt(string when)
        {
            var colon = when.IndexOf(':');
            if (colon < 0 || colon + 1 >= when.Length)
            {
                return -1;
            }

            var text = when.Substring(colon + 1);
            if (int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n))
            {
                return n;
            }

            return -1;
        }

        private static LevelData TryData()
        {
            try
            {
                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                return levelScript?.level?.Data;
            }
            catch
            {
                return null;
            }
        }

        private static int PendingCount()
        {
            return CompactProjector.BuildPending(BuildFieldProxy()).Count;
        }

        private static bool PendingHasKind(string kind)
        {
            foreach (var p in CompactProjector.BuildPending(BuildFieldProxy()))
            {
                if (p.TryGetValue("kind", out var k) &&
                    string.Equals(Convert.ToString(k), kind, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }

            return false;
        }

        private static bool PipeDone(int id)
        {
            if (id < 0)
            {
                return false;
            }

            var data = TryData();
            if (data?.Pipes == null || id >= data.Pipes.Count || data.Pipes[id] == null)
            {
                return false;
            }

            return data.Pipes[id].Done;
        }

        private static bool DowserDone(int id)
        {
            if (id < 0)
            {
                return false;
            }

            var data = TryData();
            if (data?.Dowsers == null || id >= data.Dowsers.Count || data.Dowsers[id] == null)
            {
                return false;
            }

            return data.Dowsers[id].Done;
        }

        private static bool MoleDone(int id)
        {
            if (id < 0)
            {
                return false;
            }

            var data = TryData();
            if (data?.Moles == null || id >= data.Moles.Count || data.Moles[id] == null)
            {
                return false;
            }

            return data.Moles[id].Done;
        }

        private static Dictionary<string, object> BuildFieldProxy()
        {
            var field = new Dictionary<string, object>();
            var data = TryData();
            if (data == null)
            {
                return field;
            }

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

                    pipes.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["done"] = p.Done,
                        ["destroyed"] = p.Destroyed,
                        ["upgrading"] = p.Upgrading,
                        ["progressStart"] = (float)p.ProgressStart,
                        ["progressEnd"] = (float)p.ProgressEnd,
                        ["upgradeProgress"] = (float)p.UpgradeProgress,
                        ["tier"] = p.Tier
                    });
                }
            }

            field["pipes"] = pipes;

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

                    dowsers.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["done"] = d.Done,
                        ["x"] = (float)d.Position,
                        ["targetX"] = (float)d.Target
                    });
                }
            }

            field["dowsers"] = dowsers;

            var moles = new List<Dictionary<string, object>>();
            if (data.Moles != null)
            {
                for (var i = 0; i < data.Moles.Count; i++)
                {
                    var m = data.Moles[i];
                    if (m == null)
                    {
                        continue;
                    }

                    moles.Add(new Dictionary<string, object>
                    {
                        ["id"] = i,
                        ["done"] = m.Done
                    });
                }
            }

            field["moles"] = moles;
            return field;
        }
    }
}
