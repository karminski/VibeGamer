using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using TMPro;
using UnityEngine;
using UnityEngine.UI;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class SingleGameReader
    {
        internal static void ReadValues(GameState state)
        {
            var mainMenu = UnityEngine.Object.FindObjectOfType<MainMenu>();
            var menu = mainMenu != null ? mainMenu.singleGameMenu : null;
            if (menu == null)
            {
                return;
            }

            var maxLen = ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength");
            state.values["maxSeedLength"] = maxLen;

            var seedText = SanitizeSeed(ReadSeedText(menu));
            var seedValue = ReflectionUtil.GetPrivateField<ulong>(menu, "seed");
            if (string.IsNullOrEmpty(seedText) && seedValue > 0UL)
            {
                seedText = seedValue.ToString(CultureInfo.InvariantCulture);
            }

            state.values["seed"] = seedText ?? string.Empty;
            state.values["seedText"] = seedText ?? string.Empty;
            state.values["seedValue"] = seedValue.ToString(CultureInfo.InvariantCulture);
            state.values["seedLength"] = seedText != null ? seedText.Length : 0;
            state.values["seedValid"] = maxLen > 0 && seedText != null && seedText.Length == maxLen
                && seedText.All(char.IsDigit);
            if (state.values["seedValid"] is bool seedValid && seedValid)
            {
                SeedIdentity.Capture(seedText, maxLen);
            }

            var selected = ReflectionUtil.GetPrivateField<LandPanel>(menu, "currentlySelectedLandPanel");
            if (selected == null && menu.landPanels != null)
            {
                selected = menu.landPanels.FirstOrDefault(p =>
                    p != null && p.landPanelCheck != null && p.landPanelCheck.activeInHierarchy);
            }

            // Fallback: last digit of a valid seed encodes area index.
            if (selected == null && !string.IsNullOrEmpty(seedText) && seedText.All(char.IsDigit) && menu.landPanels != null)
            {
                var last = seedText[seedText.Length - 1] - '0';
                selected = menu.landPanels.FirstOrDefault(p =>
                    p != null && p.landPanelData != null && p.landPanelData.seedIndex == last % menu.landPanels.Count);
            }

            var provinceField = ReflectionUtil.GetPrivateField<string>(menu, "provinceName");
            if (!string.IsNullOrEmpty(provinceField))
            {
                state.values["selectedArea"] = provinceField;
            }

            if (selected?.landPanelData != null)
            {
                var area = selected.landPanelData;
                state.values["selectedArea"] = area.provinceName;
                state.values["selectedSeedIndex"] = area.seedIndex;
                state.values["startingMoney"] = area.startingMoney;
                state.values["startingDynamite"] = area.startingDynamite;
                state.values["hasDiamond"] = area.hasDiamond;
                state.raw["selectedAreaAsset"] = area.name;
            }

            if (menu.landPanels != null)
            {
                state.values["availableAreas"] = menu.landPanels.Count(p => p != null && p.IsAvailable);
                state.values["totalAreas"] = menu.landPanels.Count;
            }
        }

        internal static void ReadActions(GameState state, SingleGameMenuConfig menu)
        {
            if (menu.landPanels != null)
            {
                for (var i = 0; i < menu.landPanels.Count; i++)
                {
                    var panel = menu.landPanels[i];
                    if (panel == null)
                    {
                        continue;
                    }

                    var area = panel.landPanelData;
                    var province = area != null ? area.provinceName : ("area_" + i);
                    var selected = panel.landPanelCheck != null && panel.landPanelCheck.activeInHierarchy;
                    var available = panel.IsAvailable;

                    state.actions.Add(new ActionInfo
                    {
                        id = "select_area:" + (area != null ? area.seedIndex.ToString(CultureInfo.InvariantCulture) : i.ToString(CultureInfo.InvariantCulture)),
                        label = province + (selected ? " (selected)" : string.Empty),
                        enabled = available,
                        reason = available ? (selected ? "selected" : null) : "locked"
                    });
                }
            }

            state.actions.Add(new ActionInfo
            {
                id = "randomize_seed",
                label = "Randomize Seed",
                enabled = true
            });

            state.actions.Add(new ActionInfo
            {
                id = "set_seed",
                label = "Set Seed (pass seed string)",
                enabled = true
            });

            state.actions.Add(new ActionInfo
            {
                id = "clear_seed",
                label = "Clear Seed",
                enabled = true
            });

            for (var digit = 0; digit <= 9; digit++)
            {
                state.actions.Add(new ActionInfo
                {
                    id = "seed_digit:" + digit,
                    label = "Type " + digit,
                    enabled = true
                });
            }

            var startButton = ReflectionUtil.GetPrivateField<Button>(menu, "startGamebutton");
            var seed = SanitizeSeed(ReadSeedText(menu));
            var seedValue = ReflectionUtil.GetPrivateField<ulong>(menu, "seed");
            if (string.IsNullOrEmpty(seed) && seedValue > 0UL)
            {
                seed = seedValue.ToString(CultureInfo.InvariantCulture);
            }

            var maxLen = ReflectionUtil.GetPrivateField<int>(menu, "maxSeedLength");
            var seedReady = !string.IsNullOrEmpty(seed) && maxLen > 0 && seed.Length == maxLen && seed.All(char.IsDigit);
            var hasSelection = ReflectionUtil.GetPrivateField<LandPanel>(menu, "currentlySelectedLandPanel") != null
                || menu.landPanels != null && menu.landPanels.Any(p =>
                    p != null && p.landPanelCheck != null && p.landPanelCheck.activeInHierarchy);
            var canStart = startButton != null && startButton.interactable && seedReady && hasSelection;

            state.actions.Add(new ActionInfo
            {
                id = "start_single_game",
                label = "Start Game",
                enabled = canStart,
                reason = canStart ? null : (!seedReady ? "seed_incomplete" : (!hasSelection ? "no_area_selected" : "start_disabled"))
            });

            state.actions.Add(new ActionInfo
            {
                id = "close_overlay",
                label = "Close",
                enabled = true
            });
        }

        internal static string ReadSeedText(SingleGameMenuConfig menu)
        {
            var seedText = ReflectionUtil.GetPrivateField<TMP_Text>(menu, "seedText");
            if (seedText != null && !string.IsNullOrEmpty(seedText.text))
            {
                return seedText.text;
            }

            var seedMobile = ReflectionUtil.GetPrivateField<TMP_InputField>(menu, "seedTextMobile");
            if (seedMobile != null)
            {
                return seedMobile.text ?? string.Empty;
            }

            return string.Empty;
        }

        internal static string SanitizeSeed(string raw)
        {
            if (string.IsNullOrEmpty(raw))
            {
                return string.Empty;
            }

            var chars = raw.Where(char.IsDigit).ToArray();
            return new string(chars);
        }
    }
}
