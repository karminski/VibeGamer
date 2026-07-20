using System.Collections.Generic;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace VibeGamer.Turmoil.Observer.Action
{
    public sealed class ActionBatchRequest
    {
        [JsonProperty("actions")]
        public List<JObject> actions { get; set; }
    }

    public sealed class ActionResultDto
    {
        [JsonProperty("id")]
        public string id { get; set; }

        [JsonProperty("op")]
        public string op { get; set; }

        [JsonProperty("ok")]
        public bool ok { get; set; }

        [JsonProperty("error")]
        public string error { get; set; }

        [JsonProperty("detail")]
        public string detail { get; set; }
    }

    public sealed class ActionBatchResponse
    {
        [JsonProperty("results")]
        public List<ActionResultDto> results { get; set; }

        [JsonProperty("ok")]
        public bool ok { get; set; }
    }
}
