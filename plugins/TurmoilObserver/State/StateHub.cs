using System;
using System.Threading;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Captures game state on the Unity main thread and exposes a cached snapshot
    /// for HTTP workers and file writers.
    /// </summary>
    public sealed class StateHub
    {
        private readonly object _gate = new object();
        private readonly StateReader _reader = new StateReader();

        private GameState _cachedState;
        private string _cachedJsonCompact = "{}";
        private string _cachedJsonIndented = "{}";
        private long _snapshotVersion;
        private bool _forceRefresh;
        private float _nextPeriodicCapture;

        public long SnapshotVersion
        {
            get
            {
                lock (_gate)
                {
                    return _snapshotVersion;
                }
            }
        }

        public string GetCachedJson(bool indented)
        {
            lock (_gate)
            {
                return indented ? _cachedJsonIndented : _cachedJsonCompact;
            }
        }

        public GameState GetCachedState()
        {
            lock (_gate)
            {
                return _cachedState ?? GameState.CreateEmpty();
            }
        }

        public void RequestRefresh()
        {
            lock (_gate)
            {
                _forceRefresh = true;
            }
        }

        /// <summary>
        /// Called from HTTP thread: request a fresh capture and wait until the main thread updates.
        /// </summary>
        public string WaitForFreshJson(bool indented, int timeoutMs = 2000)
        {
            WaitForFreshState(timeoutMs);
            return GetCachedJson(indented);
        }

        /// <summary>
        /// Called from HTTP thread: request a fresh capture and return the GameState object.
        /// </summary>
        public GameState WaitForFreshState(int timeoutMs = 2000)
        {
            long versionBefore;
            lock (_gate)
            {
                versionBefore = _snapshotVersion;
                _forceRefresh = true;
            }

            var deadline = Environment.TickCount + timeoutMs;
            while (Environment.TickCount < deadline)
            {
                long version;
                GameState state;
                lock (_gate)
                {
                    version = _snapshotVersion;
                    state = _cachedState;
                }

                if (version > versionBefore && state != null)
                {
                    return state;
                }

                Thread.Sleep(10);
            }

            return GetCachedState();
        }

        /// <summary>
        /// Must run on Unity main thread.
        /// </summary>
        public void Tick(float unscaledTime, float periodicIntervalSeconds = 0.5f)
        {
            bool shouldCapture;
            lock (_gate)
            {
                shouldCapture = _forceRefresh || unscaledTime >= _nextPeriodicCapture;
                if (shouldCapture)
                {
                    _forceRefresh = false;
                    _nextPeriodicCapture = unscaledTime + periodicIntervalSeconds;
                }
            }

            if (!shouldCapture)
            {
                return;
            }

            CaptureNow();
        }

        /// <summary>
        /// Immediate capture for scenario before/after snapshots. Unity main thread only.
        /// </summary>
        public GameState CaptureNow()
        {
            GameState state;
            try
            {
                state = _reader.Read();
            }
            catch (Exception ex)
            {
                state = GameState.CreateEmpty();
                state.unity.version = Application.unityVersion;
                state.unity.frame = Time.frameCount;
                state.raw["error"] = "capture_failed";
                state.raw["exception"] = ex.GetType().Name + ": " + ex.Message;
                Plugin.Log?.LogWarning("State capture failed: " + ex);
            }

            var compact = StateSerializer.ToJson(state, indented: false);
            var indentedJson = StateSerializer.ToJson(state, indented: true);

            lock (_gate)
            {
                _cachedState = state;
                _cachedJsonCompact = compact;
                _cachedJsonIndented = indentedJson;
                _snapshotVersion++;
            }

            return state;
        }
    }
}
