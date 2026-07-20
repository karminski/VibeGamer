using System.Collections.Generic;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using VibeGamer.Turmoil.Observer.Action;
using VibeGamer.Turmoil.Observer.Hud;

namespace VibeGamer.Turmoil.Observer.Scenario
{
    public sealed class ScenarioStartRequest
    {
        [JsonProperty("runId")]
        public string runId { get; set; }

        [JsonProperty("scenarioId")]
        public string scenarioId { get; set; }

        [JsonProperty("seed")]
        public string seed { get; set; }

        /// <summary>
        /// When true, failed steps wait 500ms (unscaled) and retry until success instead of fail-fast.
        /// </summary>
        [JsonProperty("retryOnFail")]
        public bool retryOnFail { get; set; }

        [JsonProperty("steps")]
        public List<ScenarioStepDto> steps { get; set; }
    }

    public sealed class ScenarioStepDto
    {
        [JsonProperty("id")]
        public string id { get; set; }

        [JsonProperty("after")]
        public List<string> after { get; set; }

        [JsonProperty("when")]
        public string when { get; set; }

        [JsonProperty("decision")]
        public AgentDecision decision { get; set; }

        [JsonProperty("actions")]
        public List<JObject> actions { get; set; }
    }

    public sealed class ScenarioCancelRequest
    {
        [JsonProperty("runId")]
        public string runId { get; set; }
    }

    public sealed class ScenarioStartResponse
    {
        [JsonProperty("ok")]
        public bool ok { get; set; }

        [JsonProperty("runId")]
        public string runId { get; set; }

        [JsonProperty("status")]
        public string status { get; set; }

        [JsonProperty("error")]
        public string error { get; set; }

        [JsonProperty("detail")]
        public string detail { get; set; }
    }

    public sealed class ScenarioStatusResponse
    {
        [JsonProperty("ok")]
        public bool ok { get; set; }

        [JsonProperty("runId")]
        public string runId { get; set; }

        [JsonProperty("scenarioId")]
        public string scenarioId { get; set; }

        [JsonProperty("seed")]
        public string seed { get; set; }

        [JsonProperty("status")]
        public string status { get; set; }

        [JsonProperty("paused")]
        public bool paused { get; set; }

        [JsonProperty("error")]
        public string error { get; set; }

        [JsonProperty("nextSeq")]
        public int nextSeq { get; set; }

        [JsonProperty("events")]
        public List<ScenarioEventDto> events { get; set; }

        [JsonProperty("steps")]
        public List<ScenarioStepStatusDto> steps { get; set; }
    }

    public sealed class ScenarioStepStatusDto
    {
        [JsonProperty("id")]
        public string id { get; set; }

        [JsonProperty("status")]
        public string status { get; set; }

        [JsonProperty("when")]
        public string when { get; set; }

        [JsonProperty("dayPlusTarget")]
        public int? dayPlusTarget { get; set; }

        [JsonProperty("retryCount")]
        public int retryCount { get; set; }
    }

    public sealed class ScenarioEventDto
    {
        [JsonProperty("seq")]
        public int seq { get; set; }

        [JsonProperty("kind")]
        public string kind { get; set; }

        [JsonProperty("stepId")]
        public string stepId { get; set; }

        [JsonProperty("at")]
        public string at { get; set; }

        [JsonProperty("frame")]
        public int frame { get; set; }

        [JsonProperty("day")]
        public int? day { get; set; }

        [JsonProperty("when")]
        public string when { get; set; }

        [JsonProperty("decision")]
        public AgentDecision decision { get; set; }

        [JsonProperty("actions")]
        public List<JObject> actions { get; set; }

        [JsonProperty("results")]
        public List<ActionResultDto> results { get; set; }

        [JsonProperty("before")]
        public object before { get; set; }

        [JsonProperty("after")]
        public object after { get; set; }

        [JsonProperty("error")]
        public string error { get; set; }

        [JsonProperty("detail")]
        public string detail { get; set; }
    }
}
