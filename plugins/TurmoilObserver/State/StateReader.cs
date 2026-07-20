using System;
using System.Globalization;
using System.Text;
using Turmoil;
using Turmoil.Campaign;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Orchestrates a full game-state snapshot. Heavy lifting lives in Readers/*.
    /// </summary>
    public sealed class StateReader
    {
        public GameState Read()
        {
            var state = GameState.CreateEmpty();
            state.capturedAt = DateTimeOffset.Now.ToString("o");
            state.unity.version = Application.unityVersion;
            state.unity.frame = Time.frameCount;

            try
            {
                ScreenReader.Apply(state);
            }
            catch (Exception ex)
            {
                state.screen.id = "error";
                state.screen.name = "Error";
                state.screen.phase = "Error";
                state.raw["screen_error"] = ReflectionUtil.FormatEx(ex);
            }

            try
            {
                ReadValues(state);
            }
            catch (Exception ex)
            {
                state.raw["values_error"] = ReflectionUtil.FormatEx(ex);
            }

            try
            {
                ActionCandidateReader.Apply(state);
            }
            catch (Exception ex)
            {
                state.raw["actions_error"] = ReflectionUtil.FormatEx(ex);
            }

            return state;
        }

        private void ReadValues(GameState state)
        {
            if (CampaignManager.CampaignData != null)
            {
                var data = CampaignManager.CampaignData;
                var player = data.ActivePlayer;
                if (player != null)
                {
                    state.values["money"] = player.Money;
                    state.values["stocks"] = player.Stocks;
                    state.values["dynamites"] = player.Dynamites;
                    state.values["diamonds"] = player.Diamonds;
                    state.values["loanUnits"] = player.LoanUnits;
                    state.raw["activePlayerName"] = player.Name;
                }

                state.values["occasion"] = data.Occasion;
                state.values["bankruptOccasions"] = data.BankruptOccasions;
                state.raw["campaignGameOver"] = data.GameOver;
                state.raw["campaignIsEndGame"] = data.IsEndGame;

                if (CampaignManager.Campaign != null)
                {
                    state.raw["campaignName"] = CampaignManager.Campaign.Name;
                }
            }

            if (state.screen.id == "SingleGameMenu")
            {
                SingleGameReader.ReadValues(state);
            }

            if (state.screen.id == "LevelExcerpt")
            {
                ExcerptReader.ReadValues(state);
            }

            var levelScript = UnityEngine.Object.FindObjectOfType<LevelScript>();
            if (levelScript == null || levelScript.level == null)
            {
                return;
            }

            var level = levelScript.level;
            var dataLevel = level.Data;
            if (dataLevel != null)
            {
                state.values["money"] = (float)(Fix64)dataLevel.Money;
                state.values["debt"] = (float)(Fix64)dataLevel.Debt;
                state.values["interest"] = (float)(Fix64)dataLevel.Interest;
                state.values["remainingDynamite"] = dataLevel.RemainingDynamite;
                // Inventory of unplaced rigs (not the same as field.rigs.Count).
                state.values["ownedRigs"] = dataLevel.OwnedRigs;
                state.values["ownedDiamonds"] = dataLevel.OwnedDiamonds;
                state.values["usedDiamond"] = dataLevel.UsedDiamond;
                state.values["wagonCount"] = dataLevel.Wagons != null ? dataLevel.Wagons.Count : 0;
                state.values["depthReached"] = (float)dataLevel.DepthReached;

                float oilStored = 0f;
                if (dataLevel.Silos != null)
                {
                    foreach (var silo in dataLevel.Silos)
                    {
                        if (silo != null)
                        {
                            oilStored += (float)(Fix64)silo.Supply.Oil;
                        }
                    }
                }

                if (dataLevel.SuperSilos != null)
                {
                    foreach (var silo in dataLevel.SuperSilos)
                    {
                        if (silo != null)
                        {
                            oilStored += (float)(Fix64)silo.Supply.Oil;
                        }
                    }
                }

                state.values["oilStored"] = oilStored;
            }

            state.values["day"] = level.CurrentDay;
            state.values["totalDays"] = level.TotalDays;
            state.raw["date"] = level.CurrentDate.Month + "/" + level.CurrentDate.Day;

            // Persist seed during OilField so agents/orchestrator can retest same map.
            if (SceneSwitcher.LevelGenInput != null)
            {
                SeedIdentity.ApplyRuntime(state, SceneSwitcher.LevelGenInput.Seed);
            }
            else if (SceneSwitcher.DeepModeLevelGenInput != null)
            {
                SeedIdentity.ApplyRuntime(state, SceneSwitcher.DeepModeLevelGenInput.Seed);
            }

            var levelSeed = state.values.TryGetValue("seed", out var seedValue)
                ? seedValue?.ToString()
                : null;
            PostGameTerrainCapture.Observe(level, levelSeed);

            if (dataLevel?.Companies != null && dataLevel.Companies.Count > 0)
            {
                var prices = new StringBuilder();
                for (var i = 0; i < dataLevel.Companies.Count; i++)
                {
                    if (i > 0)
                    {
                        prices.Append(',');
                    }

                    prices.Append(((float)dataLevel.Companies[i].OilPrice).ToString("0.###", CultureInfo.InvariantCulture));
                }

                state.raw["companyOilPrices"] = prices.ToString();
                state.values["oilPrice0"] = (float)dataLevel.Companies[0].OilPrice;
            }

            state.raw["levelDone"] = dataLevel != null && dataLevel.Done;
            state.raw["levelPausedHint"] = levelScript.IsReplay;
            state.values["field"] = FieldLayoutBuilder.Build(level);
            state.values["interaction"] = LevelHudBuilder.BuildInteraction(levelScript, level);
            state.values["prices"] = LevelHudBuilder.BuildPrices(level);
            state.values["control"] = LevelHudBuilder.BuildControl(levelScript);
            state.values["loan"] = LoanIntelBuilder.Build(level);
        }

    }
}
