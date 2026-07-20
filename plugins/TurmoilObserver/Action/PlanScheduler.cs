using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Newtonsoft.Json.Linq;
using Turmoil;
using UnityEngine;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Action
{
    /// <summary>
    /// Deferred action plan: after[] deps + wait conditions, ticked on main thread.
    /// </summary>
    public sealed class PlanScheduler
    {
        public static readonly PlanScheduler Instance = new PlanScheduler();

        private readonly object _gate = new object();
        private readonly List<PlanItem> _items = new List<PlanItem>();
        private readonly HashSet<string> _completedOk = new HashSet<string>();
        private readonly HashSet<string> _completedFail = new HashSet<string>();
        private readonly List<ActionResultDto> _recentResults = new List<ActionResultDto>();

        private sealed class PlanItem
        {
            public JObject Action;
            public string Id;
            public string Op;
            public List<string> After;
            public string Wait;
            public int DayPlusTarget; // >=0 when wait is day_plus
            public string Status; // queued | blocked_fail | done
        }

        public void Clear()
        {
            lock (_gate)
            {
                _items.Clear();
                _completedOk.Clear();
                _completedFail.Clear();
                _recentResults.Clear();
            }
        }

        public void NoteImmediateResult(ActionResultDto result)
        {
            if (result == null || string.IsNullOrEmpty(result.id))
            {
                return;
            }

            lock (_gate)
            {
                if (result.ok)
                {
                    _completedOk.Add(result.id);
                    _completedFail.Remove(result.id);
                }
                else
                {
                    _completedFail.Add(result.id);
                    _completedOk.Remove(result.id);
                }
            }
        }

        /// <summary>
        /// Enqueue a deferred action. Returns queued result dto.
        /// </summary>
        public ActionResultDto Enqueue(JObject action)
        {
            var id = action?.Value<string>("id");
            var op = action?.Value<string>("op");
            var wait = action?.Value<string>("wait");
            var after = ParseAfter(action);
            var dayPlusTarget = -1;

            if (!string.IsNullOrEmpty(wait))
            {
                wait = NormalizeWait(wait);
                if (!IsKnownWait(wait))
                {
                    return new ActionResultDto
                    {
                        id = id,
                        op = op,
                        ok = false,
                        error = "unknown_wait",
                        detail = "wait must be pending_empty | pending_kind:<kind> | pipe_done:N | dowser_done:N | mole_done:N | day_at:N | day_plus:N (got: " + wait + ")"
                    };
                }

                if (wait.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
                {
                    var nText = wait.Substring("day_plus:".Length);
                    if (int.TryParse(nText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) &&
                        n >= 0)
                    {
                        var day = CurrentDayOrZero();
                        dayPlusTarget = day + n;
                    }
                }

                // Write normalized wait back so Snapshot/debug match execution.
                action["wait"] = wait;
            }

            var item = new PlanItem
            {
                Action = action,
                Id = id,
                Op = op,
                After = after,
                Wait = wait,
                DayPlusTarget = dayPlusTarget,
                Status = "queued"
            };

            lock (_gate)
            {
                _items.Add(item);
            }

            return new ActionResultDto
            {
                id = id,
                op = op,
                ok = true,
                detail = "queued" + (string.IsNullOrEmpty(wait) ? "" : ";wait=" + wait)
            };
        }

        /// <summary>
        /// Accept bare dowser_done / pipe_done / mole_done as "all of that kind done"
        /// (alias of pending_kind:*). Require :N for id-specific waits.
        /// </summary>
        private static string NormalizeWait(string wait)
        {
            if (string.IsNullOrWhiteSpace(wait))
            {
                return wait;
            }

            wait = wait.Trim();
            if (string.Equals(wait, "dowser_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:dowser";
            }

            if (string.Equals(wait, "pipe_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:pipe_drill";
            }

            if (string.Equals(wait, "mole_done", StringComparison.OrdinalIgnoreCase))
            {
                return "pending_kind:mole";
            }

            return wait;
        }

        private static bool IsKnownWait(string wait)
        {
            if (string.IsNullOrEmpty(wait))
            {
                return true;
            }

            if (string.Equals(wait, "pending_empty", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (wait.StartsWith("pending_kind:", StringComparison.OrdinalIgnoreCase))
            {
                return wait.Length > "pending_kind:".Length;
            }

            if (wait.StartsWith("pipe_done:", StringComparison.OrdinalIgnoreCase) ||
                wait.StartsWith("dowser_done:", StringComparison.OrdinalIgnoreCase) ||
                wait.StartsWith("mole_done:", StringComparison.OrdinalIgnoreCase) ||
                wait.StartsWith("day_at:", StringComparison.OrdinalIgnoreCase) ||
                wait.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
            {
                return ParseTrailingInt(wait, wait.Substring(0, wait.IndexOf(':') + 1)) >= 0;
            }

            return false;
        }

        public static bool NeedsDefer(JObject action)
        {
            if (action == null)
            {
                return false;
            }

            if (action["wait"] != null && !string.IsNullOrEmpty(action.Value<string>("wait")))
            {
                return true;
            }

            var after = ParseAfter(action);
            return after != null && after.Count > 0;
        }

        public void Tick(ActionExecutor executor)
        {
            List<PlanItem> snapshot;
            lock (_gate)
            {
                snapshot = _items.Where(i => i.Status == "queued").ToList();
            }

            if (snapshot.Count == 0)
            {
                return;
            }

            // At most a few executions per frame to avoid hitching.
            var executed = 0;
            foreach (var item in snapshot)
            {
                if (executed >= 4)
                {
                    break;
                }

                if (!DepsReady(item, out var blockedFail))
                {
                    if (blockedFail)
                    {
                        lock (_gate)
                        {
                            item.Status = "blocked_fail";
                            if (!string.IsNullOrEmpty(item.Id))
                            {
                                _completedFail.Add(item.Id);
                            }

                            _recentResults.Add(new ActionResultDto
                            {
                                id = item.Id,
                                op = item.Op,
                                ok = false,
                                error = "after_failed",
                                detail = "dependency_failed"
                            });
                        }
                    }

                    continue;
                }

                if (!WaitSatisfied(item))
                {
                    continue;
                }

                ActionResultDto result;
                try
                {
                    result = executor.ExecuteOne(item.Action);
                }
                catch (Exception ex)
                {
                    result = new ActionResultDto
                    {
                        id = item.Id,
                        op = item.Op,
                        ok = false,
                        error = "exception",
                        detail = ex.Message
                    };
                }

                lock (_gate)
                {
                    item.Status = "done";
                    _items.Remove(item);
                    _recentResults.Add(result);
                    while (_recentResults.Count > 40)
                    {
                        _recentResults.RemoveAt(0);
                    }

                    if (!string.IsNullOrEmpty(item.Id))
                    {
                        if (result.ok)
                        {
                            _completedOk.Add(item.Id);
                            _completedFail.Remove(item.Id);
                        }
                        else
                        {
                            _completedFail.Add(item.Id);
                            _completedOk.Remove(item.Id);
                        }
                    }
                }

                executed++;
                Plugin.Log?.LogInfo(
                    "PlanScheduler executed id=" + item.Id + " op=" + item.Op + " ok=" + result.ok);
            }

            // Prune blocked_fail entries
            lock (_gate)
            {
                _items.RemoveAll(i => i.Status == "blocked_fail" || i.Status == "done");
            }
        }

        public List<Dictionary<string, object>> SnapshotForState()
        {
            lock (_gate)
            {
                var list = new List<Dictionary<string, object>>();
                foreach (var item in _items)
                {
                    if (item.Status != "queued")
                    {
                        continue;
                    }

                    list.Add(new Dictionary<string, object>
                    {
                        ["id"] = item.Id,
                        ["op"] = item.Op,
                        ["wait"] = item.Wait,
                        ["after"] = item.After ?? new List<string>(),
                        ["status"] = item.Status,
                        ["dayPlusTarget"] = item.DayPlusTarget >= 0 ? (object)item.DayPlusTarget : null
                    });
                }

                return list;
            }
        }

        public int QueuedCount
        {
            get
            {
                lock (_gate)
                {
                    return _items.Count(i => i.Status == "queued");
                }
            }
        }

        private bool DepsReady(PlanItem item, out bool blockedFail)
        {
            blockedFail = false;
            if (item.After == null || item.After.Count == 0)
            {
                return true;
            }

            lock (_gate)
            {
                foreach (var dep in item.After)
                {
                    if (_completedFail.Contains(dep))
                    {
                        blockedFail = true;
                        return false;
                    }

                    if (!_completedOk.Contains(dep))
                    {
                        // Still waiting — also check if dep is still queued
                        var stillQueued = _items.Any(i =>
                            i.Status == "queued" &&
                            string.Equals(i.Id, dep, StringComparison.Ordinal));
                        if (!stillQueued)
                        {
                            // Missing dep that never completed → fail
                            blockedFail = true;
                        }

                        return false;
                    }
                }
            }

            return true;
        }

        private bool WaitSatisfied(PlanItem item)
        {
            var wait = item.Wait;
            if (string.IsNullOrEmpty(wait))
            {
                return true;
            }

            wait = NormalizeWait(wait);
            if (!string.Equals(wait, item.Wait, StringComparison.Ordinal))
            {
                item.Wait = wait;
            }

            if (string.Equals(wait, "pending_empty", StringComparison.OrdinalIgnoreCase))
            {
                return PendingCount() == 0;
            }

            if (wait.StartsWith("pending_kind:", StringComparison.OrdinalIgnoreCase))
            {
                var kind = wait.Substring("pending_kind:".Length);
                return !PendingHasKind(kind);
            }

            if (wait.StartsWith("pipe_done:", StringComparison.OrdinalIgnoreCase))
            {
                return PipeDone(ParseTrailingInt(wait, "pipe_done:"));
            }

            if (wait.StartsWith("dowser_done:", StringComparison.OrdinalIgnoreCase))
            {
                return DowserDone(ParseTrailingInt(wait, "dowser_done:"));
            }

            if (wait.StartsWith("mole_done:", StringComparison.OrdinalIgnoreCase))
            {
                return MoleDone(ParseTrailingInt(wait, "mole_done:"));
            }

            if (wait.StartsWith("day_at:", StringComparison.OrdinalIgnoreCase))
            {
                var n = ParseTrailingInt(wait, "day_at:");
                return n >= 0 && CurrentDayOrZero() >= n;
            }

            if (wait.StartsWith("day_plus:", StringComparison.OrdinalIgnoreCase))
            {
                return item.DayPlusTarget >= 0 && CurrentDayOrZero() >= item.DayPlusTarget;
            }

            Plugin.Log?.LogWarning("PlanScheduler unknown wait: " + wait);
            return false;
        }

        private static int ParseTrailingInt(string wait, string prefix)
        {
            var text = wait.Substring(prefix.Length);
            if (int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n))
            {
                return n;
            }

            return -1;
        }

        private static List<string> ParseAfter(JObject action)
        {
            var list = new List<string>();
            if (action == null || action["after"] == null)
            {
                return list;
            }

            if (action["after"] is JArray arr)
            {
                foreach (var t in arr)
                {
                    var s = t?.ToString();
                    if (!string.IsNullOrEmpty(s))
                    {
                        list.Add(s);
                    }
                }
            }
            else
            {
                var s = action.Value<string>("after");
                if (!string.IsNullOrEmpty(s))
                {
                    list.Add(s);
                }
            }

            return list;
        }

        private static int CurrentDayOrZero()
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
            var field = BuildFieldProxy();
            return CompactProjector.BuildPending(field).Count;
        }

        private static bool PendingHasKind(string kind)
        {
            var field = BuildFieldProxy();
            foreach (var p in CompactProjector.BuildPending(field))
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

        /// <summary>
        /// Minimal field dict for pending builder — reuses live Level snapshot via StateReader is heavy;
        /// build lightweight pipe/dowser/mole lists from Level.Data.
        /// </summary>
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
