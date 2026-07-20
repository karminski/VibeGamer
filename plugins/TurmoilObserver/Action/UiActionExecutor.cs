using System;
using System.Globalization;
using System.Linq;
using Newtonsoft.Json.Linq;
using Turmoil;
using UnityEngine;
using VibeGamer.Turmoil.Observer.Hud;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Action
{
    /// <summary>
    /// Menu / excerpt UI actions (no Level required). Runs on Unity main thread.
    /// </summary>
    internal static class UiActionExecutor
    {
        /// <summary>
        /// Try to execute a UI op. Returns null if op is not a known UI action.
        /// </summary>
        internal static ActionResultDto TryExecute(ActionResultDto result, string op, JObject action)
        {
            if (string.IsNullOrEmpty(op))
            {
                return null;
            }

            if (op.StartsWith("select_area:", StringComparison.Ordinal))
            {
                var indexText = op.Substring("select_area:".Length);
                if (!int.TryParse(indexText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var seedIndex))
                {
                    result.error = "invalid_select_area";
                    return result;
                }

                return SelectArea(result, seedIndex);
            }

            if (op.StartsWith("seed_digit:", StringComparison.Ordinal))
            {
                var digitText = op.Substring("seed_digit:".Length);
                if (!int.TryParse(digitText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var digit)
                    || digit < 0 || digit > 9)
                {
                    result.error = "invalid_seed_digit";
                    return result;
                }

                return SeedDigit(result, digit);
            }

            switch (op)
            {
                case "open_single_player":
                    return OpenSinglePlayer(result);
                case "cancel_resume":
                    return CancelResume(result);
                case "randomize_seed":
                    return RandomizeSeed(result);
                case "set_seed":
                    return SetSeed(result, action);
                case "clear_seed":
                    return ClearSeed(result);
                case "seed_digit":
                    if (!TryGetInt(action, "digit", out var d) || d < 0 || d > 9)
                    {
                        result.error = "missing_digit";
                        return result;
                    }

                    return SeedDigit(result, d);
                case "start_single_game":
                    return StartSingleGame(result);
                case "select_area":
                    if (!TryGetInt(action, "seedIndex", out var areaIndex))
                    {
                        result.error = "missing_seedIndex";
                        return result;
                    }

                    return SelectArea(result, areaIndex);
                case "close_overlay":
                    return CloseOverlay(result);
                case "continue":
                    return ContinueExcerpt(result);
                case "abandon_level":
                case "quit_to_menu":
                    return AbandonLevel(result);
                default:
                    return null;
            }
        }

        private static ActionResultDto OpenSinglePlayer(ActionResultDto result)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            if (mainMenu == null)
            {
                result.error = "no_main_menu";
                return result;
            }

            mainMenu.OnClickSingleGame();
            result.ok = true;
            if (mainMenu.resumeLevelProgressPopup != null && mainMenu.resumeLevelProgressPopup.activeInHierarchy)
            {
                result.detail = "resume_popup";
            }
            else
            {
                result.detail = "single_game_menu";
            }

            return result;
        }

        private static ActionResultDto CancelResume(ActionResultDto result)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            if (mainMenu == null)
            {
                result.error = "no_main_menu";
                return result;
            }

            mainMenu.CancelSingleGameProgress();
            result.ok = true;
            return result;
        }

        private static ActionResultDto RandomizeSeed(ActionResultDto result)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            try
            {
                // Prefer public GenerateRandomSeed(true): picks an available area + last digit.
                // Avoid private RandomizeSeed invoke (was throwing / leaving no panel selected).
                var seedText = menu.GenerateRandomSeed(true);
                seedText = SingleGameReader.SanitizeSeed(seedText ?? string.Empty);
                if (string.IsNullOrEmpty(seedText))
                {
                    result.error = "randomize_empty";
                    return result;
                }

                if (!ulong.TryParse(seedText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var seedValue))
                {
                    result.error = "invalid_seed";
                    result.detail = seedText;
                    return result;
                }

                if (!ReflectionUtil.SetProperty(menu, "SeedText", seedText))
                {
                    // Fallback: type digits if SeedText property unavailable
                    ReflectionUtil.SetPrivateField(menu, "seed", seedValue);
                }
                else
                {
                    ReflectionUtil.SetPrivateField(menu, "seed", seedValue);
                }

                var lastDigit = seedText[seedText.Length - 1] - '0';
                var panel = menu.GetPanelFromSeed(lastDigit);
                if (panel != null && panel.IsAvailable)
                {
                    menu.SelectLandPanel(panel);
                }
                else if (menu.landPanels != null)
                {
                    var available = menu.landPanels.Find(p => p != null && p.IsAvailable);
                    if (available != null)
                    {
                        menu.SelectLandPanel(available);
                    }
                }

                ReflectionUtil.TryInvokeMethod(menu, "RefreshLandPanelSliders", out _);
                SeedIdentity.Capture(
                    SingleGameReader.ReadSeedText(menu),
                    ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength"));
                result.ok = true;
                result.detail = "seed=" + SingleGameReader.SanitizeSeed(SingleGameReader.ReadSeedText(menu));
                return result;
            }
            catch (Exception ex)
            {
                result.error = "exception";
                result.detail = ReflectionUtil.FormatEx(ex);
                return result;
            }
        }

        private static ActionResultDto SetSeed(ActionResultDto result, JObject action)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            var seed = action?.Value<string>("seed");
            if (string.IsNullOrEmpty(seed))
            {
                result.error = "missing_seed";
                return result;
            }

            seed = SingleGameReader.SanitizeSeed(seed);
            var maxLen = ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength");
            if (maxLen <= 0 || seed.Length != maxLen || !seed.All(char.IsDigit))
            {
                result.error = "invalid_seed";
                result.detail = "need " + maxLen + " digits";
                return result;
            }

            if (!ulong.TryParse(seed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var seedValue))
            {
                result.error = "invalid_seed";
                return result;
            }

            if (!ReflectionUtil.SetProperty(menu, "SeedText", seed))
            {
                result.error = "set_seed_text_failed";
                return result;
            }

            ReflectionUtil.SetPrivateField(menu, "seed", seedValue);
            SeedIdentity.Capture(seed, maxLen);

            var lastDigit = seed[seed.Length - 1] - '0';
            var panel = menu.GetPanelFromSeed(lastDigit);
            if (panel == null || !panel.IsAvailable)
            {
                result.error = "area_unavailable";
                result.detail = "seedIndex=" + lastDigit;
                return result;
            }

            menu.SelectLandPanel(panel);
            result.ok = true;
            result.detail = "seed=" + seed;
            return result;
        }

        private static ActionResultDto ClearSeed(ActionResultDto result)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            ReflectionUtil.SetProperty(menu, "SeedText", string.Empty);
            ReflectionUtil.SetPrivateField(menu, "seed", 0UL);
            result.ok = true;
            return result;
        }

        private static ActionResultDto SeedDigit(ActionResultDto result, int digit)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            menu.TypeWriterInput(digit);
            result.ok = true;
            result.detail = "seed=" + SingleGameReader.SanitizeSeed(SingleGameReader.ReadSeedText(menu));
            return result;
        }

        private static ActionResultDto StartSingleGame(ActionResultDto result)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            var seed = SingleGameReader.SanitizeSeed(SingleGameReader.ReadSeedText(menu));
            var maxLen = ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength");
            if (string.IsNullOrEmpty(seed) || maxLen <= 0 || seed.Length != maxLen)
            {
                result.error = "seed_incomplete";
                return result;
            }

            var selected = ReflectionUtil.GetPrivateField<LandPanel>(menu, "currentlySelectedLandPanel");
            if (selected == null)
            {
                result.error = "no_area_selected";
                return result;
            }

            menu.StartLevel();
            SeedIdentity.Capture(
                seed,
                ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength"));
            // Fresh run: drop previous session chat bubbles / LLM footer.
            AgentDecisionBoard.Clear();
            AgentLlmStatsBoard.Clear();
            result.ok = true;
            result.detail = "seed=" + seed;
            return result;
        }

        private static ActionResultDto SelectArea(ActionResultDto result, int seedIndex)
        {
            var menu = RequireSingleGameMenu(result);
            if (menu == null)
            {
                return result;
            }

            var panel = menu.GetPanelFromSeed(seedIndex);
            if (panel == null)
            {
                result.error = "invalid_area";
                return result;
            }

            if (!panel.IsAvailable)
            {
                result.error = "area_locked";
                return result;
            }

            menu.SelectLandPanel(panel);
            result.ok = true;
            result.detail = "seedIndex=" + seedIndex;
            return result;
        }

        private static ActionResultDto CloseOverlay(ActionResultDto result)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            if (mainMenu == null)
            {
                result.error = "no_main_menu";
                return result;
            }

            // Single-player overlay uses BackToMenu (LoadMenu).
            if (UiActive.IsActive(mainMenu.singleGameMenu)
                || (mainMenu.singleGameMenu != null
                    && mainMenu.singleGameMenu.transform.parent != null
                    && mainMenu.singleGameMenu.transform.parent.gameObject.activeInHierarchy))
            {
                mainMenu.singleGameMenu.BackToMenu();
                result.ok = true;
                result.detail = "single_game";
                return result;
            }

            // Other MainMenu overlays are plain GameObjects.
            if (DeactivateIfActive(mainMenu.challengeMenu))
            {
                result.ok = true;
                result.detail = "challenge";
                return result;
            }

            if (DeactivateIfActive(mainMenu.multiplayerMenu))
            {
                result.ok = true;
                result.detail = "multiplayer";
                return result;
            }

            if (DeactivateIfActive(mainMenu.leaderBoardMenu))
            {
                result.ok = true;
                result.detail = "leaderboard";
                return result;
            }

            if (DeactivateIfActive(mainMenu.chooseDifficultyMenu))
            {
                result.ok = true;
                result.detail = "choose_difficulty";
                return result;
            }

            if (DeactivateIfActive(mainMenu.resumeLevelProgressPopup))
            {
                result.ok = true;
                result.detail = "resume_popup";
                return result;
            }

            result.error = "no_overlay";
            return result;
        }

        private static bool DeactivateIfActive(GameObject go)
        {
            if (go == null || !go.activeInHierarchy)
            {
                return false;
            }

            go.SetActive(false);
            return true;
        }

        private static ActionResultDto ContinueExcerpt(ActionResultDto result)
        {
            var excerpt = LevelExcerpt.instance != null
                ? LevelExcerpt.instance
                : UnityEngine.Object.FindObjectOfType<LevelExcerpt>();
            if (excerpt != null)
            {
                excerpt.CloseExcerpt();
                result.ok = true;
                result.detail = "close_excerpt";
                return result;
            }

            try
            {
                SceneSwitcher.CloseExcerpt();
                result.ok = true;
                result.detail = "scene_switcher_close_excerpt";
                return result;
            }
            catch (Exception ex)
            {
                result.error = "continue_failed";
                result.detail = ReflectionUtil.FormatEx(ex);
                return result;
            }
        }

        /// <summary>
        /// Leave OilField / mid-run without finishing — return to main menu.
        /// </summary>
        private static ActionResultDto AbandonLevel(ActionResultDto result)
        {
            try
            {
                SceneSwitcher.LoadMenu();
                result.ok = true;
                result.detail = "load_menu";
                return result;
            }
            catch (Exception ex)
            {
                result.error = "abandon_failed";
                result.detail = ReflectionUtil.FormatEx(ex);
                return result;
            }
        }

        private static SingleGameMenuConfig RequireSingleGameMenu(ActionResultDto result)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            var menu = mainMenu != null ? mainMenu.singleGameMenu : null;
            if (menu == null)
            {
                result.error = "no_single_game_menu";
                return null;
            }

            return menu;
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
