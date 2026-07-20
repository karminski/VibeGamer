using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using BepInEx.Logging;
using Newtonsoft.Json;
using VibeGamer.Turmoil.Observer.Action;
using VibeGamer.Turmoil.Observer.Hud;
using VibeGamer.Turmoil.Observer.Record;
using VibeGamer.Turmoil.Observer.Scenario;
using VibeGamer.Turmoil.Observer.State;

namespace VibeGamer.Turmoil.Observer.Export
{
    public sealed class HttpStateServer : IDisposable
    {
        public const string Prefix = "http://127.0.0.1:17890/";

        private readonly State.StateHub _hub;
        private readonly ActionQueue _actionQueue;
        private readonly ManualLogSource _log;
        private HttpListener _listener;
        private Thread _thread;
        private volatile bool _running;

        public bool IsRunning => _running;

        public HttpStateServer(State.StateHub hub, ActionQueue actionQueue, ManualLogSource log)
        {
            _hub = hub;
            _actionQueue = actionQueue;
            _log = log;
        }

        public bool TryStart()
        {
            try
            {
                _listener = new HttpListener();
                _listener.Prefixes.Add(Prefix);
                _listener.Start();
                _running = true;
                _thread = new Thread(ListenLoop)
                {
                    IsBackground = true,
                    Name = "VibeGamer.HttpStateServer"
                };
                _thread.Start();
                _log.LogInfo("HTTP state server listening on " + Prefix);
                return true;
            }
            catch (Exception ex)
            {
                _running = false;
                _log.LogError("HTTP bind failed (file dump still works): " + ex.Message);
                try { _listener?.Close(); } catch { /* ignore */ }
                _listener = null;
                return false;
            }
        }

        private void ListenLoop()
        {
            while (_running && _listener != null && _listener.IsListening)
            {
                HttpListenerContext ctx = null;
                try
                {
                    ctx = _listener.GetContext();
                }
                catch (HttpListenerException)
                {
                    break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _log.LogWarning("HTTP accept error: " + ex.Message);
                    continue;
                }

                try
                {
                    Handle(ctx);
                }
                catch (Exception ex)
                {
                    _log.LogWarning("HTTP handle error: " + ex.Message);
                    try
                    {
                        ctx.Response.StatusCode = 500;
                        ctx.Response.Close();
                    }
                    catch { /* ignore */ }
                }
            }
        }

        private void Handle(HttpListenerContext ctx)
        {
            var path = ctx.Request.Url.AbsolutePath.TrimEnd('/').ToLowerInvariant();
            if (string.IsNullOrEmpty(path))
            {
                path = "/";
            }

            if (path == "/health")
            {
                WriteJson(ctx, 200, "{\"ok\":true,\"plugin\":\"VibeGamer.Turmoil.Observer\",\"game\":\"Turmoil\",\"actions\":true,\"decisionHud\":true,\"planQueue\":true,\"timeControl\":true,\"scenarioScheduler\":true,\"playerRecorder\":true}");
                return;
            }

            if (path == "/state" && IsGet(ctx))
            {
                // Default: compact projection. ?views=full|field|wells|pipes|wagons|terrain|hud|actions|pending|excerpt
                // Terminal/excerpt responses also include cached post-game reviewTerrain when available.
                var views = CompactProjector.ParseViews(ctx.Request.Url.Query);
                var state = _hub.WaitForFreshState();
                var projected = CompactProjector.Project(state, views);
                WriteJson(ctx, 200, JsonConvert.SerializeObject(projected, new JsonSerializerSettings
                {
                    NullValueHandling = NullValueHandling.Ignore
                }));
                return;
            }

            if (path == "/actions" && IsPost(ctx))
            {
                HandleActions(ctx);
                return;
            }

            if (path == "/agent/decision" && IsPost(ctx))
            {
                HandleAgentDecision(ctx);
                return;
            }

            if (path == "/agent/llm_stats" && IsPost(ctx))
            {
                HandleAgentLlmStats(ctx);
                return;
            }

            if (path == "/scenario/start" && IsPost(ctx))
            {
                HandleScenarioStart(ctx);
                return;
            }

            if (path == "/scenario/status" && IsGet(ctx))
            {
                HandleScenarioStatus(ctx);
                return;
            }

            if (path == "/scenario/cancel" && IsPost(ctx))
            {
                HandleScenarioCancel(ctx);
                return;
            }

            if (path == "/record/start" && IsPost(ctx))
            {
                HandleRecordStart(ctx);
                return;
            }

            if (path == "/record/status" && IsGet(ctx))
            {
                HandleRecordStatus(ctx);
                return;
            }

            if (path == "/record/stop" && IsPost(ctx))
            {
                HandleRecordStop(ctx);
                return;
            }

            WriteJson(ctx, 404, "{\"error\":\"not_found\"}");
        }

        private void HandleRecordStart(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var request = JsonConvert.DeserializeObject<RecordStartRequest>(body ?? "{}");
                var response = PlayerActionRecorder.Instance.Start(request?.runId);
                WriteJson(ctx, 200, JsonConvert.SerializeObject(response));
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new RecordStartResponse
                {
                    ok = false,
                    status = "failed",
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private void HandleRecordStatus(HttpListenerContext ctx)
        {
            var query = ctx.Request.Url.Query ?? "";
            var runId = GetQueryParam(query, "runId");
            var sinceText = GetQueryParam(query, "since");
            var since = 0;
            if (!string.IsNullOrEmpty(sinceText))
            {
                int.TryParse(sinceText, out since);
            }

            var response = PlayerActionRecorder.Instance.Status(runId, since);
            WriteJson(ctx, 200, JsonConvert.SerializeObject(response, new JsonSerializerSettings
            {
                NullValueHandling = NullValueHandling.Ignore
            }));
        }

        private void HandleRecordStop(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var request = JsonConvert.DeserializeObject<RecordStopRequest>(body ?? "{}");
                var response = PlayerActionRecorder.Instance.Stop(request?.runId);
                WriteJson(ctx, 200, JsonConvert.SerializeObject(response));
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new RecordStartResponse
                {
                    ok = false,
                    status = "failed",
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private void HandleScenarioStart(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var request = JsonConvert.DeserializeObject<ScenarioStartRequest>(body ?? "{}");
                var response = ScenarioScheduler.Instance.Start(request);
                // Always HTTP 200 with ok flag so clients can read structured errors.
                WriteJson(ctx, 200, JsonConvert.SerializeObject(response));
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new ScenarioStartResponse
                {
                    ok = false,
                    status = "failed",
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private void HandleScenarioStatus(HttpListenerContext ctx)
        {
            var query = ctx.Request.Url.Query ?? "";
            var runId = GetQueryParam(query, "runId");
            var sinceText = GetQueryParam(query, "since");
            var since = 0;
            if (!string.IsNullOrEmpty(sinceText))
            {
                int.TryParse(sinceText, out since);
            }

            var response = ScenarioScheduler.Instance.Status(runId, since);
            WriteJson(ctx, 200, JsonConvert.SerializeObject(response, new JsonSerializerSettings
            {
                NullValueHandling = NullValueHandling.Ignore
            }));
        }

        private void HandleScenarioCancel(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var request = JsonConvert.DeserializeObject<ScenarioCancelRequest>(body ?? "{}");
                var response = ScenarioScheduler.Instance.Cancel(request?.runId);
                WriteJson(ctx, 200, JsonConvert.SerializeObject(response));
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new ScenarioStartResponse
                {
                    ok = false,
                    status = "failed",
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private static string GetQueryParam(string query, string key)
        {
            if (string.IsNullOrEmpty(query) || string.IsNullOrEmpty(key))
            {
                return null;
            }

            var q = query.TrimStart('?');
            foreach (var part in q.Split('&'))
            {
                var kv = part.Split(new[] { '=' }, 2);
                if (kv.Length != 2)
                {
                    continue;
                }

                if (string.Equals(Uri.UnescapeDataString(kv[0]), key, StringComparison.OrdinalIgnoreCase))
                {
                    return Uri.UnescapeDataString(kv[1] ?? "");
                }
            }

            return null;
        }

        private void HandleAgentDecision(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var decision = JsonConvert.DeserializeObject<AgentDecision>(body ?? "{}");
                if (decision == null || string.IsNullOrEmpty(decision.title))
                {
                    WriteJson(ctx, 400, "{\"ok\":false,\"error\":\"missing_title\"}");
                    return;
                }

                AgentDecisionBoard.Push(decision);
                WriteJson(ctx, 200, "{\"ok\":true}");
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new
                {
                    ok = false,
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private void HandleAgentLlmStats(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            try
            {
                var stats = JsonConvert.DeserializeObject<AgentLlmStats>(body ?? "{}");
                if (stats == null)
                {
                    WriteJson(ctx, 400, "{\"ok\":false,\"error\":\"invalid_stats\"}");
                    return;
                }

                AgentLlmStatsBoard.Set(stats);
                WriteJson(ctx, 200, "{\"ok\":true}");
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new
                {
                    ok = false,
                    error = "invalid_json",
                    detail = ex.Message
                }));
            }
        }

        private void HandleActions(HttpListenerContext ctx)
        {
            string body;
            using (var reader = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }

            ActionBatchRequest batch;
            try
            {
                batch = JsonConvert.DeserializeObject<ActionBatchRequest>(body ?? "{}");
            }
            catch (Exception ex)
            {
                WriteJson(ctx, 400, JsonConvert.SerializeObject(new
                {
                    ok = false,
                    error = "invalid_json",
                    detail = ex.Message
                }));
                return;
            }

            var actions = batch?.actions ?? new List<Newtonsoft.Json.Linq.JObject>();
            var results = _actionQueue.EnqueueAndWait(actions, timeoutMs: 10000);
            var allOk = true;
            foreach (var r in results)
            {
                if (r == null || !r.ok)
                {
                    allOk = false;
                    break;
                }
            }

            // Refresh state after mutations so the next GET is current.
            _hub.RequestRefresh();

            var response = new ActionBatchResponse
            {
                ok = allOk,
                results = results
            };
            WriteJson(ctx, 200, JsonConvert.SerializeObject(response));
        }

        private static bool IsGet(HttpListenerContext ctx)
        {
            return string.Equals(ctx.Request.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsPost(HttpListenerContext ctx)
        {
            return string.Equals(ctx.Request.HttpMethod, "POST", StringComparison.OrdinalIgnoreCase);
        }

        private static void WriteJson(HttpListenerContext ctx, int status, string json)
        {
            var bytes = Encoding.UTF8.GetBytes(json ?? "{}");
            ctx.Response.StatusCode = status;
            ctx.Response.ContentType = "application/json; charset=utf-8";
            // Allow local agent CORS if browser tools are used later.
            ctx.Response.Headers["Access-Control-Allow-Origin"] = "*";
            ctx.Response.ContentLength64 = bytes.Length;
            ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
            ctx.Response.OutputStream.Close();
        }

        public void Dispose()
        {
            _running = false;
            try { _listener?.Stop(); } catch { /* ignore */ }
            try { _listener?.Close(); } catch { /* ignore */ }
            _listener = null;
        }
    }
}
