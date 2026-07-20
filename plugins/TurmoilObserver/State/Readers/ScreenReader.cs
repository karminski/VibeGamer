using System.Linq;
using Turmoil.Campaign;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class ScreenReader
    {
        internal static void Apply(GameState state)
        {
            var scene = SceneManager.GetActiveScene();
            var sceneName = scene.IsValid() ? scene.name : "invalid";

            state.raw["scene"] = sceneName;
            state.raw["sceneSwitcher_isCampaign"] = SceneSwitcher.IsCampaign;
            state.raw["sceneSwitcher_isChallenge"] = SceneSwitcher.IsChallenge;
            state.raw["sceneSwitcher_isMultiplayer"] = SceneSwitcher.IsMultiplayer;
            state.raw["sceneSwitcher_deepMode"] = SceneSwitcher.DeepMode;

            switch (sceneName)
            {
                case "StartupScene":
                    state.screen.id = "Startup";
                    state.screen.name = "Startup";
                    state.screen.phase = "Loading";
                    state.raw["error"] = "no_run_session";
                    break;
                case "MainMenuScene":
                    ApplyMainMenu(state);
                    break;
                case "TownScene":
                    state.screen.id = "Town";
                    state.screen.name = "Main Street";
                    state.screen.phase = SceneSwitcher.IsCampaign ? "CampaignTown" : "Town";
                    break;
                case "LevelScene":
                    state.screen.id = "OilField";
                    state.screen.name = "Oil Field";
                    state.screen.phase = SceneSwitcher.DeepMode ? "DeepMode" : "Playing";
                    break;
                case "LevelExcerpt":
                    state.screen.id = "LevelExcerpt";
                    state.screen.name = "Level Excerpt";
                    state.screen.phase = "Excerpt";
                    ExcerptReader.ApplyScreenDetails(state);
                    break;
                default:
                    state.screen.id = sceneName;
                    state.screen.name = sceneName;
                    state.screen.phase = "Unknown";
                    break;
            }

            var menuListener = UnityEngine.Object.FindObjectOfType<MenuListener>();
            if (menuListener != null && menuListener.AnyMenuOpen)
            {
                var open = menuListener.registeredMenus
                    .Where(t => t != null && t.gameObject.activeInHierarchy)
                    .Select(t => t.name)
                    .ToList();
                if (open.Count > 0)
                {
                    state.screen.phase = "MenuOverlay";
                    state.raw["openMenus"] = string.Join(",", open);
                }
            }

            if (CampaignManager.CampaignSave == null || CampaignManager.CampaignData == null)
            {
                if (state.screen.id == "MainMenu"
                    || state.screen.id == "SingleGameMenu"
                    || state.screen.id == "ChallengeMenu"
                    || state.screen.id == "MultiplayerMenu"
                    || state.screen.phase == "Menu"
                    || state.screen.phase == "Loading")
                {
                    state.raw["error"] = "no_run_session";
                }
            }
        }

        internal static void ApplyMainMenu(GameState state)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            if (mainMenu == null)
            {
                state.screen.id = "MainMenu";
                state.screen.name = "Main Menu";
                state.screen.phase = "Menu";
                return;
            }

            if (UiActive.IsActive(mainMenu.singleGameMenu))
            {
                state.screen.id = "SingleGameMenu";
                state.screen.name = "Single Player";
                state.screen.phase = "SelectAreaOrSeed";
                state.raw["overlay"] = "singleGameMenu";
                return;
            }

            if (UiActive.IsActive(mainMenu.challengeMenu))
            {
                state.screen.id = "ChallengeMenu";
                state.screen.name = "Challenge";
                state.screen.phase = "MenuOverlay";
                state.raw["overlay"] = "challengeMenu";
                return;
            }

            if (UiActive.IsActive(mainMenu.multiplayerMenu))
            {
                state.screen.id = "MultiplayerMenu";
                state.screen.name = "Multiplayer";
                state.screen.phase = "MenuOverlay";
                state.raw["overlay"] = "multiplayerMenu";
                return;
            }

            if (UiActive.IsActive(mainMenu.leaderBoardMenu))
            {
                state.screen.id = "LeaderBoardMenu";
                state.screen.name = "Leaderboard";
                state.screen.phase = "MenuOverlay";
                state.raw["overlay"] = "leaderBoardMenu";
                return;
            }

            if (UiActive.IsActive(mainMenu.chooseDifficultyMenu))
            {
                state.screen.id = "ChooseDifficulty";
                state.screen.name = "Choose Difficulty";
                state.screen.phase = "MenuOverlay";
                state.raw["overlay"] = "chooseDifficultyMenu";
                return;
            }

            state.screen.id = "MainMenu";
            state.screen.name = "Main Menu";
            state.screen.phase = "Menu";
        }
    }
}
