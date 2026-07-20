using System.Collections.Generic;
using System.Linq;
using Turmoil;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class ActionCandidateReader
    {
        internal static void Apply(GameState state)
        {
            state.actions = new List<ActionInfo>();

            var menuListener = UnityEngine.Object.FindObjectOfType<MenuListener>();
            if (menuListener != null && menuListener.registeredMenus != null)
            {
                foreach (var menu in menuListener.registeredMenus)
                {
                    if (menu == null)
                    {
                        continue;
                    }

                    var active = menu.gameObject.activeInHierarchy;
                    state.actions.Add(new ActionInfo
                    {
                        id = "menu:" + menu.name,
                        label = menu.name,
                        enabled = active,
                        reason = active ? null : "closed"
                    });
                }
            }

            var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
            if (levelScript != null && levelScript.level != null)
            {
                var level = levelScript.level;
                AddAffordAction(state, "buy_wagon", "Buy Wagon", level.CanAffordWagon, "cannot_afford");
                AddAffordAction(state, "upgrade_wagon", "Upgrade Wagon", level.CanAffordWagonUpgrade, "cannot_afford");
                AddAffordAction(state, "buy_silo", "Buy Silo", level.CanAffordSilo, "cannot_afford");
                AddAffordAction(state, "buy_refinery", "Buy Refinery", level.CanAffordRefinery, "cannot_afford");
                AddUpgradeDrillActions(state, level);
                AddUpgradeRigSpeedActions(state, level);
                AddUpgradeSiloActions(state, level);
                AddAffordAction(state, "use_dynamite", "Use Dynamite", level.CanAffordDynamite, "no_dynamite");
                AddAffordAction(state, "buy_dowser", "Buy Dowser", level.CanAffordDowser, "cannot_afford");
                AddAffordAction(state, "buy_mole", "Buy Mole", level.CanAffordMole, "cannot_afford");
                // Base-radius scanner (stillTime=0); actual cost grows with stillTime.
                {
                    var canScanner = level.Data.Money >= level.ScannerTimeCost(Fix32.Zero);
                    AddAffordAction(state, "buy_scanner", "Buy Scanner", canScanner, "cannot_afford");
                }
                // Valve close/open on elbows (Level.ToggleElbow); op name remains toggle_elbow.
                AddAffordAction(
                    state,
                    "toggle_elbow",
                    "Toggle Elbow Valve (close/open)",
                    level.ElbowToggleAvailable && level.CanAffordElbowToggle,
                    level.ElbowToggleAvailable ? "cannot_afford" : "unavailable");
                AddAffordAction(state, "take_loan", "Take Loan", level.CanLoan(), "cannot_loan");
                AddUpgradePipeActions(state, level);
                AddAssignWagonCompanyActions(state, level);
                state.actions.Add(new ActionInfo
                {
                    id = "abandon_level",
                    label = "Abandon Level (quit to menu)",
                    enabled = true
                });
            }

            var mainStreet = UnityEngine.Object.FindObjectOfType<MainStreet>();
            if (mainStreet != null && state.screen.id == "Town")
            {
                state.actions.Add(new ActionInfo
                {
                    id = "town_hub",
                    label = "Main Street Hub",
                    enabled = true
                });
            }

            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            if (mainMenu == null)
            {
                if (state.screen.id == "LevelExcerpt")
                {
                    ExcerptReader.ReadActions(state);
                }

                return;
            }

            if (state.screen.id == "SingleGameMenu" && mainMenu.singleGameMenu != null)
            {
                SingleGameReader.ReadActions(state, mainMenu.singleGameMenu);
                return;
            }

            if (state.screen.id == "LevelExcerpt")
            {
                ExcerptReader.ReadActions(state);
                return;
            }

            // Any MainMenuScene overlay can be dismissed.
            if (state.screen.id == "ChallengeMenu"
                || state.screen.id == "MultiplayerMenu"
                || state.screen.id == "LeaderBoardMenu"
                || state.screen.id == "ChooseDifficulty")
            {
                AddGoAction(state, "close_overlay", "Close Overlay", true);
                return;
            }

            if (state.screen.id == "MainMenu")
            {
                var resumeOpen = mainMenu.resumeLevelProgressPopup != null
                    && mainMenu.resumeLevelProgressPopup.activeInHierarchy;
                if (resumeOpen)
                {
                    AddGoAction(state, "cancel_resume", "Cancel Resume (new game)", true);
                    AddGoAction(state, "close_overlay", "Close Resume Popup", true);
                }

                AddGoAction(state, "open_single_player", "Single Player", mainMenu.singleGameMenu != null);
                AddGoAction(state, "open_challenge", "Challenge", mainMenu.challengeMenu != null);
                AddGoAction(state, "open_multiplayer", "Multiplayer", mainMenu.multiplayerMenu != null);
            }
        }

        internal static void AddAffordAction(GameState state, string id, string label, bool canAfford, string denyReason)
        {
            state.actions.Add(new ActionInfo
            {
                id = id,
                label = label,
                enabled = canAfford,
                reason = canAfford ? null : denyReason
            });
        }

        internal static void AddGoAction(GameState state, string id, string label, bool available)
        {
            state.actions.Add(new ActionInfo
            {
                id = id,
                label = label,
                enabled = available,
                reason = available ? null : "missing_ui"
            });
        }

        /// <summary>
        /// Candidates for upgrade_drill on rigs that do not yet have rock drill (up to 8).
        /// </summary>
        private static void AddUpgradeDrillActions(GameState state, Level level)
        {
            var rigs = level.Data?.Rigs;
            if (rigs == null || !level.RigDrillUpgradeUnlocked)
            {
                return;
            }

            var listed = 0;
            for (var i = 0; i < rigs.Count && listed < 8; i++)
            {
                var rig = rigs[i];
                if (rig == null || !level.RigDrillUpgradeAvailable(rig))
                {
                    continue;
                }

                var canAfford = level.CanAffordRigDrillUpgrade;
                state.actions.Add(new ActionInfo
                {
                    id = "upgrade_drill_" + i,
                    label = "Upgrade Drill on Rig " + i + " (drill soft rock)",
                    enabled = canAfford,
                    reason = canAfford ? null : "cannot_afford"
                });
                listed++;
            }
        }

        /// <summary>
        /// Candidates for upgrade_rig_speed on non-max-tier rigs (up to 8).
        /// </summary>
        private static void AddUpgradeRigSpeedActions(GameState state, Level level)
        {
            var rigs = level.Data?.Rigs;
            if (rigs == null)
            {
                return;
            }

            var listed = 0;
            for (var i = 0; i < rigs.Count && listed < 8; i++)
            {
                var rig = rigs[i];
                if (rig?.Elbow == null || level.RigIsMaxSpeedTier(rig))
                {
                    continue;
                }

                var canAfford = level.CanAffordRigSpeedUpgrade(rig);
                state.actions.Add(new ActionInfo
                {
                    id = "upgrade_rig_speed_" + i,
                    label = "Upgrade Rig " + i + " Speed (tier " + rig.Elbow.SpeedTier + ")",
                    enabled = canAfford,
                    reason = canAfford ? null : "cannot_afford"
                });
                listed++;
            }
        }

        /// <summary>
        /// Candidates for upgrade_silo on non-max-tier silos (up to 8).
        /// </summary>
        private static void AddUpgradeSiloActions(GameState state, Level level)
        {
            var silos = level.Data?.Silos;
            if (silos == null)
            {
                return;
            }

            var listed = 0;
            for (var i = 0; i < silos.Count && listed < 8; i++)
            {
                var silo = silos[i];
                if (silo == null || level.SiloIsMaxTier(silo))
                {
                    continue;
                }

                var canAfford = level.CanAffordSiloUpgrade(silo);
                state.actions.Add(new ActionInfo
                {
                    id = "upgrade_silo_" + i,
                    label = "Upgrade Silo " + i + " (tier " + silo.Tier + ")",
                    enabled = canAfford,
                    reason = canAfford ? null : "cannot_afford"
                });
                listed++;
            }
        }

        /// <summary>
        /// Candidates for upgrade_pipe on finished, non-max-tier pipes (up to 8).
        /// </summary>
        private static void AddUpgradePipeActions(GameState state, Level level)
        {
            var pipes = level.Data?.Pipes;
            if (pipes == null)
            {
                return;
            }

            var listed = 0;
            for (var i = 0; i < pipes.Count && listed < 8; i++)
            {
                var pipe = pipes[i];
                if (pipe == null || pipe.Destroyed || !pipe.Done || pipe.Upgrading || level.PipeIsMaxTier(pipe))
                {
                    continue;
                }

                var canAfford = level.CanAffordPipeUpgrade(pipe);
                state.actions.Add(new ActionInfo
                {
                    id = "upgrade_pipe_" + i,
                    label = "Upgrade Pipe " + i + " (thicken)",
                    enabled = canAfford,
                    reason = canAfford ? null : "cannot_afford"
                });
                listed++;
            }
        }

        /// <summary>
        /// Candidates for assign_wagon_company (company 0=left, 1=right).
        /// enabled when More can be assigned (sell more to that company).
        /// </summary>
        private static void AddAssignWagonCompanyActions(GameState state, Level level)
        {
            var companies = level.Data?.Companies;
            if (companies == null)
            {
                return;
            }

            for (var i = 0; i < companies.Count && i < 2; i++)
            {
                var company = companies[i];
                if (company == null)
                {
                    continue;
                }

                var side = i == 0 ? "left" : "right";
                var canMore = level.CanAssignWagon(company, Level.WagonCompanyAction.More);
                state.actions.Add(new ActionInfo
                {
                    id = "assign_wagon_company_" + side,
                    label = "Assign Wagon → " + side + " company",
                    enabled = canMore,
                    reason = canMore ? null : "cannot_assign"
                });
            }
        }
    }
}
