using BepInEx;
using BepInEx.Logging;
using UnityEngine;
using VibeGamer.Turmoil.Observer.Action;
using VibeGamer.Turmoil.Observer.Export;
using VibeGamer.Turmoil.Observer.Hud;
using VibeGamer.Turmoil.Observer.Record;
using VibeGamer.Turmoil.Observer.Scenario;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer
{
    [BepInPlugin(PluginGuid, PluginName, PluginVersion)]
    public class Plugin : BaseUnityPlugin
    {
        public const string PluginGuid = "com.vibegamer.turmoil.observer";
        public const string PluginName = "VibeGamer Turmoil Observer";
        public const string PluginVersion = "0.6.4";

        internal static ManualLogSource Log;

        private StateHub _hub;
        private HttpStateServer _http;
        private StateFileWriter _fileWriter;
        private ActionQueue _actionQueue;
        private ActionExecutor _actionExecutor;
        private GameObject _hudGo;

        private void Awake()
        {
            Log = Logger;
            Log.LogInfo("Observer Awake (actions + plan queue + decision HUD + scenario + player recorder)");

            var smoke = StateSerializer.ToJson(GameState.CreateEmpty(), indented: false);
            if (smoke.Length > 200)
            {
                smoke = smoke.Substring(0, 200);
            }
            Log.LogInfo("GameState smoke JSON: " + smoke);

            _hub = new StateHub();
            _actionQueue = new ActionQueue();
            _actionExecutor = new ActionExecutor();
            _fileWriter = new StateFileWriter(_hub, Log);
            _http = new HttpStateServer(_hub, _actionQueue, Log);
            _http.TryStart();
            _hub.RequestRefresh();

            _hudGo = new GameObject("VibeGamer.AgentDecisionHud");
            _hudGo.hideFlags = HideFlags.HideAndDontSave;
            _hudGo.AddComponent<AgentDecisionHud>();
            DontDestroyOnLoad(_hudGo);
        }

        private void Update()
        {
            if (_hub == null)
            {
                return;
            }

            _actionQueue?.TickMainThread(_actionExecutor);
            PlanScheduler.Instance.Tick(_actionExecutor);
            ScenarioScheduler.Instance.Tick(_actionExecutor, _hub);
            PlayerActionRecorder.Instance.Tick();
            _hub.Tick(Time.unscaledTime, periodicIntervalSeconds: 0.5f);
            _fileWriter?.WriteIfUpdated();
        }

        private void OnDestroy()
        {
            _http?.Dispose();
            _http = null;
            if (_hudGo != null)
            {
                Destroy(_hudGo);
                _hudGo = null;
            }
        }
    }
}
