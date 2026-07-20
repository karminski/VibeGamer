using System;

namespace VibeGamer.Turmoil.Observer.Hud
{
    /// <summary>
    /// Latest agent LLM turn stats for the decision HUD footer.
    /// </summary>
    public sealed class AgentLlmStats
    {
        public int step;
        public int totalTokens;
        public int prefillTokens;
        public int decodeTokens;
        public double? prefillTokPerSec;
        public double? decodeTokPerSec;
        public string at;
    }

    public static class AgentLlmStatsBoard
    {
        private static readonly object Gate = new object();
        private static AgentLlmStats _latest;

        public static void Set(AgentLlmStats stats)
        {
            if (stats == null)
            {
                return;
            }

            if (string.IsNullOrEmpty(stats.at))
            {
                stats.at = DateTimeOffset.Now.ToString("HH:mm:ss");
            }

            lock (Gate)
            {
                _latest = stats;
            }
        }

        public static AgentLlmStats Snapshot()
        {
            lock (Gate)
            {
                return _latest;
            }
        }

        public static void Clear()
        {
            lock (Gate)
            {
                _latest = null;
            }
        }
    }
}
