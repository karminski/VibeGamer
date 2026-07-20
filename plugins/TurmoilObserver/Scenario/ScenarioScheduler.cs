using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using Newtonsoft.Json.Linq;
using UnityEngine;
using VibeGamer.Turmoil.Observer.Action;
using VibeGamer.Turmoil.Observer.Hud;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Scenario
{
    /// <summary>
    /// Main-thread scenario runner: dependency DAG + semantic waits + atomic bubble/actions.
    /// </summary>
    public sealed class ScenarioScheduler
    {
        public static readonly ScenarioScheduler Instance = new ScenarioScheduler();

        private static readonly Regex SeedPattern = new Regex(@"^\d{10}$", RegexOptions.Compiled);
        private const int MaxEvents = 500;

        private readonly object _gate = new object();
        private ScenarioRun _run;

        private const float RetryDelaySeconds = 0.5f;

        private sealed class ScenarioStepRuntime
        {
            public string Id;
            public List<string> After;
            public string When;
            public AgentDecision Decision;
            public List<JObject> Actions;
            public string Status; // pending | armed | done | failed | cancelled
            public int DayPlusTarget; // >=0 when wait is day_plus and armed
            public int RetryCount;
            public float RetryAfterUnscaled; // Time.unscaledTime gate for next attempt
            public bool DecisionPushed;
        }

        private sealed class ScenarioRun
        {
            public string RunId;
            public string ScenarioId;
            public string Seed;
            public string Status; // running | completed | failed | cancelled
            public string Error;
            public bool RetryOnFail;
            public bool Paused;
            public List<ScenarioStepRuntime> Steps = new List<ScenarioStepRuntime>();
            public List<ScenarioEventDto> Events = new List<ScenarioEventDto>();
            public int NextSeq = 1;
            public HashSet<string> CompletedOk = new HashSet<string>(StringComparer.Ordinal);
            public HashSet<string> CompletedFail = new HashSet<string>(StringComparer.Ordinal);
        }

        public bool HasActiveRun
        {
            get
            {
                lock (_gate)
                {
                    return _run != null && string.Equals(_run.Status, "running", StringComparison.Ordinal);
                }
            }
        }

        public ScenarioStartResponse Start(ScenarioStartRequest request)
        {
            if (request == null)
            {
                return FailStart(null, "invalid_request", "null body");
            }

            var runId = (request.runId ?? "").Trim();
            if (string.IsNullOrEmpty(runId))
            {
                return FailStart(null, "missing_runId", null);
            }

            lock (_gate)
            {
                if (_run != null &&
                    string.Equals(_run.RunId, runId, StringComparison.Ordinal) &&
                    string.Equals(_run.Status, "running", StringComparison.Ordinal))
                {
                    return new ScenarioStartResponse
                    {
                        ok = true,
                        runId = runId,
                        status = "running",
                        detail = "idempotent_reuse"
                    };
                }

                if (_run != null && string.Equals(_run.Status, "running", StringComparison.Ordinal))
                {
                    return FailStart(runId, "conflict", "active_run=" + _run.RunId);
                }
            }

            var validationError = ValidateAndBuild(request, out var steps);
            if (validationError != null)
            {
                return FailStart(runId, "invalid_scenario", validationError);
            }

            var run = new ScenarioRun
            {
                RunId = runId,
                ScenarioId = string.IsNullOrEmpty(request.scenarioId) ? runId : request.scenarioId.Trim(),
                Seed = string.IsNullOrEmpty(request.seed) ? null : request.seed.Trim(),
                Status = "running",
                RetryOnFail = request.retryOnFail,
                Paused = false,
                Steps = steps
            };

            lock (_gate)
            {
                // Arming happens on the Unity main thread in Tick().
                _run = run;
            }

            Plugin.Log?.LogInfo(
                "ScenarioScheduler started runId=" + runId +
                " steps=" + steps.Count +
                " retryOnFail=" + run.RetryOnFail);
            return new ScenarioStartResponse
            {
                ok = true,
                runId = runId,
                status = "running"
            };
        }

        public ScenarioStatusResponse Status(string runId, int since)
        {
            lock (_gate)
            {
                if (_run == null)
                {
                    return new ScenarioStatusResponse
                    {
                        ok = false,
                        runId = runId,
                        status = "none",
                        error = "no_run",
                        nextSeq = 1,
                        events = new List<ScenarioEventDto>(),
                        steps = new List<ScenarioStepStatusDto>()
                    };
                }

                if (!string.IsNullOrEmpty(runId) &&
                    !string.Equals(_run.RunId, runId, StringComparison.Ordinal))
                {
                    return new ScenarioStatusResponse
                    {
                        ok = false,
                        runId = _run.RunId,
                        status = _run.Status,
                        error = "runId_mismatch",
                        nextSeq = _run.NextSeq,
                        events = new List<ScenarioEventDto>(),
                        steps = SnapshotStepsUnlocked(_run)
                    };
                }

                if (since < 0)
                {
                    since = 0;
                }

                var events = _run.Events.Where(e => e.seq > since).OrderBy(e => e.seq).ToList();
                return new ScenarioStatusResponse
                {
                    ok = true,
                    runId = _run.RunId,
                    scenarioId = _run.ScenarioId,
                    seed = _run.Seed,
                    status = _run.Status,
                    paused = _run.Paused,
                    error = _run.Error,
                    nextSeq = _run.NextSeq,
                    events = events,
                    steps = SnapshotStepsUnlocked(_run)
                };
            }
        }

        public void SetPaused(bool paused)
        {
            lock (_gate)
            {
                if (_run == null)
                {
                    return;
                }

                _run.Paused = paused;
                Plugin.Log?.LogInfo(
                    "ScenarioScheduler paused=" + paused + " runId=" + _run.RunId);
            }
        }

        public bool IsPaused
        {
            get
            {
                lock (_gate)
                {
                    return _run != null && _run.Paused;
                }
            }
        }

        public ScenarioStartResponse Cancel(string runId)
        {
            lock (_gate)
            {
                if (_run == null)
                {
                    return FailStart(runId, "no_run", null);
                }

                if (!string.IsNullOrEmpty(runId) &&
                    !string.Equals(_run.RunId, runId, StringComparison.Ordinal))
                {
                    return FailStart(runId, "runId_mismatch", "active=" + _run.RunId);
                }

                if (!string.Equals(_run.Status, "running", StringComparison.Ordinal))
                {
                    return new ScenarioStartResponse
                    {
                        ok = true,
                        runId = _run.RunId,
                        status = _run.Status,
                        detail = "already_terminal"
                    };
                }

                FailRunUnlocked(_run, "cancelled", "client_cancel", emitRunEvent: true);
                return new ScenarioStartResponse
                {
                    ok = true,
                    runId = _run.RunId,
                    status = "cancelled"
                };
            }
        }

        /// <summary>Must run on Unity main thread.</summary>
        public void Tick(ActionExecutor executor, StateHub hub)
        {
            ScenarioRun run;
            lock (_gate)
            {
                run = _run;
                if (run == null || !string.Equals(run.Status, "running", StringComparison.Ordinal))
                {
                    return;
                }

                if (run.Paused)
                {
                    return;
                }

                ArmReadyStepsUnlocked(run);
            }

            ScenarioStepRuntime step = null;
            lock (_gate)
            {
                if (!string.Equals(run.Status, "running", StringComparison.Ordinal) || run.Paused)
                {
                    return;
                }

                var now = Time.unscaledTime;
                foreach (var candidate in run.Steps)
                {
                    if (!string.Equals(candidate.Status, "armed", StringComparison.Ordinal))
                    {
                        continue;
                    }

                    if (candidate.RetryAfterUnscaled > now)
                    {
                        continue;
                    }

                    if (!ScenarioConditionEvaluator.IsSatisfied(candidate.When, candidate.DayPlusTarget))
                    {
                        continue;
                    }

                    step = candidate;
                    break;
                }
            }

            if (step == null)
            {
                return;
            }

            ExecuteStep(run, step, executor, hub);
        }

        private void ExecuteStep(
            ScenarioRun run,
            ScenarioStepRuntime step,
            ActionExecutor executor,
            StateHub hub)
        {
            var beforeState = hub?.CaptureNow() ?? GameState.CreateEmpty();
            var beforeCompact = CompactProjector.Project(beforeState, new HashSet<string>());
            var frame = beforeState.unity?.frame ?? Time.frameCount;
            var day = ScenarioConditionEvaluator.CurrentDayOrZero();

            var pushDecision = false;
            lock (_gate)
            {
                if (step.Decision != null && !step.DecisionPushed)
                {
                    if (step.Decision.step <= 0)
                    {
                        step.Decision.step = run.NextSeq;
                    }

                    step.DecisionPushed = true;
                    pushDecision = true;
                }
            }

            if (pushDecision && step.Decision != null)
            {
                AgentDecisionBoard.Push(step.Decision);
            }

            var results = new List<ActionResultDto>();
            var allOk = true;
            string firstError = null;
            foreach (var action in step.Actions)
            {
                ActionResultDto result;
                try
                {
                    result = executor.ExecuteOne(action);
                }
                catch (Exception ex)
                {
                    result = new ActionResultDto
                    {
                        id = action?.Value<string>("id"),
                        op = action?.Value<string>("op"),
                        ok = false,
                        error = "exception",
                        detail = ex.GetType().Name + ": " + ex.Message
                    };
                }

                results.Add(result);
                if (result == null || !result.ok)
                {
                    allOk = false;
                    firstError = result?.error ?? "action_failed";
                    break;
                }
            }

            var afterState = hub?.CaptureNow() ?? GameState.CreateEmpty();
            var afterCompact = CompactProjector.Project(afterState, new HashSet<string>());
            hub?.RequestRefresh();

            lock (_gate)
            {
                if (_run != run || !string.Equals(run.Status, "running", StringComparison.Ordinal))
                {
                    return;
                }

                if (allOk)
                {
                    step.Status = "done";
                    step.RetryAfterUnscaled = 0f;
                    run.CompletedOk.Add(step.Id);
                    AppendEventUnlocked(run, new ScenarioEventDto
                    {
                        kind = "step_executed",
                        stepId = step.Id,
                        frame = frame,
                        day = day,
                        when = step.When,
                        decision = step.Decision,
                        actions = step.Actions,
                        results = results,
                        before = beforeCompact,
                        after = afterCompact,
                        detail = step.RetryCount > 0 ? "retries=" + step.RetryCount : null
                    });

                    ArmReadyStepsUnlocked(run);
                    if (run.Steps.All(s => string.Equals(s.Status, "done", StringComparison.Ordinal)))
                    {
                        run.Status = "completed";
                        AppendEventUnlocked(run, new ScenarioEventDto
                        {
                            kind = "run_completed",
                            frame = afterState.unity?.frame ?? Time.frameCount,
                            day = ScenarioConditionEvaluator.CurrentDayOrZero()
                        });
                        Plugin.Log?.LogInfo("ScenarioScheduler completed runId=" + run.RunId);
                    }
                }
                else if (run.RetryOnFail)
                {
                    step.RetryCount++;
                    step.Status = "armed";
                    step.RetryAfterUnscaled = Time.unscaledTime + RetryDelaySeconds;
                    AppendEventUnlocked(run, new ScenarioEventDto
                    {
                        kind = "step_retry",
                        stepId = step.Id,
                        frame = frame,
                        day = day,
                        when = step.When,
                        decision = step.Decision,
                        actions = step.Actions,
                        results = results,
                        before = beforeCompact,
                        after = afterCompact,
                        error = firstError,
                        detail = "retry_in_500ms;attempt=" + step.RetryCount
                    });
                    Plugin.Log?.LogInfo(
                        "ScenarioScheduler retry step=" + step.Id +
                        " attempt=" + step.RetryCount +
                        " error=" + firstError);
                }
                else
                {
                    step.Status = "failed";
                    run.CompletedFail.Add(step.Id);
                    AppendEventUnlocked(run, new ScenarioEventDto
                    {
                        kind = "step_failed",
                        stepId = step.Id,
                        frame = frame,
                        day = day,
                        when = step.When,
                        decision = step.Decision,
                        actions = step.Actions,
                        results = results,
                        before = beforeCompact,
                        after = afterCompact,
                        error = firstError,
                        detail = "fail_fast"
                    });
                    FailRunUnlocked(run, "failed", firstError ?? "step_failed", emitRunEvent: true);
                }
            }
        }

        private void ArmReadyStepsUnlocked(ScenarioRun run)
        {
            foreach (var step in run.Steps)
            {
                if (!string.Equals(step.Status, "pending", StringComparison.Ordinal))
                {
                    continue;
                }

                if (!DepsReadyUnlocked(run, step, out var blockedFail))
                {
                    if (blockedFail)
                    {
                        step.Status = "failed";
                        run.CompletedFail.Add(step.Id);
                        AppendEventUnlocked(run, new ScenarioEventDto
                        {
                            kind = "step_failed",
                            stepId = step.Id,
                            frame = Time.frameCount,
                            day = ScenarioConditionEvaluator.CurrentDayOrZero(),
                            when = step.When,
                            decision = step.Decision,
                            actions = step.Actions,
                            error = "after_failed",
                            detail = "dependency_failed"
                        });
                        FailRunUnlocked(run, "failed", "after_failed", emitRunEvent: true);
                        return;
                    }

                    continue;
                }

                step.Status = "armed";
                if (ScenarioConditionEvaluator.TryParseDayPlus(step.When, out var n))
                {
                    step.DayPlusTarget = ScenarioConditionEvaluator.CurrentDayOrZero() + n;
                }
            }
        }

        private static bool DepsReadyUnlocked(ScenarioRun run, ScenarioStepRuntime step, out bool blockedFail)
        {
            blockedFail = false;
            if (step.After == null || step.After.Count == 0)
            {
                return true;
            }

            foreach (var dep in step.After)
            {
                if (run.CompletedFail.Contains(dep))
                {
                    blockedFail = true;
                    return false;
                }

                if (!run.CompletedOk.Contains(dep))
                {
                    return false;
                }
            }

            return true;
        }

        private void FailRunUnlocked(ScenarioRun run, string status, string error, bool emitRunEvent)
        {
            run.Status = status;
            run.Error = error;
            foreach (var step in run.Steps)
            {
                if (string.Equals(step.Status, "pending", StringComparison.Ordinal) ||
                    string.Equals(step.Status, "armed", StringComparison.Ordinal))
                {
                    step.Status = "cancelled";
                }
            }

            if (emitRunEvent)
            {
                AppendEventUnlocked(run, new ScenarioEventDto
                {
                    kind = status == "cancelled" ? "run_cancelled" : "run_failed",
                    frame = Time.frameCount,
                    day = ScenarioConditionEvaluator.CurrentDayOrZero(),
                    error = error
                });
            }

            Plugin.Log?.LogWarning("ScenarioScheduler " + status + " runId=" + run.RunId + " error=" + error);
        }

        private void AppendEventUnlocked(ScenarioRun run, ScenarioEventDto evt)
        {
            evt.seq = run.NextSeq++;
            if (string.IsNullOrEmpty(evt.at))
            {
                evt.at = DateTimeOffset.Now.ToString("o");
            }

            run.Events.Add(evt);
            while (run.Events.Count > MaxEvents)
            {
                run.Events.RemoveAt(0);
            }
        }

        private static List<ScenarioStepStatusDto> SnapshotStepsUnlocked(ScenarioRun run)
        {
            return run.Steps.Select(s => new ScenarioStepStatusDto
            {
                id = s.Id,
                status = s.Status,
                when = s.When,
                dayPlusTarget = s.DayPlusTarget >= 0 ? (int?)s.DayPlusTarget : null,
                retryCount = s.RetryCount
            }).ToList();
        }

        private static string ValidateAndBuild(ScenarioStartRequest request, out List<ScenarioStepRuntime> steps)
        {
            steps = new List<ScenarioStepRuntime>();
            if (!string.IsNullOrEmpty(request.seed) && !SeedPattern.IsMatch(request.seed.Trim()))
            {
                return "seed must be 10 digits";
            }

            var rawSteps = request.steps ?? new List<ScenarioStepDto>();
            if (rawSteps.Count == 0)
            {
                return "steps must be non-empty";
            }

            var ids = new HashSet<string>(StringComparer.Ordinal);
            foreach (var raw in rawSteps)
            {
                if (raw == null || string.IsNullOrWhiteSpace(raw.id))
                {
                    return "step.id required";
                }

                var id = raw.id.Trim();
                if (!ids.Add(id))
                {
                    return "duplicate step id: " + id;
                }

                // Missing / empty decision → no bubble; only reject non-object if present via JSON type.
                AgentDecision decision = null;
                if (raw.decision != null && !string.IsNullOrWhiteSpace(raw.decision.title))
                {
                    decision = raw.decision;
                }

                var actions = raw.actions ?? new List<JObject>();
                if (actions.Count == 0)
                {
                    return "step.actions must be non-empty: " + id;
                }

                foreach (var action in actions)
                {
                    if (action == null || string.IsNullOrEmpty(action.Value<string>("op")))
                    {
                        return "action.op required in step: " + id;
                    }

                    if (PlanScheduler.NeedsDefer(action))
                    {
                        return "nested deferred action not allowed in scenario step: " + id;
                    }
                }

                var when = ScenarioConditionEvaluator.NormalizeWhen(raw.when);
                if (!ScenarioConditionEvaluator.IsKnownWhen(when))
                {
                    return "unknown when: " + when + " (step " + id + ")";
                }

                var after = new List<string>();
                if (raw.after != null)
                {
                    foreach (var dep in raw.after)
                    {
                        if (!string.IsNullOrWhiteSpace(dep))
                        {
                            after.Add(dep.Trim());
                        }
                    }
                }

                steps.Add(new ScenarioStepRuntime
                {
                    Id = id,
                    After = after,
                    When = when,
                    Decision = decision,
                    Actions = actions,
                    Status = "pending",
                    DayPlusTarget = -1
                });
            }

            var known = new HashSet<string>(steps.Select(s => s.Id), StringComparer.Ordinal);
            foreach (var step in steps)
            {
                foreach (var dep in step.After)
                {
                    if (!known.Contains(dep))
                    {
                        return "missing dependency: " + dep + " (step " + step.Id + ")";
                    }

                    if (string.Equals(dep, step.Id, StringComparison.Ordinal))
                    {
                        return "self dependency: " + step.Id;
                    }
                }
            }

            if (HasCycle(steps))
            {
                return "dependency cycle detected";
            }

            return null;
        }

        private static bool HasCycle(List<ScenarioStepRuntime> steps)
        {
            var graph = steps.ToDictionary(
                s => s.Id,
                s => (IList<string>)s.After,
                StringComparer.Ordinal);
            var visiting = new HashSet<string>(StringComparer.Ordinal);
            var visited = new HashSet<string>(StringComparer.Ordinal);

            bool Dfs(string node)
            {
                if (visited.Contains(node))
                {
                    return false;
                }

                if (!visiting.Add(node))
                {
                    return true;
                }

                foreach (var dep in graph[node])
                {
                    if (Dfs(dep))
                    {
                        return true;
                    }
                }

                visiting.Remove(node);
                visited.Add(node);
                return false;
            }

            foreach (var id in graph.Keys)
            {
                if (Dfs(id))
                {
                    return true;
                }
            }

            return false;
        }

        private static ScenarioStartResponse FailStart(string runId, string error, string detail)
        {
            return new ScenarioStartResponse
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
