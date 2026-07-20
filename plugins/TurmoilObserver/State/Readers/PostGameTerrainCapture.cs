using System;
using System.Collections.Generic;
using Turmoil;
using Turmoil.EventArgs;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Captures player-visible terrain immediately before the automatic fog remover,
    /// then keeps the fully revealed map across the LevelExcerpt scene transition.
    /// </summary>
    internal static class PostGameTerrainCapture
    {
        private static Level _level;
        private static Dictionary<string, object> _exploredBeforeReveal;
        private static bool _beforeRevealExact;
        private static Dictionary<string, object> _reviewTerrain;
        private static string _seed;
        private static string _missingReason = "no_level_observed";

        internal static void Observe(Level level, string seed)
        {
            if (level == null)
            {
                return;
            }

            if (!ReferenceEquals(level, _level))
            {
                Detach();
                _level = level;
                _exploredBeforeReveal = null;
                _beforeRevealExact = false;
                _reviewTerrain = null;
                _seed = seed;
                _missingReason = "waiting_for_fog_remover";
                _level.FogRemoverStarted += OnFogRemoverStarted;
                _level.LastMonthEnded += OnLastMonthEnded;
            }
            else if (string.IsNullOrEmpty(_seed) && !string.IsNullOrEmpty(seed))
            {
                _seed = seed;
            }

            try
            {
                if (_exploredBeforeReveal == null &&
                    ReflectionUtil.GetPrivateField<bool>(level, "_fogRemoverStarted"))
                {
                    MarkBeforeRevealUnavailable();
                }

                if (_reviewTerrain == null && level.Data != null && level.Data.Done)
                {
                    CaptureFinal();
                }
            }
            catch (Exception ex)
            {
                _missingReason = "observe_failed:" + ex.GetType().Name;
                Plugin.Log?.LogWarning("Post-game terrain observation failed: " + ex);
            }
        }

        internal static Dictionary<string, object> GetReviewTerrain(string expectedSeed)
        {
            return !string.IsNullOrEmpty(expectedSeed) &&
                   string.Equals(expectedSeed, _seed, StringComparison.Ordinal)
                ? _reviewTerrain
                : null;
        }

        internal static string GetMissingReason(string expectedSeed)
        {
            if (!string.IsNullOrEmpty(expectedSeed) &&
                !string.IsNullOrEmpty(_seed) &&
                !string.Equals(expectedSeed, _seed, StringComparison.Ordinal))
            {
                return "seed_mismatch";
            }

            return _missingReason;
        }

        private static void OnFogRemoverStarted(object sender, FogRemoverEventArgs args)
        {
            if (_exploredBeforeReveal != null)
            {
                return;
            }

            try
            {
                CaptureBeforeReveal(exact: true);
            }
            catch (Exception ex)
            {
                _missingReason = "before_reveal_failed:" + ex.GetType().Name;
                Plugin.Log?.LogWarning("Pre-reveal terrain capture failed: " + ex);
            }
        }

        private static void OnLastMonthEnded(object sender, CalendarEventArgs args)
        {
            try
            {
                if (_exploredBeforeReveal == null)
                {
                    MarkBeforeRevealUnavailable();
                }

                CaptureFinal();
            }
            catch (Exception ex)
            {
                _missingReason = "final_reveal_failed:" + ex.GetType().Name;
                Plugin.Log?.LogWarning("Final terrain capture failed: " + ex);
            }
        }

        private static void CaptureBeforeReveal(bool exact)
        {
            if (_level == null || _exploredBeforeReveal != null)
            {
                return;
            }

            _exploredBeforeReveal = TerrainPanelBuilder.BuildExploredRanges(_level);
            _beforeRevealExact = exact;
            _missingReason = "waiting_for_level_end";
        }

        private static void MarkBeforeRevealUnavailable()
        {
            if (_exploredBeforeReveal != null)
            {
                return;
            }

            _exploredBeforeReveal = new Dictionary<string, object>();
            _beforeRevealExact = false;
            _missingReason = "waiting_for_level_end";
        }

        private static void CaptureFinal()
        {
            if (_level == null || _reviewTerrain != null)
            {
                return;
            }

            var ground = _level.Data?.Ground;
            if (ground == null || ground.USize <= 0 || ground.VSize <= 0)
            {
                _missingReason = "invalid_final_ground";
                return;
            }

            _reviewTerrain = TerrainPanelBuilder.BuildReviewTerrain(
                _level,
                _exploredBeforeReveal,
                _beforeRevealExact);
            _missingReason = null;
        }

        private static void Detach()
        {
            if (_level == null)
            {
                return;
            }

            _level.FogRemoverStarted -= OnFogRemoverStarted;
            _level.LastMonthEnded -= OnLastMonthEnded;
        }
    }
}
