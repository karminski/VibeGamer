using System;
using System.Collections.Generic;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.Hud
{
    public sealed class AgentDecision
    {
        public int step;
        public string title;
        public string goal;
        public string[] actions;
        public string why;
        public string mood;
        public string at;
    }

    /// <summary>
    /// Thread-safe ring of agent decisions for in-game chat bubbles.
    /// </summary>
    public static class AgentDecisionBoard
    {
        private static readonly object Gate = new object();
        private static readonly List<AgentDecision> Items = new List<AgentDecision>();
        public const int MaxItems = 5;

        public static void Push(AgentDecision decision)
        {
            if (decision == null)
            {
                return;
            }

            if (string.IsNullOrEmpty(decision.at))
            {
                decision.at = DateTimeOffset.Now.ToString("HH:mm:ss");
            }

            lock (Gate)
            {
                Items.Add(decision);
                while (Items.Count > MaxItems)
                {
                    Items.RemoveAt(0);
                }
            }
        }

        public static List<AgentDecision> Snapshot()
        {
            lock (Gate)
            {
                return new List<AgentDecision>(Items);
            }
        }

        public static void Clear()
        {
            lock (Gate)
            {
                Items.Clear();
            }
        }
    }
}
