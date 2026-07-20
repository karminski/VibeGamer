using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;
using Turmoil;
using UnityEngine;
using VibeGamer.Turmoil.Observer.Record;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Action
{
    /// <summary>
    /// Instantaneous Level API calls. Must run on Unity main thread.
    /// </summary>
    public sealed class ActionExecutor
    {
        public List<ActionResultDto> ExecuteBatch(List<JObject> actions)
        {
            var results = new List<ActionResultDto>();
            if (actions == null || actions.Count == 0)
            {
                return results;
            }

            foreach (var action in actions)
            {
                if (PlanScheduler.NeedsDefer(action))
                {
                    var queued = PlanScheduler.Instance.Enqueue(action);
                    results.Add(queued);
                    continue;
                }

                var one = ExecuteOne(action);
                PlanScheduler.Instance.NoteImmediateResult(one);
                results.Add(one);
            }

            return results;
        }

        /// <summary>Public for PlanScheduler deferred execution.</summary>
        public ActionResultDto ExecuteOne(JObject action)
        {
            using (new AgentActionGuard.Scope())
            {
                return ExecuteOneUnguarded(action);
            }
        }

        private ActionResultDto ExecuteOneUnguarded(JObject action)
        {
            var id = action?.Value<string>("id");
            var op = action?.Value<string>("op");
            var result = new ActionResultDto { id = id, op = op, ok = false };

            if (string.IsNullOrEmpty(op))
            {
                result.error = "missing_op";
                return result;
            }

            try
            {
                // Menu / excerpt UI ops do not require an active Level.
                var uiResult = UiActionExecutor.TryExecute(result, op, action);
                if (uiResult != null)
                {
                    return uiResult;
                }

                var controlResult = ControlActionExecutor.TryExecute(result, op, action);
                if (controlResult != null)
                {
                    return controlResult;
                }

                var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
                if (levelScript == null || levelScript.level == null)
                {
                    result.error = IsLevelEndedScreen() ? "level_ended" : "no_level";
                    return result;
                }

                var level = levelScript.level;
                switch (op)
                {
                    case "buy_rig":
                        return BuyRig(result, level, action);
                    case "buy_silo":
                        return BuySilo(result, level, action);
                    case "buy_wagon":
                        return BuyWagon(result, level, action);
                    case "upgrade_wagon":
                        return UpgradeWagon(result, level);
                    case "buy_dowser":
                        return BuyDowser(result, level, action);
                    case "buy_mole":
                        return BuyMole(result, level, action);
                    case "buy_pipe":
                        return BuyPipe(result, level, action);
                    case "toggle_elbow":
                        return ToggleElbow(result, level, action);
                    case "upgrade_pipe":
                        return UpgradePipe(result, level, action);
                    case "assign_wagon_company":
                        return AssignWagonCompany(result, level, action);
                    case "buy_scanner":
                        return BuyScanner(result, level, action);
                    case "take_loan":
                        return TakeLoan(result, level, action);
                    case "upgrade_drill":
                        return UpgradeDrill(result, level, action);
                    case "upgrade_rig_speed":
                        return UpgradeRigSpeed(result, level, action);
                    case "upgrade_silo":
                        return UpgradeSilo(result, level, action);
                    default:
                        result.error = "unknown_op";
                        result.detail = op;
                        return result;
                }
            }
            catch (Exception ex)
            {
                result.error = "exception";
                result.detail = ex.GetType().Name + ": " + ex.Message;
                Plugin.Log?.LogWarning("Action " + op + " failed: " + ex);
                return result;
            }
        }

        private static ActionResultDto BuyRig(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x))
            {
                result.error = "missing_x";
                return result;
            }

            if (!level.CanAffordRig && level.Data.OwnedRigs <= 0)
            {
                result.error = "cannot_afford";
                return result;
            }

            var rig = level.BuyRig(new Fix32(x));
            if (rig == null)
            {
                result.error = "buy_failed";
                return result;
            }

            result.ok = true;
            result.detail = "rig_index=" + (level.Data.Rigs.Count - 1);
            return result;
        }

        private static ActionResultDto BuySilo(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x))
            {
                result.error = "missing_x";
                return result;
            }

            if (!level.CanAffordSilo)
            {
                result.error = "cannot_afford";
                return result;
            }

            var silo = level.BuySilo(new Fix32(x));
            if (silo == null)
            {
                result.error = "buy_failed";
                return result;
            }

            result.ok = true;
            return result;
        }

        private static ActionResultDto BuyWagon(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x))
            {
                result.error = "missing_x";
                return result;
            }

            if (!level.CanAffordWagon)
            {
                result.error = "cannot_afford";
                return result;
            }

            var wagon = level.BuyWagon(new Fix32(x));
            if (wagon == null)
            {
                result.error = "buy_failed";
                return result;
            }

            result.ok = true;
            return result;
        }

        private static ActionResultDto UpgradeWagon(ActionResultDto result, Level level)
        {
            if (!level.CanAffordWagonUpgrade)
            {
                result.error = "cannot_afford";
                return result;
            }

            var ok = level.BuyWagonUpgrade();
            result.ok = ok;
            if (!ok)
            {
                result.error = "buy_failed";
            }

            return result;
        }

        private static ActionResultDto BuyDowser(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x))
            {
                result.error = "missing_x";
                return result;
            }

            if (!level.CanAffordDowser)
            {
                result.error = "cannot_afford";
                return result;
            }

            var dowser = level.BuyDowser(new Fix32(x));
            if (dowser == null)
            {
                result.error = "buy_failed";
                return result;
            }

            result.ok = true;
            return result;
        }

        private static ActionResultDto BuyMole(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x) || !TryGetFloat(action, "depth", out var depth))
            {
                result.error = "missing_x_or_depth";
                return result;
            }

            if (!level.CanAffordMole)
            {
                result.error = "cannot_afford";
                return result;
            }

            var mole = level.BuyMole(new GamePosition(new Fix32(x), new Fix32(depth)));
            if (mole == null)
            {
                result.error = "buy_failed";
                return result;
            }

            result.ok = true;
            return result;
        }

        private static ActionResultDto BuyPipe(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "fromElbow", out var fromElbow) || fromElbow < 0)
            {
                result.error = "missing_fromElbow";
                return result;
            }

            var data = level.Data;
            if (data?.Elbows == null || fromElbow >= data.Elbows.Count)
            {
                result.error = "invalid_fromElbow";
                return result;
            }

            var elbow = data.Elbows[fromElbow];
            if (elbow == null || elbow.Destroyed || !elbow.Done)
            {
                result.error = "elbow_not_ready";
                return result;
            }

            GamePosition target;
            if (TryGetInt(action, "toWell", out var toWell) && toWell >= 0)
            {
                if (data.Wells == null || toWell >= data.Wells.Count || data.Wells[toWell] == null)
                {
                    result.error = "invalid_toWell";
                    return result;
                }

                var well = data.Wells[toWell];
                // Snap-to-center only when well CENTER fog is clear (edge hit / partial fog is not enough).
                if (!FieldIntel.IsWellCenterFogClear(data.Ground, well))
                {
                    result.error = "need_coords";
                    result.detail = "well center not fog-cleared; pass toX+toDepth (contact/partial reveal only)";
                    return result;
                }

                target = well.Position;
            }
            else if (TryGetFloat(action, "toX", out var toX) && TryGetFloat(action, "toDepth", out var toDepth))
            {
                target = new GamePosition(new Fix32(toX), new Fix32(toDepth));
            }
            else
            {
                result.error = "missing_target";
                result.detail = "need toWell (revealed) or toX+toDepth";
                return result;
            }

            if (!TryDiagnoseBuyPipe(level, elbow, fromElbow, target, out var diagError, out var diagDetail))
            {
                result.error = diagError;
                result.detail = diagDetail;
                return result;
            }

            var pipe = level.BuyPipe(elbow, target);
            if (pipe == null)
            {
                // Diagnosis passed but purchase still failed — keep a non-null reason.
                result.error = "buy_failed";
                result.detail = "level.BuyPipe returned null after preflight";
                return result;
            }

            result.ok = true;
            result.detail = "pipe_index=" + data.Pipes.IndexOf(pipe);
            return result;
        }

        /// <summary>
        /// Mirror Level.CreatePipe_ / BuyPipe_ rejection reasons so agents get actionable errors.
        /// Returns false when the buy would fail.
        /// </summary>
        private static bool TryDiagnoseBuyPipe(
            Level level,
            Elbow startElbow,
            int fromElbow,
            GamePosition target,
            out string error,
            out string detail)
        {
            error = null;
            detail = null;
            var data = level.Data;
            if (startElbow == null || startElbow.Destroyed)
            {
                error = "elbow_not_ready";
                detail = "start elbow missing or destroyed";
                return false;
            }

            if (!level.CanBranchElbow(startElbow))
            {
                error = "branch_limit";
                detail = "fromElbow=" + fromElbow + " already at max branches";
                return false;
            }

            var price = level.PipeBuildPrice(startElbow, target);
            if (data.Money < (Fix64)price)
            {
                error = "cannot_afford";
                detail = "price=" + (float)price + " money=" + (float)(Fix64)data.Money;
                return false;
            }

            var endElbow = level.ElbowAt(target);
            // Elbow.CompanyIndex / RigIndex / RefineryIndex are internal — reflect across assemblies.
            var startCompany = ReflectionUtil.GetPrivatePropertyOrFieldInt(startElbow, "CompanyIndex");
            var startRig = ReflectionUtil.GetPrivatePropertyOrFieldInt(startElbow, "RigIndex");
            var startRefinery = ReflectionUtil.GetPrivatePropertyOrFieldInt(startElbow, "RefineryIndex");
            var fromCompany = startCompany != -1;
            var fromRefinery = startRefinery != -1;
            if (fromCompany && endElbow == null && !level.GetConnectedPipes(startElbow).Any())
            {
                error = "invalid_from_company";
                detail = "cannot start a new pipe from a company elbow with no existing branch";
                return false;
            }

            if (fromRefinery && endElbow == null && !level.GetConnectedPipes(startElbow).Any())
            {
                error = "invalid_from_refinery";
                detail = "cannot start a new pipe from a refinery elbow with no existing branch";
                return false;
            }

            if (endElbow != null)
            {
                if (startElbow == endElbow)
                {
                    error = "target_same_elbow";
                    detail = "toX/toDepth snaps to fromElbow";
                    return false;
                }

                if (!level.CanBranchElbow(endElbow))
                {
                    error = "branch_limit";
                    detail = "target elbow at max branches";
                    return false;
                }

                if (level.ElbowsConnected(startElbow, endElbow))
                {
                    error = "already_connected";
                    detail = "elbows already linked by a pipe";
                    return false;
                }

                var endCompany = ReflectionUtil.GetPrivatePropertyOrFieldInt(endElbow, "CompanyIndex");
                var endRig = ReflectionUtil.GetPrivatePropertyOrFieldInt(endElbow, "RigIndex");
                var endRefinery = ReflectionUtil.GetPrivatePropertyOrFieldInt(endElbow, "RefineryIndex");

                if (startCompany != -1 && endCompany != -1)
                {
                    error = "invalid_link";
                    detail = "company_to_company";
                    return false;
                }

                if ((startCompany != -1 && endRig != -1) ||
                    (startRig != -1 && endCompany != -1) ||
                    (startRig != -1 && endRig != -1) ||
                    (startRefinery != -1 && endRefinery != -1) ||
                    (startCompany != -1 && endRefinery != -1) ||
                    (startRefinery != -1 && endCompany != -1) ||
                    (startRig != -1 && endRefinery != -1) ||
                    (startRefinery != -1 && endRig != -1))
                {
                    error = "invalid_link";
                    detail = "disallowed elbow pair (company/rig/refinery rules)";
                    return false;
                }

                if (level.GetIntersectingPipes(startElbow, endElbow).Any())
                {
                    error = "intersects_pipe";
                    detail = "segment crosses an existing pipe";
                    return false;
                }
            }
            else
            {
                if (level.GetIntersectingPipes(startElbow, target).Any())
                {
                    error = "intersects_pipe";
                    detail = "segment crosses an existing pipe";
                    return false;
                }

                if (!level.InBounds(target) || target.J > data.CurrentGroundHeight)
                {
                    error = "out_of_bounds";
                    detail = "toX=" + (float)target.I + " toDepth=" + (float)target.J;
                    return false;
                }
            }

            return true;
        }

        private static ActionResultDto ToggleElbow(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "elbow", out var elbowIndex) || elbowIndex < 0)
            {
                result.error = "missing_elbow";
                return result;
            }

            var data = level.Data;
            if (data?.Elbows == null || elbowIndex >= data.Elbows.Count)
            {
                result.error = "invalid_elbow";
                return result;
            }

            var elbow = data.Elbows[elbowIndex];
            if (elbow == null)
            {
                result.error = "invalid_elbow";
                return result;
            }

            if (!level.CanAffordElbowToggle && !elbow.Closed)
            {
                // Opening a closed wrap may refund; closing needs money.
                result.error = "cannot_afford";
                return result;
            }

            var ok = level.ToggleElbow(elbow);
            result.ok = ok;
            if (!ok)
            {
                result.error = "toggle_failed";
            }
            else
            {
                result.detail = "closed=" + elbow.Closed;
            }

            return result;
        }

        /// <summary>
        /// Thicken / upgrade a finished pipe by one tier (Level.UpgradePipe).
        /// </summary>
        private static ActionResultDto UpgradePipe(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "pipe", out var pipeIndex) || pipeIndex < 0)
            {
                result.error = "missing_pipe";
                return result;
            }

            var data = level.Data;
            if (data?.Pipes == null || pipeIndex >= data.Pipes.Count)
            {
                result.error = "invalid_pipe";
                return result;
            }

            var pipe = data.Pipes[pipeIndex];
            if (pipe == null || pipe.Destroyed)
            {
                result.error = "invalid_pipe";
                return result;
            }

            if (!pipe.Done)
            {
                result.error = "not_done";
                return result;
            }

            if (pipe.Upgrading)
            {
                result.error = "already_upgrading";
                return result;
            }

            if (level.PipeIsMaxTier(pipe))
            {
                result.error = "max_tier";
                return result;
            }

            if (!level.CanAffordPipeUpgrade(pipe))
            {
                result.error = "cannot_afford";
                result.detail = "price=" + (float)level.PipeUpgradePrice(pipe);
                return result;
            }

            var tierBefore = pipe.Tier;
            var ok = level.UpgradePipe(pipe);
            result.ok = ok;
            if (!ok)
            {
                result.error = "upgrade_failed";
            }
            else
            {
                result.detail = "pipe=" + pipeIndex + ";tier=" + tierBefore + "->upgrading";
            }

            return result;
        }

        /// <summary>
        /// Assign wagons to sell at a company (0=left, 1=right).
        /// delta +1 → More; delta -1 → Less. Optional count (default 1, max 16).
        /// </summary>
        private static ActionResultDto AssignWagonCompany(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "company", out var companyIndex))
            {
                result.error = "missing_company";
                return result;
            }

            if (!TryGetInt(action, "delta", out var delta))
            {
                result.error = "missing_delta";
                return result;
            }

            if (delta != 1 && delta != -1)
            {
                result.error = "invalid_delta";
                result.detail = "delta must be +1 or -1";
                return result;
            }

            var count = 1;
            if (TryGetInt(action, "count", out var requestedCount))
            {
                count = requestedCount;
            }

            if (count < 1 || count > 16)
            {
                result.error = "invalid_count";
                result.detail = "count must be 1..16";
                return result;
            }

            var data = level.Data;
            if (data?.Companies == null || companyIndex < 0 || companyIndex >= data.Companies.Count)
            {
                result.error = "invalid_company";
                return result;
            }

            var company = data.Companies[companyIndex];
            if (company == null)
            {
                result.error = "invalid_company";
                return result;
            }

            var wagonAction = delta > 0
                ? Level.WagonCompanyAction.More
                : Level.WagonCompanyAction.Less;

            var before = level.WagonsOperating(company);
            var applied = 0;
            for (var i = 0; i < count; i++)
            {
                if (!level.CanAssignWagon(company, wagonAction))
                {
                    break;
                }

                level.SetWagonCompanyTask(company, wagonAction);
                applied++;
            }

            var after = level.WagonsOperating(company);
            if (applied == 0)
            {
                result.error = "cannot_assign";
                result.detail = "company=" + companyIndex + ";wagons=" + before;
                return result;
            }

            result.ok = true;
            result.detail = "company=" + companyIndex + ";wagons=" + before + "->" + after + ";applied=" + applied;
            return result;
        }

        /// <summary>
        /// Place a sonic scanner at (x, depth) with charge stillTime (game units; grows radius).
        /// </summary>
        private static ActionResultDto BuyScanner(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetFloat(action, "x", out var x) || !TryGetFloat(action, "depth", out var depth))
            {
                result.error = "missing_x_or_depth";
                return result;
            }

            var stillTime = 0f;
            if (TryGetFloat(action, "stillTime", out var st))
            {
                stillTime = st;
            }

            if (stillTime < 0f)
            {
                result.error = "invalid_stillTime";
                return result;
            }

            var pos = new GamePosition(new Fix32(x), new Fix32(depth));
            var cost = level.ScannerTimeCost(new Fix32(stillTime));
            if (level.Data.Money < cost)
            {
                result.error = "cannot_afford";
                result.detail = "cost=" + (float)cost;
                return result;
            }

            var ok = level.BuyScanner(pos, new Fix32(stillTime));
            result.ok = ok;
            if (!ok)
            {
                result.error = "buy_failed";
            }
            else
            {
                var radius = (float)level.ScannerTimeRadius(new Fix32(stillTime));
                result.detail = "radius=" + radius + ";cost=" + (float)cost;
            }

            return result;
        }

        /// <summary>
        /// Buy rock-drill upgrade on a rig (Level.UpgradeRigDrill). Soft rock can then be drilled through.
        /// </summary>
        private static ActionResultDto UpgradeDrill(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "rig", out var rigIndex) || rigIndex < 0)
            {
                result.error = "missing_rig";
                return result;
            }

            var data = level.Data;
            if (data?.Rigs == null || rigIndex >= data.Rigs.Count)
            {
                result.error = "invalid_rig";
                return result;
            }

            var rig = data.Rigs[rigIndex];
            if (rig == null || rig.Elbow == null)
            {
                result.error = "invalid_rig";
                return result;
            }

            if (!level.RigDrillUpgradeUnlocked)
            {
                result.error = "unavailable";
                return result;
            }

            if (rig.Elbow.HasDrill)
            {
                result.error = "already_upgraded";
                return result;
            }

            if (!level.CanAffordRigDrillUpgrade)
            {
                result.error = "cannot_afford";
                result.detail = "price=" + (float)level.RigDrillUpgradePrice;
                return result;
            }

            var ok = level.UpgradeRigDrill(rig);
            result.ok = ok;
            if (!ok)
            {
                result.error = "upgrade_failed";
            }
            else
            {
                result.detail =
                    "rig=" + rigIndex +
                    ";hasDrill=true;price=" + (float)level.RigDrillUpgradePrice;
            }

            return result;
        }

        /// <summary>
        /// Increase pump speed tier on a rig (Level.UpgradeRigSpeed).
        /// </summary>
        private static ActionResultDto UpgradeRigSpeed(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "rig", out var rigIndex) || rigIndex < 0)
            {
                result.error = "missing_rig";
                return result;
            }

            var data = level.Data;
            if (data?.Rigs == null || rigIndex >= data.Rigs.Count)
            {
                result.error = "invalid_rig";
                return result;
            }

            var rig = data.Rigs[rigIndex];
            if (rig == null || rig.Elbow == null)
            {
                result.error = "invalid_rig";
                return result;
            }

            if (level.RigIsMaxSpeedTier(rig))
            {
                result.error = "max_tier";
                return result;
            }

            if (!level.CanAffordRigSpeedUpgrade(rig))
            {
                result.error = "cannot_afford";
                result.detail = "price=" + (float)level.GetRigSpeedUpgradePrice(rig);
                return result;
            }

            var tierBefore = rig.Elbow.SpeedTier;
            var price = (float)level.GetRigSpeedUpgradePrice(rig);
            var ok = level.UpgradeRigSpeed(rig);
            result.ok = ok;
            if (!ok)
            {
                result.error = "upgrade_failed";
            }
            else
            {
                result.detail =
                    "rig=" + rigIndex +
                    ";speedTier=" + tierBefore + "->" + rig.Elbow.SpeedTier +
                    ";price=" + price;
            }

            return result;
        }

        /// <summary>
        /// Increase silo storage tier (Level.UpgradeSilo).
        /// </summary>
        private static ActionResultDto UpgradeSilo(ActionResultDto result, Level level, JObject action)
        {
            if (!TryGetInt(action, "silo", out var siloIndex) || siloIndex < 0)
            {
                result.error = "missing_silo";
                return result;
            }

            var data = level.Data;
            if (data?.Silos == null || siloIndex >= data.Silos.Count)
            {
                result.error = "invalid_silo";
                return result;
            }

            var silo = data.Silos[siloIndex];
            if (silo == null)
            {
                result.error = "invalid_silo";
                return result;
            }

            if (level.SiloIsMaxTier(silo))
            {
                result.error = "max_tier";
                return result;
            }

            if (!level.CanAffordSiloUpgrade(silo))
            {
                result.error = "cannot_afford";
                result.detail = "price=" + (float)level.GetSiloUpgradePrice(silo);
                return result;
            }

            var tierBefore = silo.Tier;
            var price = (float)level.GetSiloUpgradePrice(silo);
            var ok = level.UpgradeSilo(silo);
            result.ok = ok;
            if (!ok)
            {
                result.error = "upgrade_failed";
            }
            else
            {
                result.detail =
                    "silo=" + siloIndex +
                    ";tier=" + tierBefore + "->" + silo.Tier +
                    ";price=" + price;
            }

            return result;
        }

        private static ActionResultDto TakeLoan(ActionResultDto result, Level level, JObject action)
        {
            if (!level.CanLoan())
            {
                result.error = "cannot_loan";
                result.detail = "at_max_loans";
                return result;
            }

            var count = 1;
            if (TryGetInt(action, "count", out var requestedCount))
            {
                count = requestedCount;
            }

            if (count < 1)
            {
                result.error = "invalid_count";
                result.detail = "count must be >= 1";
                return result;
            }

            var unit = (float)level.Config.LoanUnitAmount;
            var debt = (float)(Fix64)level.Data.Debt;
            var unitsTaken = unit > 0f ? (int)(debt / unit + 0.0001f) : 0;
            var remaining = 100 - unitsTaken;
            if (remaining < 1)
            {
                result.error = "cannot_loan";
                result.detail = "at_max_loans";
                return result;
            }

            if (count > remaining)
            {
                count = remaining;
            }

            var taken = 0;
            for (var i = 0; i < count; i++)
            {
                if (!level.CanLoan())
                {
                    break;
                }

                level.TakeLoan();
                taken++;
            }

            if (taken <= 0)
            {
                result.error = "cannot_loan";
                return result;
            }

            result.ok = true;
            result.detail =
                "units=" + taken +
                ";money=" + (float)(Fix64)level.Data.Money +
                ";debt=" + (float)(Fix64)level.Data.Debt +
                ";rate=" + (float)level.CurrentLoanInterestRate;
            return result;
        }

        private static bool IsLevelEndedScreen()
        {
            try
            {
                var excerpt = LevelExcerpt.instance != null
                    ? LevelExcerpt.instance
                    : UnityEngine.Object.FindObjectOfType<LevelExcerpt>();
                if (excerpt != null)
                {
                    return true;
                }
            }
            catch
            {
                // ignore
            }

            return false;
        }

        private static bool TryGetFloat(JObject action, string key, out float value)
        {
            value = 0f;
            var token = action?[key];
            if (token == null || token.Type == JTokenType.Null)
            {
                return false;
            }

            try
            {
                value = token.Value<float>();
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool TryGetInt(JObject action, string key, out int value)
        {
            value = -1;
            var token = action?[key];
            if (token == null || token.Type == JTokenType.Null)
            {
                return false;
            }

            try
            {
                value = token.Value<int>();
                return true;
            }
            catch
            {
                return false;
            }
        }
    }
}
