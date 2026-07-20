using System.Collections.Generic;
using System.Linq;
using Turmoil;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class LevelHudBuilder
    {
        internal static Dictionary<string, object> BuildInteraction(LevelScript levelScript, Level level)
        {
            var ctx = new Dictionary<string, object>();
            var hud = levelScript.activeHudRoot;
            GhostPlacement ghost = null;
            if (hud != null)
            {
                ghost = hud.ghostPlacement;
            }

            if (ghost == null)
            {
                ghost = UnityEngine.Object.FindObjectOfType<GhostPlacement>();
            }

            var placementActive = ghost != null && ghost.gameObject.activeInHierarchy;
            ctx["placementActive"] = placementActive;
            if (ghost != null)
            {
                var world = ghost.transform.position;
                var gamePos = world.ToGamePositionGeneral();
                var placement = new Dictionary<string, object>
                {
                    ["active"] = placementActive,
                    ["worldX"] = world.x,
                    ["worldY"] = world.y,
                    ["x"] = (float)gamePos.I,
                    ["depth"] = (float)gamePos.J,
                    ["price"] = ghost.currentPrice,
                    ["canBuy"] = ghost.CanBuyItem,
                    ["canPlace"] = ghost.CanPlaceItem,
                    ["obstructed"] = ghost.IsObstructed,
                    ["snapMode"] = ghost.SnapMode.ToString(),
                    ["buttonType"] = ghost.selectedButtonType != null ? ghost.selectedButtonType.Name : null
                };

                if (placementActive || ghost.selectedButtonType != null)
                {
                    var estimate = FieldIntel.EstimatePipeToPoint(level, gamePos);
                    if (estimate != null)
                    {
                        placement["pipeEstimate"] = estimate;
                    }
                }

                ctx["placement"] = placement;
            }

            var buyButtons = UnityEngine.Object.FindObjectsOfType<BuyButton>();
            var tools = new List<Dictionary<string, object>>();
            if (buyButtons != null)
            {
                foreach (var btn in buyButtons)
                {
                    if (btn == null || !btn.isActiveAndEnabled)
                    {
                        continue;
                    }

                    tools.Add(new Dictionary<string, object>
                    {
                        ["type"] = btn.GetType().Name,
                        ["placementMode"] = btn.isPlacementModeActive,
                        ["interactable"] = btn.isInteractable,
                        ["canAfford"] = btn.CanAfford,
                        ["price"] = btn.Price,
                        ["reachedCapacity"] = btn.reachedCapacity,
                        ["nonRemaining"] = btn.nonRemaining
                    });
                }
            }

            ctx["buyButtons"] = tools;
            ctx["activeTool"] = tools.FirstOrDefault(t => t.ContainsKey("placementMode") && (bool)t["placementMode"]);

            if (hud != null && hud.zoomedInView != null)
            {
                ctx["scopeActive"] = hud.zoomedInView.IsScopeActive;
            }

            var menuListener = hud != null ? hud.menuListener : null;
            if (menuListener == null)
            {
                menuListener = UnityEngine.Object.FindObjectOfType<MenuListener>();
            }

            if (menuListener != null)
            {
                ctx["anyMenuOpen"] = menuListener.AnyMenuOpen;
                if (menuListener.registeredMenus != null)
                {
                    ctx["openMenus"] = menuListener.registeredMenus
                        .Where(t => t != null && t.gameObject.activeInHierarchy)
                        .Select(t => t.name)
                        .ToList();
                }
            }

            ctx["levelHalfWidth"] = (float)level.Config.LevelHalfWidth;
            ctx["levelHeight"] = (float)level.Config.LevelHeight;
            ctx["worldScale"] = TurmoilHelper.WorldScale;
            return ctx;
        }

        internal static Dictionary<string, object> BuildPrices(Level level)
        {
            var cfg = level.Config;
            var prices = new Dictionary<string, object>
            {
                ["rig"] = (float)cfg.RigPrice,
                ["rigDrillUpgrade"] = (float)cfg.RigDrillPrice,
                ["refinery"] = (float)cfg.RefineryPrice,
                ["elbow"] = (float)cfg.ElbowPrice,
                ["elbowWrap"] = (float)cfg.ElbowWrapPrice,
                ["wagon"] = (float)cfg.WagonPrice,
                ["dowser"] = (float)cfg.DowserPrice,
                ["mole"] = (float)cfg.MolePrice,
                ["dynamite"] = (float)cfg.DynamitePrice,
                ["superSilo"] = (float)cfg.SuperSiloPrice,
                ["siloConversion"] = (float)cfg.SiloConversionPrice,
                ["scannerBase"] = (float)cfg.ScannerBasePrice,
                ["scannerRadius"] = (float)cfg.ScannerRadiusPrice,
                ["loanUnit"] = (float)cfg.LoanUnitAmount,
                ["loanMonthlyInterest"] = (float)cfg.LoanMonthlyInterest,
                ["canAfford"] = new Dictionary<string, object>
                {
                    ["wagon"] = AffordIfPriced(cfg.WagonPrice, level.CanAffordWagon),
                    ["wagonUpgrade"] = AffordIfPriced(level.WagonUpgradePrice, level.CanAffordWagonUpgrade),
                    ["silo"] = AffordIfPriced(
                        cfg.SiloPrice != null && cfg.SiloPrice.Length > 0 ? cfg.SiloPrice[0] : Fix32.Zero,
                        level.CanAffordSilo),
                    ["superSilo"] = AffordIfPriced(cfg.SuperSiloPrice, level.CanAffordSuperSilo),
                    ["refinery"] = AffordIfPriced(cfg.RefineryPrice, level.CanAffordRefinery),
                    ["drillUpgrade"] = AffordIfPriced(cfg.RigDrillPrice, level.CanAffordRigDrillUpgrade),
                    ["dynamite"] = level.CanAffordDynamite,
                    ["dowser"] = AffordIfPriced(cfg.DowserPrice, level.CanAffordDowser),
                    ["mole"] = AffordIfPriced(cfg.MolePrice, level.CanAffordMole),
                    ["elbowWrap"] = AffordIfPriced(cfg.ElbowWrapPrice, level.CanAffordElbowToggle)
                }
            };

            if (cfg.SiloPrice != null)
            {
                prices["siloTiers"] = cfg.SiloPrice.Select(p => (float)p).ToList();
            }

            if (cfg.WagonUpgradePrice != null)
            {
                prices["wagonUpgradeTiers"] = cfg.WagonUpgradePrice.Select(p => (float)p).ToList();
            }

            if (cfg.PipeUnitPrice != null)
            {
                prices["pipeUnitTiers"] = cfg.PipeUnitPrice.Select(p => (float)p).ToList();
            }

            if (cfg.RigSpeedPrice != null)
            {
                prices["rigSpeedTiers"] = cfg.RigSpeedPrice.Select(p => (float)p).ToList();
            }

            prices["wagonUpgradeCurrent"] = (float)level.WagonUpgradePrice;
            return prices;
        }

        internal static Dictionary<string, object> BuildControl(LevelScript levelScript)
        {
            return new Dictionary<string, object>
            {
                ["paused"] = TimeManager.IsGamePaused,
                ["timeScale"] = Time.timeScale,
                ["tickMultiplier"] = levelScript.tickMultiplier,
                ["isReplay"] = levelScript.IsReplay,
                ["tutorial"] = new Dictionary<string, object>
                {
                    ["blockWagonInput"] = LevelTutorialManager.blockWagonInput,
                    ["blockPipeBuilding"] = LevelTutorialManager.blockPipeBuilding,
                    ["blockElbowWrap"] = LevelTutorialManager.blockElbowWrap
                },
                ["inputBlockerActive"] = levelScript.inputBlocker != null && levelScript.inputBlocker.activeInHierarchy
            };
        }

        internal static bool AffordIfPriced(Fix32 price, bool canAfford)
        {
            if (price < Fix32.Zero)
            {
                return false;
            }

            return canAfford;
        }
    }
}
