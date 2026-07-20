using System;
using Newtonsoft.Json.Linq;
using UnityEngine;
using VibeGamer.Turmoil.Observer.Scenario;

namespace VibeGamer.Turmoil.Observer.Action
{
    /// <summary>
    /// Pause / timeScale control — no Level required.
    /// </summary>
    internal static class ControlActionExecutor
    {
        internal static ActionResultDto TryExecute(ActionResultDto result, string op, JObject action)
        {
            switch (op)
            {
                case "pause":
                    TimeManager.PauseGame(pauseAudio: false);
                    result.ok = true;
                    result.detail = "paused";
                    return result;
                case "unpause":
                    TimeManager.UnpauseGame();
                    result.ok = true;
                    result.detail = "unpaused";
                    return result;
                case "toggle_pause":
                    TimeManager.TogglePause();
                    result.ok = true;
                    result.detail = TimeManager.IsGamePaused ? "paused" : "unpaused";
                    return result;
                case "pause_replay":
                    // Freeze scenario scheduler + game clock together (Space bar in reviewer).
                    ScenarioScheduler.Instance.SetPaused(true);
                    TimeManager.PauseGame(pauseAudio: false);
                    result.ok = true;
                    result.detail = "replay_paused";
                    return result;
                case "resume_replay":
                    ScenarioScheduler.Instance.SetPaused(false);
                    TimeManager.UnpauseGame();
                    result.ok = true;
                    result.detail = "replay_resumed";
                    return result;
                case "set_time_scale":
                {
                    if (!TryGetFloat(action, "scale", out var scale))
                    {
                        result.error = "missing_scale";
                        return result;
                    }

                    if (scale < 0.05f)
                    {
                        scale = 0.05f;
                    }

                    if (scale > 10f)
                    {
                        scale = 10f;
                    }

                    Time.timeScale = scale;
                    result.ok = true;
                    result.detail = "timeScale=" + scale.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    return result;
                }
                case "clear_plan":
                    PlanScheduler.Instance.Clear();
                    result.ok = true;
                    result.detail = "plan_cleared";
                    return result;
                default:
                    return null;
            }
        }

        private static bool TryGetFloat(JObject action, string key, out float value)
        {
            value = 0f;
            if (action == null || action[key] == null)
            {
                return false;
            }

            try
            {
                value = action.Value<float>(key);
                return true;
            }
            catch
            {
                return false;
            }
        }
    }
}
