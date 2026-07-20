using System.Collections.Generic;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace VibeGamer.Turmoil.Observer.Record
{
    public sealed class RecordStartRequest
    {
        [JsonProperty("runId")]
        public string runId { get; set; }
    }

    public sealed class RecordStopRequest
    {
        [JsonProperty("runId")]
        public string runId { get; set; }
    }

    public sealed class RecordStartResponse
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

    public sealed class RecordedActionDto
    {
        [JsonProperty("seq")]
        public int seq { get; set; }

        [JsonProperty("at")]
        public string at { get; set; }

        [JsonProperty("day")]
        public int day { get; set; }

        [JsonProperty("frame")]
        public int frame { get; set; }

        [JsonProperty("tick")]
        public int tick { get; set; }

        [JsonProperty("op")]
        public string op { get; set; }

        [JsonProperty("mapped")]
        public bool mapped { get; set; }

        [JsonProperty("action")]
        public JObject action { get; set; }

        [JsonProperty("raw")]
        public string raw { get; set; }

        [JsonProperty("skipped")]
        public string skipped { get; set; }
    }

    public sealed class RecordStatusResponse
    {
        [JsonProperty("ok")]
        public bool ok { get; set; }

        [JsonProperty("runId")]
        public string runId { get; set; }

        [JsonProperty("status")]
        public string status { get; set; }

        [JsonProperty("screen")]
        public string screen { get; set; }

        [JsonProperty("seed")]
        public string seed { get; set; }

        [JsonProperty("error")]
        public string error { get; set; }

        [JsonProperty("nextSeq")]
        public int nextSeq { get; set; }

        [JsonProperty("actionCount")]
        public int actionCount { get; set; }

        [JsonProperty("actions")]
        public List<RecordedActionDto> actions { get; set; }
    }
}
