using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;
using Turmoil;
using Turmoil.EventArgs;
using UnityEngine;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Record
{
    /// <summary>
    /// Subscribes to Level purchase/upgrade/assignment events and buffers player actions for HTTP poll.
    /// </summary>
    public sealed class PlayerActionRecorder
    {
        public static readonly PlayerActionRecorder Instance = new PlayerActionRecorder();

        private const int MaxActions = 2000;

        private readonly object _gate = new object();
        private Level _level;
        private string _runId;
        private string _status = "idle"; // idle | recording | stopped
        private string _seed;
        private string _error;
        private int _nextSeq = 1;
        private readonly List<RecordedActionDto> _actions = new List<RecordedActionDto>();
        private readonly HashSet<Pipe> _pipedHooks = new HashSet<Pipe>();
        private readonly HashSet<Elbow> _elbowHooks = new HashSet<Elbow>();
        private readonly HashSet<Rig> _rigHooks = new HashSet<Rig>();
        private readonly HashSet<Silo> _siloHooks = new HashSet<Silo>();
        // Previous Wagon.Operation so Less (→ Rig) can recover company side.
        private readonly Dictionary<Wagon, WagonOperation> _wagonOps = new Dictionary<Wagon, WagonOperation>();

        public bool IsRecording
        {
            get
            {
                lock (_gate)
                {
                    return string.Equals(_status, "recording", StringComparison.Ordinal);
                }
            }
        }

        public RecordStartResponse Start(string runId)
        {
            runId = (runId ?? "").Trim();
            if (string.IsNullOrEmpty(runId))
            {
                return FailStart(null, "missing_runId", null);
            }

            lock (_gate)
            {
                if (string.Equals(_status, "recording", StringComparison.Ordinal) &&
                    string.Equals(_runId, runId, StringComparison.Ordinal))
                {
                    return new RecordStartResponse
                    {
                        ok = true,
                        runId = runId,
                        status = "recording",
                        detail = "idempotent_reuse"
                    };
                }

                if (string.Equals(_status, "recording", StringComparison.Ordinal))
                {
                    return FailStart(runId, "conflict", "active_run=" + _runId);
                }

                _runId = runId;
                _status = "recording";
                _error = null;
                _nextSeq = 1;
                _actions.Clear();
                _seed = CaptureSeedText();
            }

            Plugin.Log?.LogInfo("PlayerActionRecorder started runId=" + runId);
            return new RecordStartResponse
            {
                ok = true,
                runId = runId,
                status = "recording"
            };
        }

        public RecordStartResponse Stop(string runId)
        {
            lock (_gate)
            {
                if (string.IsNullOrEmpty(_runId))
                {
                    return FailStart(runId, "no_run", null);
                }

                if (!string.IsNullOrEmpty(runId) &&
                    !string.Equals(_runId, runId, StringComparison.Ordinal))
                {
                    return FailStart(runId, "runId_mismatch", "active=" + _runId);
                }

                if (string.Equals(_status, "stopped", StringComparison.Ordinal))
                {
                    return new RecordStartResponse
                    {
                        ok = true,
                        runId = _runId,
                        status = "stopped",
                        detail = "already_stopped"
                    };
                }

                _status = "stopped";
                Plugin.Log?.LogInfo("PlayerActionRecorder stopped runId=" + _runId + " actions=" + _actions.Count);
                return new RecordStartResponse
                {
                    ok = true,
                    runId = _runId,
                    status = "stopped"
                };
            }
        }

        public RecordStatusResponse Status(string runId, int since)
        {
            lock (_gate)
            {
                if (string.IsNullOrEmpty(_runId))
                {
                    return new RecordStatusResponse
                    {
                        ok = false,
                        status = "idle",
                        error = "no_run",
                        nextSeq = 1,
                        actions = new List<RecordedActionDto>()
                    };
                }

                if (!string.IsNullOrEmpty(runId) &&
                    !string.Equals(_runId, runId, StringComparison.Ordinal))
                {
                    return new RecordStatusResponse
                    {
                        ok = false,
                        runId = _runId,
                        status = _status,
                        error = "runId_mismatch",
                        nextSeq = _nextSeq,
                        actions = new List<RecordedActionDto>()
                    };
                }

                if (since < 0)
                {
                    since = 0;
                }

                var actions = _actions.Where(a => a.seq > since).OrderBy(a => a.seq).ToList();
                return new RecordStatusResponse
                {
                    ok = true,
                    runId = _runId,
                    status = _status,
                    screen = CurrentScreenId(),
                    seed = _seed ?? CaptureSeedText(),
                    error = _error,
                    nextSeq = _nextSeq,
                    actionCount = _actions.Count,
                    actions = actions
                };
            }
        }

        /// <summary>Must run on Unity main thread each frame.</summary>
        public void Tick()
        {
            Level level = null;
            try
            {
                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                level = levelScript?.level;
            }
            catch
            {
                // ignore
            }

            if (level == null)
            {
                if (_level != null)
                {
                    Detach();
                }

                return;
            }

            if (!ReferenceEquals(level, _level))
            {
                Detach();
                Attach(level);
            }

            lock (_gate)
            {
                if (string.Equals(_status, "recording", StringComparison.Ordinal) &&
                    string.IsNullOrEmpty(_seed))
                {
                    _seed = CaptureSeedText();
                }
            }
        }

        private void Attach(Level level)
        {
            _level = level;
            _pipedHooks.Clear();
            _elbowHooks.Clear();
            _rigHooks.Clear();
            _siloHooks.Clear();
            _wagonOps.Clear();

            level.RigBought += OnRigBought;
            level.SiloBought += OnSiloBought;
            level.WagonBought += OnWagonBought;
            level.DowserBought += OnDowserBought;
            level.MoleBought += OnMoleBought;
            level.PipeBought += OnPipeBought;
            level.ScannerBought += OnScannerBought;
            level.LoanTaken += OnLoanTaken;
            level.WagonsUpgraded += OnWagonsUpgraded;
            level.WagonOperationChanged += OnWagonOperationChanged;
            level.ElbowCreated += OnElbowCreated;
            level.PipeCreated += OnPipeCreated;
            level.RigCreated += OnRigCreated;
            level.SiloCreated += OnSiloCreated;

            // Hook already-existing objects (mid-level attach).
            try
            {
                if (level.Data?.Pipes != null)
                {
                    foreach (var p in level.Data.Pipes)
                    {
                        HookPipe(p);
                    }
                }

                if (level.Data?.Elbows != null)
                {
                    foreach (var e in level.Data.Elbows)
                    {
                        HookElbow(e);
                    }
                }

                if (level.Data?.Rigs != null)
                {
                    foreach (var r in level.Data.Rigs)
                    {
                        HookRig(r);
                    }
                }

                if (level.Data?.Silos != null)
                {
                    foreach (var s in level.Data.Silos)
                    {
                        HookSilo(s);
                    }
                }

                if (level.Data?.Wagons != null)
                {
                    foreach (var w in level.Data.Wagons)
                    {
                        RememberWagonOp(w);
                    }
                }
            }
            catch (Exception ex)
            {
                Plugin.Log?.LogWarning("PlayerActionRecorder attach hooks failed: " + ex.Message);
            }

            Plugin.Log?.LogInfo("PlayerActionRecorder attached to Level");
        }

        private void Detach()
        {
            if (_level == null)
            {
                return;
            }

            try
            {
                _level.RigBought -= OnRigBought;
                _level.SiloBought -= OnSiloBought;
                _level.WagonBought -= OnWagonBought;
                _level.DowserBought -= OnDowserBought;
                _level.MoleBought -= OnMoleBought;
                _level.PipeBought -= OnPipeBought;
                _level.ScannerBought -= OnScannerBought;
                _level.LoanTaken -= OnLoanTaken;
                _level.WagonsUpgraded -= OnWagonsUpgraded;
                _level.WagonOperationChanged -= OnWagonOperationChanged;
                _level.ElbowCreated -= OnElbowCreated;
                _level.PipeCreated -= OnPipeCreated;
                _level.RigCreated -= OnRigCreated;
                _level.SiloCreated -= OnSiloCreated;
            }
            catch
            {
                // ignore
            }

            foreach (var p in _pipedHooks.ToList())
            {
                try
                {
                    if (p != null)
                    {
                        p.PipeUpgradeStarted -= OnPipeUpgradeStarted;
                    }
                }
                catch
                {
                    // ignore
                }
            }

            foreach (var e in _elbowHooks.ToList())
            {
                try
                {
                    if (e != null)
                    {
                        e.ElbowToggled -= OnElbowToggled;
                        e.ElbowDrillUpgraded -= OnElbowDrillUpgraded;
                    }
                }
                catch
                {
                    // ignore
                }
            }

            foreach (var r in _rigHooks.ToList())
            {
                try
                {
                    if (r != null)
                    {
                        r.RigBoughtSpeedUpgrade -= OnRigBoughtSpeedUpgrade;
                    }
                }
                catch
                {
                    // ignore
                }
            }

            foreach (var s in _siloHooks.ToList())
            {
                try
                {
                    if (s != null)
                    {
                        s.SiloUpgraded -= OnSiloUpgraded;
                    }
                }
                catch
                {
                    // ignore
                }
            }

            _pipedHooks.Clear();
            _elbowHooks.Clear();
            _rigHooks.Clear();
            _siloHooks.Clear();
            _wagonOps.Clear();
            _level = null;
        }

        private void OnRigBought(object sender, RigPurchaseEventArgs e)
        {
            var rig = e?.Rig;
            HookRig(rig);
            if (!ShouldRecord()) return;
            if (rig == null)
            {
                AppendSkipped("buy_rig", "null_rig");
                return;
            }

            var action = new JObject
            {
                ["op"] = "buy_rig",
                ["x"] = (float)rig.Position
            };
            AppendMapped("buy_rig", action, "rig");
        }

        private void OnSiloBought(object sender, SiloEventArgs e)
        {
            var silo = e?.Silo;
            HookSilo(silo);
            if (!ShouldRecord()) return;
            if (silo == null)
            {
                AppendSkipped("buy_silo", "null_silo");
                return;
            }

            AppendMapped("buy_silo", new JObject
            {
                ["op"] = "buy_silo",
                ["x"] = (float)silo.Position
            }, "silo");
        }

        private void OnWagonBought(object sender, WagonEventArgs e)
        {
            var wagon = e?.Wagon;
            RememberWagonOp(wagon);
            if (!ShouldRecord()) return;
            if (wagon == null)
            {
                AppendSkipped("buy_wagon", "null_wagon");
                return;
            }

            AppendMapped("buy_wagon", new JObject
            {
                ["op"] = "buy_wagon",
                ["x"] = (float)wagon.Position
            }, "wagon");
        }

        private void OnWagonOperationChanged(object sender, WagonEventArgs e)
        {
            var wagon = e?.Wagon;
            if (wagon == null)
            {
                if (ShouldRecord())
                {
                    AppendSkipped("assign_wagon_company", "null_wagon");
                }

                return;
            }

            var prev = WagonOperation.Rig;
            if (_wagonOps.TryGetValue(wagon, out var known))
            {
                prev = known;
            }

            var next = wagon.Operation;
            RememberWagonOp(wagon);

            if (!ShouldRecord())
            {
                return;
            }

            // SetWagonCompanyTask_ is the only caller of WagonOperationChanged.
            // More: Rig/opposite → Left|Right. Less: Left|Right → Rig.
            // Left↔Right also happens when More steals from the other company.
            int company;
            int delta;
            if (next == WagonOperation.Left)
            {
                company = 0;
                delta = 1;
            }
            else if (next == WagonOperation.Right)
            {
                company = 1;
                delta = 1;
            }
            else if (next == WagonOperation.Rig && prev == WagonOperation.Left)
            {
                company = 0;
                delta = -1;
            }
            else if (next == WagonOperation.Rig && prev == WagonOperation.Right)
            {
                company = 1;
                delta = -1;
            }
            else
            {
                AppendSkipped(
                    "assign_wagon_company",
                    "unmapped_op_change;prev=" + prev + ";next=" + next);
                return;
            }

            var side = company == 0 ? "left" : "right";
            AppendMapped("assign_wagon_company", new JObject
            {
                ["op"] = "assign_wagon_company",
                ["company"] = company,
                ["delta"] = delta,
                ["count"] = 1
            }, "wagon_company;" + side + ";delta=" + delta);
        }

        private void RememberWagonOp(Wagon wagon)
        {
            if (wagon == null)
            {
                return;
            }

            _wagonOps[wagon] = wagon.Operation;
        }

        private void OnDowserBought(object sender, DowserEventArgs e)
        {
            if (!ShouldRecord()) return;
            var dowser = e?.Dowser;
            if (dowser == null)
            {
                AppendSkipped("buy_dowser", "null_dowser");
                return;
            }

            AppendMapped("buy_dowser", new JObject
            {
                ["op"] = "buy_dowser",
                ["x"] = (float)dowser.Position
            }, "dowser");
        }

        private void OnMoleBought(object sender, MoleEventArgs e)
        {
            if (!ShouldRecord()) return;
            var mole = e?.Mole;
            if (mole == null)
            {
                AppendSkipped("buy_mole", "null_mole");
                return;
            }

            AppendMapped("buy_mole", new JObject
            {
                ["op"] = "buy_mole",
                ["x"] = (float)mole.Position.I,
                ["depth"] = (float)mole.Position.J
            }, "mole");
        }

        private void OnPipeBought(object sender, PipePurchaseEventArgs e)
        {
            if (!ShouldRecord()) return;
            var pipe = e?.Pipe;
            if (pipe == null)
            {
                AppendSkipped("buy_pipe", "null_pipe");
                return;
            }

            HookPipe(pipe);
            var fromElbow = pipe.StartElbowIndex;
            var end = pipe.EndElbow?.Position ?? default;
            AppendMapped("buy_pipe", new JObject
            {
                ["op"] = "buy_pipe",
                ["fromElbow"] = fromElbow,
                ["toX"] = (float)end.I,
                ["toDepth"] = (float)end.J
            }, "pipe");
        }

        private void OnScannerBought(object sender, ScannerEventArgs e)
        {
            if (!ShouldRecord()) return;
            var scanner = e?.Scanner;
            if (scanner == null)
            {
                AppendSkipped("buy_scanner", "null_scanner");
                return;
            }

            // StillTime is not exposed on Scanner; reverse-estimate from radius.
            var stillTime = EstimateStillTime(scanner.Radius);
            AppendMapped("buy_scanner", new JObject
            {
                ["op"] = "buy_scanner",
                ["x"] = (float)scanner.Position.I,
                ["depth"] = (float)scanner.Position.J,
                ["stillTime"] = stillTime
            }, "scanner;radius=" + (float)scanner.Radius);
        }

        private void OnLoanTaken(object sender, LoanEventArgs e)
        {
            if (!ShouldRecord()) return;
            AppendMapped("take_loan", new JObject
            {
                ["op"] = "take_loan",
                ["count"] = 1
            }, "loan");
        }

        private void OnWagonsUpgraded(object sender, WagonsUpgradedEventArgs e)
        {
            if (!ShouldRecord()) return;
            AppendMapped("upgrade_wagon", new JObject
            {
                ["op"] = "upgrade_wagon"
            }, "wagon_upgrade");
        }

        private void OnElbowCreated(object sender, ElbowEventArgs e)
        {
            HookElbow(e?.Elbow);
        }

        private void OnPipeCreated(object sender, PipeEventArgs e)
        {
            HookPipe(e?.Pipe);
        }

        private void OnRigCreated(object sender, RigEventArgs e)
        {
            HookRig(e?.Rig);
        }

        private void OnSiloCreated(object sender, SiloEventArgs e)
        {
            HookSilo(e?.Silo);
        }

        private void OnPipeUpgradeStarted(object sender, PipePurchaseEventArgs e)
        {
            if (!ShouldRecord()) return;
            var pipe = e?.Pipe ?? sender as Pipe;
            if (pipe == null || _level?.Data?.Pipes == null)
            {
                AppendSkipped("upgrade_pipe", "null_pipe");
                return;
            }

            var idx = _level.Data.Pipes.IndexOf(pipe);
            if (idx < 0)
            {
                AppendSkipped("upgrade_pipe", "pipe_not_in_list");
                return;
            }

            AppendMapped("upgrade_pipe", new JObject
            {
                ["op"] = "upgrade_pipe",
                ["pipe"] = idx
            }, "pipe_upgrade");
        }

        private void OnElbowToggled(object sender, ElbowEventArgs e)
        {
            if (!ShouldRecord()) return;
            var elbow = e?.Elbow ?? sender as Elbow;
            if (elbow == null || _level?.Data?.Elbows == null)
            {
                AppendSkipped("toggle_elbow", "null_elbow");
                return;
            }

            var idx = _level.Data.Elbows.IndexOf(elbow);
            if (idx < 0)
            {
                AppendSkipped("toggle_elbow", "elbow_not_in_list");
                return;
            }

            AppendMapped("toggle_elbow", new JObject
            {
                ["op"] = "toggle_elbow",
                ["elbow"] = idx
            }, "elbow_toggle;closed=" + elbow.Closed);
        }

        private void HookPipe(Pipe pipe)
        {
            if (pipe == null || _pipedHooks.Contains(pipe))
            {
                return;
            }

            pipe.PipeUpgradeStarted += OnPipeUpgradeStarted;
            _pipedHooks.Add(pipe);
        }

        private void HookElbow(Elbow elbow)
        {
            if (elbow == null || _elbowHooks.Contains(elbow))
            {
                return;
            }

            elbow.ElbowToggled += OnElbowToggled;
            elbow.ElbowDrillUpgraded += OnElbowDrillUpgraded;
            _elbowHooks.Add(elbow);
        }

        private void HookRig(Rig rig)
        {
            if (rig == null || _rigHooks.Contains(rig))
            {
                return;
            }

            if (rig.Elbow != null)
            {
                HookElbow(rig.Elbow);
            }

            // Paid speed upgrade only (not ElbowSpeedUpgraded propagation).
            rig.RigBoughtSpeedUpgrade += OnRigBoughtSpeedUpgrade;
            _rigHooks.Add(rig);
        }

        private void HookSilo(Silo silo)
        {
            if (silo == null || _siloHooks.Contains(silo))
            {
                return;
            }

            silo.SiloUpgraded += OnSiloUpgraded;
            _siloHooks.Add(silo);
        }

        private void OnRigBoughtSpeedUpgrade(object sender, RigPurchaseEventArgs e)
        {
            if (!ShouldRecord()) return;
            var rig = e?.Rig ?? sender as Rig;
            if (rig == null || _level?.Data?.Rigs == null)
            {
                AppendSkipped("upgrade_rig_speed", "null_rig");
                return;
            }

            var rigIndex = _level.Data.Rigs.IndexOf(rig);
            if (rigIndex < 0)
            {
                AppendSkipped("upgrade_rig_speed", "rig_not_in_list");
                return;
            }

            AppendMapped("upgrade_rig_speed", new JObject
            {
                ["op"] = "upgrade_rig_speed",
                ["rig"] = rigIndex
            }, "rig_speed;tier=" + (rig.Elbow?.SpeedTier ?? -1));
        }

        private void OnSiloUpgraded(object sender, SiloEventArgs e)
        {
            if (!ShouldRecord()) return;
            var silo = e?.Silo ?? sender as Silo;
            if (silo == null || _level?.Data?.Silos == null)
            {
                AppendSkipped("upgrade_silo", "null_silo");
                return;
            }

            var siloIndex = _level.Data.Silos.IndexOf(silo);
            if (siloIndex < 0)
            {
                AppendSkipped("upgrade_silo", "silo_not_in_list");
                return;
            }

            AppendMapped("upgrade_silo", new JObject
            {
                ["op"] = "upgrade_silo",
                ["silo"] = siloIndex
            }, "silo_upgrade;tier=" + silo.Tier);
        }

        private void OnElbowDrillUpgraded(object sender, ElbowEventArgs e)
        {
            if (!ShouldRecord()) return;
            var elbow = e?.Elbow ?? sender as Elbow;
            if (elbow == null || _level?.Data?.Rigs == null)
            {
                AppendSkipped("upgrade_drill", "null_elbow");
                return;
            }

            var rigIndex = -1;
            for (var i = 0; i < _level.Data.Rigs.Count; i++)
            {
                var r = _level.Data.Rigs[i];
                if (r != null && ReferenceEquals(r.Elbow, elbow))
                {
                    rigIndex = i;
                    break;
                }
            }

            if (rigIndex < 0)
            {
                AppendSkipped("upgrade_drill", "rig_not_found");
                return;
            }

            AppendMapped("upgrade_drill", new JObject
            {
                ["op"] = "upgrade_drill",
                ["rig"] = rigIndex
            }, "drill_upgrade");
        }

        private bool ShouldRecord()
        {
            if (AgentActionGuard.IsActive)
            {
                return false;
            }

            lock (_gate)
            {
                return string.Equals(_status, "recording", StringComparison.Ordinal);
            }
        }

        private void AppendMapped(string op, JObject action, string raw)
        {
            Append(new RecordedActionDto
            {
                op = op,
                mapped = true,
                action = action,
                raw = raw
            });
        }

        private void AppendSkipped(string op, string reason)
        {
            Append(new RecordedActionDto
            {
                op = op,
                mapped = false,
                skipped = reason,
                raw = reason
            });
        }

        private void Append(RecordedActionDto dto)
        {
            lock (_gate)
            {
                if (!string.Equals(_status, "recording", StringComparison.Ordinal))
                {
                    return;
                }

                dto.seq = _nextSeq++;
                dto.at = DateTimeOffset.Now.ToString("o");
                dto.day = CurrentDay();
                dto.frame = Time.frameCount;
                dto.tick = CurrentTick();
                _actions.Add(dto);
                while (_actions.Count > MaxActions)
                {
                    _actions.RemoveAt(0);
                }
            }
        }

        private float EstimateStillTime(Fix32 radius)
        {
            if (_level == null)
            {
                return 0f;
            }

            try
            {
                var target = (float)radius;
                var best = 0f;
                var bestDiff = float.MaxValue;
                for (var t = 0f; t <= 40f; t += 0.5f)
                {
                    var r = (float)_level.ScannerTimeRadius(new Fix32(t));
                    var diff = Math.Abs(r - target);
                    if (diff < bestDiff)
                    {
                        bestDiff = diff;
                        best = t;
                    }
                }

                return best;
            }
            catch
            {
                return 0f;
            }
        }

        private static int CurrentDay()
        {
            try
            {
                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                return levelScript?.level?.CurrentDay ?? 0;
            }
            catch
            {
                return 0;
            }
        }

        private static int CurrentTick()
        {
            try
            {
                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                if (levelScript?.level?.Data == null)
                {
                    return 0;
                }

                return (int)(float)(Fix32)levelScript.level.Data.CurrentTick;
            }
            catch
            {
                return 0;
            }
        }

        private static string CurrentScreenId()
        {
            try
            {
                var state = GameState.CreateEmpty();
                ScreenReader.Apply(state);
                return state.screen?.id;
            }
            catch
            {
                return null;
            }
        }

        private static string CaptureSeedText()
        {
            try
            {
                if (SceneSwitcher.LevelGenInput != null)
                {
                    var seed = SceneSwitcher.LevelGenInput.Seed;
                    return seed.ToString(System.Globalization.CultureInfo.InvariantCulture).PadLeft(10, '0');
                }
            }
            catch
            {
                // ignore
            }

            return null;
        }

        private static RecordStartResponse FailStart(string runId, string error, string detail)
        {
            return new RecordStartResponse
            {
                ok = false,
                runId = runId,
                status = "failed",
                error = error,
                detail = detail
            };
        }
    }
}
