using System;
using System.Collections.Generic;
using System.Threading;
using Newtonsoft.Json.Linq;

namespace VibeGamer.Turmoil.Observer.Action
{
    /// <summary>
    /// HTTP thread enqueues work; Unity main thread executes and signals completion.
    /// </summary>
    public sealed class ActionQueue
    {
        private readonly object _gate = new object();
        private readonly Queue<PendingBatch> _pending = new Queue<PendingBatch>();

        private sealed class PendingBatch
        {
            public List<JObject> Actions;
            public List<ActionResultDto> Results;
            public ManualResetEventSlim Done = new ManualResetEventSlim(false);
            public Exception Error;
        }

        public List<ActionResultDto> EnqueueAndWait(List<JObject> actions, int timeoutMs)
        {
            var item = new PendingBatch
            {
                Actions = actions ?? new List<JObject>()
            };

            lock (_gate)
            {
                _pending.Enqueue(item);
            }

            if (!item.Done.Wait(timeoutMs))
            {
                return new List<ActionResultDto>
                {
                    new ActionResultDto
                    {
                        id = null,
                        op = null,
                        ok = false,
                        error = "timeout",
                        detail = "main_thread_did_not_process_within_" + timeoutMs + "ms"
                    }
                };
            }

            if (item.Error != null)
            {
                return new List<ActionResultDto>
                {
                    new ActionResultDto
                    {
                        ok = false,
                        error = "executor_exception",
                        detail = item.Error.GetType().Name + ": " + item.Error.Message
                    }
                };
            }

            return item.Results ?? new List<ActionResultDto>();
        }

        /// <summary>Must run on Unity main thread.</summary>
        public void TickMainThread(ActionExecutor executor)
        {
            PendingBatch item = null;
            lock (_gate)
            {
                if (_pending.Count > 0)
                {
                    item = _pending.Dequeue();
                }
            }

            if (item == null)
            {
                return;
            }

            try
            {
                item.Results = executor.ExecuteBatch(item.Actions);
            }
            catch (Exception ex)
            {
                item.Error = ex;
                Plugin.Log?.LogWarning("Action batch failed: " + ex);
            }
            finally
            {
                item.Done.Set();
            }
        }
    }
}
