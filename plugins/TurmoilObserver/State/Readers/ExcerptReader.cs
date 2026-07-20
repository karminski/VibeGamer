using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using TMPro;
using Turmoil;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    internal static class ExcerptReader
    {
        internal static void ApplyScreenDetails(GameState state)
        {
            state.raw["isExcerptTotal"] = SceneSwitcher.isExcerptTotal;
            state.raw["isSingleGame"] = SceneSwitcher.IsSingleGame;

            var excerpt = LevelExcerpt.instance != null
                ? LevelExcerpt.instance
                : UnityEngine.Object.FindObjectOfType<LevelExcerpt>();
            if (excerpt == null)
            {
                return;
            }

            var active = ReflectionUtil.GetPrivateField<TMP_Text>(excerpt, "activePanelText");
            if (active != null && !string.IsNullOrEmpty(active.text))
            {
                state.screen.phase = "Excerpt:" + active.text;
                state.raw["activeTab"] = active.text;
            }
        }

        internal static void ReadValues(GameState state)
        {
            var excerpt = LevelExcerpt.instance != null
                ? LevelExcerpt.instance
                : UnityEngine.Object.FindObjectOfType<LevelExcerpt>();

            float earnings = 0f;
            float spendings = 0f;
            float profit = 0f;
            float bankDebt = 0f;
            LevelStats stats = SceneSwitcher.LevelStats;

            if (excerpt != null)
            {
                earnings = ReflectionUtil.GetPrivateField<float>(excerpt, "earnings");
                spendings = ReflectionUtil.GetPrivateField<float>(excerpt, "spendings");
                profit = ReflectionUtil.GetPrivateField<float>(excerpt, "profit");
                bankDebt = ReflectionUtil.GetPrivateField<float>(excerpt, "bankDebt");
                var privateStats = ReflectionUtil.GetPrivateField<LevelStats>(excerpt, "stats");
                if (privateStats != null)
                {
                    stats = privateStats;
                }
            }

            if (stats != null)
            {
                if (earnings == 0f)
                {
                    float oilEarn = 0f;
                    float petrolEarn = 0f;
                    if (stats.EarnedFromOilCompany != null)
                    {
                        foreach (var v in stats.EarnedFromOilCompany)
                        {
                            oilEarn += (float)(Fix64)v;
                        }
                    }

                    if (stats.EarnedFromPetrolCompany != null)
                    {
                        foreach (var v in stats.EarnedFromPetrolCompany)
                        {
                            petrolEarn += (float)(Fix64)v;
                        }
                    }

                    earnings = oilEarn + petrolEarn;
                }

                if (spendings == 0f)
                {
                    spendings = (float)(Fix64)stats.TotalSpendings;
                }

                if (profit == 0f)
                {
                    profit = stats.CalcMoneyEarned() - bankDebt;
                }

                state.values["income"] = earnings;
                state.values["expenses"] = -spendings;
                state.values["spendings"] = spendings;
                state.values["profit"] = profit;
                state.values["startingMoney"] = (float)(Fix64)stats.StartingMoney;
                state.values["interest"] = (float)(Fix64)stats.Interest;
                state.values["earlyWithdrawalBonus"] = (float)(Fix64)stats.EarlyWithdrawalBonus;
                state.values["landLeasePayback"] = (float)(Fix64)stats.LandLeasePayback;
                state.values["oilDepletedBonus"] = (float)(Fix64)stats.OilDepletedBonus;
                state.values["gasDepletedBonus"] = (float)(Fix64)stats.GasDepletedBonus;
                state.values["waterDepletedBonus"] = (float)(Fix64)stats.WaterDepletedBonus;
                state.values["allOilSoldBonus"] = (float)(Fix64)stats.AllOilSoldBonus;
                state.values["noSpillageBonus"] = (float)(Fix64)stats.NoSpillageBonus;
                state.values["spillageFine"] = (float)(Fix64)stats.SpillageFine;
                state.values["statsFinalized"] = stats.Finalized;
                state.raw["statsFinalized"] = stats.Finalized;

                state.values["incomeDetails"] = BuildIncomeDetails(stats);
                state.values["expensesBreakdown"] = BuildExpensesBreakdown(stats);
                state.values["graphs"] = BuildExcerptGraphs(stats);
            }
            else if (excerpt != null)
            {
                state.values["income"] = earnings;
                state.values["expenses"] = -spendings;
                state.values["spendings"] = spendings;
                state.values["profit"] = profit;
                state.raw["excerpt_stats_missing"] = true;
            }

            if (bankDebt != 0f)
            {
                state.values["bankDebt"] = bankDebt;
            }

            if (SceneSwitcher.LevelGenInput != null)
            {
                SeedIdentity.ApplyRuntime(state, SceneSwitcher.LevelGenInput.Seed);
            }
            else if (SceneSwitcher.DeepModeLevelGenInput != null)
            {
                SeedIdentity.ApplyRuntime(state, SceneSwitcher.DeepModeLevelGenInput.Seed);
            }

            var expectedSeed = state.values.TryGetValue("seed", out var seedValue)
                ? seedValue?.ToString()
                : null;
            var reviewTerrain = PostGameTerrainCapture.GetReviewTerrain(expectedSeed);
            if (reviewTerrain != null)
            {
                state.values["reviewTerrain"] = reviewTerrain;
            }
            else
            {
                state.raw["reviewTerrainMissing"] = PostGameTerrainCapture.GetMissingReason(expectedSeed);
            }
        }


        internal static List<Dictionary<string, object>> BuildIncomeDetails(LevelStats stats)
        {
            var list = new List<Dictionary<string, object>>();
            var oilSold = stats.OilSoldToCompany;
            var oilEarned = stats.EarnedFromOilCompany;
            var petrolSold = stats.PetrolSoldToCompany;
            var petrolEarned = stats.EarnedFromPetrolCompany;
            var deals = stats.DealWithCompany;
            var count = 0;
            if (oilSold != null)
            {
                count = oilSold.Length;
            }

            for (var i = 0; i < count; i++)
            {
                var sold = oilSold != null ? (float)(Fix64)oilSold[i] : 0f;
                var earned = oilEarned != null && i < oilEarned.Length ? (float)(Fix64)oilEarned[i] : 0f;
                var avg = sold > 0.0001f ? earned / sold : 0f;
                var entry = new Dictionary<string, object>
                {
                    ["company"] = i,
                    ["side"] = i == 0 ? "left" : (i == 1 ? "right" : ("company_" + i)),
                    ["oilSold"] = sold,
                    ["oilEarned"] = earned,
                    ["avgOilPrice"] = avg
                };

                if (petrolSold != null && i < petrolSold.Length)
                {
                    var pSold = (float)(Fix64)petrolSold[i];
                    var pEarned = petrolEarned != null && i < petrolEarned.Length ? (float)(Fix64)petrolEarned[i] : 0f;
                    entry["petrolSold"] = pSold;
                    entry["petrolEarned"] = pEarned;
                    entry["avgPetrolPrice"] = pSold > 0.0001f ? pEarned / pSold : 0f;
                }

                if (deals != null && i < deals.Length)
                {
                    entry["dealIncome"] = (float)(Fix64)deals[i];
                }

                list.Add(entry);
            }

            if (oilSold != null && oilSold.Length > 0)
            {
                var totalSold = (float)(Fix64)stats.OilSold;
                var totalEarned = 0f;
                if (oilEarned != null)
                {
                    foreach (var v in oilEarned)
                    {
                        totalEarned += (float)(Fix64)v;
                    }
                }

                list.Add(new Dictionary<string, object>
                {
                    ["company"] = -1,
                    ["side"] = "total",
                    ["oilSold"] = totalSold,
                    ["oilEarned"] = totalEarned,
                    ["avgOilPrice"] = totalSold > 0.0001f ? totalEarned / totalSold : 0f,
                    ["petrolSold"] = (float)(Fix64)stats.PetrolSold
                });
            }

            return list;
        }

        internal static List<Dictionary<string, object>> BuildExpensesBreakdown(LevelStats stats)
        {
            var list = new List<Dictionary<string, object>>();
            AddExpense(list, "wagon", stats.SpentOnWagon);
            AddExpenseArray(list, "wagon_upgrade", stats.SpentOnWagonUpgrade);
            AddExpense(list, "scanner", stats.SpentOnScanner);
            AddExpense(list, "dowser", stats.SpentOnDowser);
            AddExpense(list, "mole", stats.SpentOnMole);
            AddExpense(list, "silo", stats.SpentOnSilo);
            AddExpenseArray(list, "silo_upgrade", stats.SpentOnSiloUpgrade);
            AddExpense(list, "super_silo", stats.SpentOnSuperSilo);
            AddExpense(list, "drill_upgrade", stats.SpentOnDrillUpgrade);
            AddExpenseArray(list, "speed_upgrade", stats.SpentOnSpeedUpgrade);
            AddExpense(list, "rig", stats.SpentOnRig);
            AddExpenseArray(list, "pipe", stats.SpentOnPipe);
            AddExpense(list, "elbow_close", stats.SpentOnElbowClose);
            AddExpense(list, "refinery_conversion", stats.SpentOnRefineryConversion);
            AddExpense(list, "interest", stats.Interest);
            AddExpense(list, "spillage_fine", stats.SpillageFine);
            return list;
        }

        internal static void AddExpense(List<Dictionary<string, object>> list, string id, Fix64 amount)
        {
            var value = (float)(Fix64)amount;
            if (Math.Abs(value) < 0.01f)
            {
                return;
            }

            list.Add(new Dictionary<string, object>
            {
                ["id"] = id,
                ["amount"] = value
            });
        }

        internal static void AddExpenseArray(List<Dictionary<string, object>> list, string id, Fix64[] amounts)
        {
            if (amounts == null)
            {
                return;
            }

            for (var i = 0; i < amounts.Length; i++)
            {
                var value = (float)(Fix64)amounts[i];
                if (Math.Abs(value) < 0.01f)
                {
                    continue;
                }

                list.Add(new Dictionary<string, object>
                {
                    ["id"] = id + "_" + i,
                    ["amount"] = value
                });
            }
        }

        internal static Dictionary<string, object> BuildExcerptGraphs(LevelStats stats)
        {
            var days = Math.Max(0, stats.LastDayStatsTracked + 1);
            var graphs = new Dictionary<string, object>
            {
                ["daysTracked"] = days,
                ["lastDayStatsTracked"] = stats.LastDayStatsTracked
            };

            if (days <= 0)
            {
                return graphs;
            }

            // Cap series length to keep JSON usable for agents (daily points).
            var step = days > 366 ? (int)Math.Ceiling(days / 366.0) : 1;
            graphs["sampleStep"] = step;
            graphs["supply"] = SampleFix64Series(stats.DayOilSupply, days, step);
            graphs["petrolSupply"] = SampleFix64Series(stats.DayPetrolSupply, days, step);
            graphs["spilled"] = SampleFix64Series(stats.DaySpillage, days, step);
            graphs["money"] = SampleFix64Series(stats.DayMoney, days, step);
            graphs["earned"] = SampleFix64Series(stats.DayEarnings, days, step);
            graphs["spent"] = SampleFix64Series(stats.DaySpendings, days, step);
            graphs["profit"] = SampleFix64Series(stats.DayProfit, days, step);

            if (stats.DayOilCompanyPrices != null && stats.DayOilCompanyPrices.Length > 0)
            {
                graphs["oilPriceLeft"] = SampleFix32Series(stats.DayOilCompanyPrices[0], days, step);
                if (stats.DayOilCompanyPrices.Length > 1)
                {
                    graphs["oilPriceRight"] = SampleFix32Series(stats.DayOilCompanyPrices[1], days, step);
                }
            }

            if (stats.DayPetrolCompanyPrices != null && stats.DayPetrolCompanyPrices.Length > 0)
            {
                graphs["petrolPriceLeft"] = SampleFix32Series(stats.DayPetrolCompanyPrices[0], days, step);
                if (stats.DayPetrolCompanyPrices.Length > 1)
                {
                    graphs["petrolPriceRight"] = SampleFix32Series(stats.DayPetrolCompanyPrices[1], days, step);
                }
            }

            return graphs;
        }

        internal static List<float> SampleFix64Series(Fix64[] source, int days, int step)
        {
            var result = new List<float>();
            if (source == null || days <= 0)
            {
                return result;
            }

            var len = Math.Min(days, source.Length);
            for (var i = 0; i < len; i += step)
            {
                result.Add((float)(Fix64)source[i]);
            }

            if ((len - 1) % step != 0 && len > 0)
            {
                result.Add((float)(Fix64)source[len - 1]);
            }

            return result;
        }

        internal static List<float> SampleFix32Series(Fix32[] source, int days, int step)
        {
            var result = new List<float>();
            if (source == null || days <= 0)
            {
                return result;
            }

            var len = Math.Min(days, source.Length);
            for (var i = 0; i < len; i += step)
            {
                result.Add((float)source[i]);
            }

            if ((len - 1) % step != 0 && len > 0)
            {
                result.Add((float)source[len - 1]);
            }

            return result;
        }

        internal static void ReadActions(GameState state)
        {
            var excerpt = LevelExcerpt.instance != null
                ? LevelExcerpt.instance
                : UnityEngine.Object.FindObjectOfType<LevelExcerpt>();
            if (excerpt == null)
            {
                state.actions.Add(new ActionInfo
                {
                    id = "continue",
                    label = "Continue",
                    enabled = true
                });
                return;
            }

            var active = ReflectionUtil.GetPrivateField<TMP_Text>(excerpt, "activePanelText");
            AddExcerptTab(state, "tab_summary", excerpt.summaryPanelText, active);
            AddExcerptTab(state, "tab_graphs", excerpt.graphsPanelText, active);
            AddExcerptTab(state, "tab_income", excerpt.earningsPanelText, active);
            AddExcerptTab(state, "tab_expenses", excerpt.spendingsPanelText, active);
            AddExcerptTab(state, "tab_screenshot", excerpt.screenshotPaneltext, active);

            state.actions.Add(new ActionInfo
            {
                id = "continue",
                label = excerpt.leaveButtonText != null && !string.IsNullOrEmpty(excerpt.leaveButtonText.text)
                    ? excerpt.leaveButtonText.text
                    : "Continue",
                enabled = true
            });

            if (SceneSwitcher.HasReplay)
            {
                state.actions.Add(new ActionInfo
                {
                    id = "replay",
                    label = "Replay",
                    enabled = true
                });
            }
        }

        internal static void AddExcerptTab(GameState state, string id, TMP_Text tab, TMP_Text active)
        {
            if (tab == null || !tab.gameObject.activeInHierarchy)
            {
                return;
            }

            var selected = active == tab;
            state.actions.Add(new ActionInfo
            {
                id = id,
                label = string.IsNullOrEmpty(tab.text) ? id : tab.text,
                enabled = true,
                reason = selected ? "selected" : null
            });
        }
    }
}
