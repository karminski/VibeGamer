using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using UnityEngine;

namespace VibeGamer.Turmoil.Observer.Hud
{
    /// <summary>
    /// IMGUI chat-bubble overlay for structured agent decisions.
    /// </summary>
    public sealed class AgentDecisionHud : MonoBehaviour
    {
        private Font _font;
        private GUIStyle _bubbleStyle;
        private GUIStyle _titleStyle;
        private GUIStyle _bodyStyle;
        private GUIStyle _metaStyle;
        private GUIStyle _statsStyle;
        private Texture2D _bubbleTex;
        private bool _stylesReady;

        private void Awake()
        {
            DontDestroyOnLoad(gameObject);
            TryLoadFont();
        }

        private void TryLoadFont()
        {
            try
            {
                _font = Font.CreateDynamicFontFromOSFont(
                    new[]
                    {
                        "Microsoft YaHei UI",
                        "Microsoft YaHei",
                        "SimHei",
                        "Noto Sans CJK SC",
                        "Arial Unicode MS",
                        "Arial"
                    },
                    15);
            }
            catch
            {
                _font = null;
            }
        }

        private void EnsureStyles()
        {
            if (_stylesReady)
            {
                return;
            }

            _bubbleTex = MakeTex(4, 4, new Color(0.08f, 0.1f, 0.14f, 0.82f));

            _bubbleStyle = new GUIStyle(GUI.skin.box)
            {
                normal = { background = _bubbleTex, textColor = Color.white },
                padding = new RectOffset(12, 12, 10, 10),
                margin = new RectOffset(0, 0, 6, 6),
                wordWrap = true,
                alignment = TextAnchor.UpperLeft
            };

            _titleStyle = new GUIStyle(GUI.skin.label)
            {
                fontStyle = FontStyle.Bold,
                fontSize = 15,
                normal = { textColor = new Color(0.95f, 0.92f, 0.75f, 1f) },
                wordWrap = true
            };

            _bodyStyle = new GUIStyle(GUI.skin.label)
            {
                fontSize = 13,
                normal = { textColor = new Color(0.92f, 0.93f, 0.95f, 1f) },
                wordWrap = true
            };

            _metaStyle = new GUIStyle(GUI.skin.label)
            {
                fontSize = 11,
                normal = { textColor = new Color(0.65f, 0.72f, 0.8f, 1f) },
                wordWrap = true
            };

            _statsStyle = new GUIStyle(GUI.skin.label)
            {
                fontSize = 11,
                normal = { textColor = new Color(0.55f, 0.85f, 0.72f, 1f) },
                wordWrap = true
            };

            if (_font != null)
            {
                _bubbleStyle.font = _font;
                _titleStyle.font = _font;
                _bodyStyle.font = _font;
                _metaStyle.font = _font;
                _statsStyle.font = _font;
            }

            _stylesReady = true;
        }

        private void OnGUI()
        {
            EnsureStyles();
            var items = AgentDecisionBoard.Snapshot();
            var stats = AgentLlmStatsBoard.Snapshot();
            var statsLine = BuildStatsLine(stats);

            if (items.Count == 0 && string.IsNullOrEmpty(statsLine))
            {
                return;
            }

            const float width = 360f;
            const float margin = 16f;
            var x = margin;
            var y = Screen.height - margin;

            if (!string.IsNullOrEmpty(statsLine))
            {
                var statsH = _statsStyle.CalcHeight(new GUIContent(statsLine), width - 24f);
                var boxH = 12f + statsH;
                y -= boxH;
                GUI.Box(new Rect(x, y, width, boxH), GUIContent.none, _bubbleStyle);
                GUI.Label(new Rect(x + 12f, y + 6f, width - 24f, statsH), statsLine, _statsStyle);
                y -= 8f;
            }

            // Draw from newest at bottom upward (above the stats footer).
            for (var i = items.Count - 1; i >= 0; i--)
            {
                var d = items[i];
                var body = BuildBody(d);
                var titleH = _titleStyle.CalcHeight(new GUIContent(d.title ?? ""), width - 24f);
                var bodyH = _bodyStyle.CalcHeight(new GUIContent(body), width - 24f);
                var meta = BuildMeta(d);
                var metaH = string.IsNullOrEmpty(meta)
                    ? 0f
                    : _metaStyle.CalcHeight(new GUIContent(meta), width - 24f);
                var h = 16f + titleH + 4f + bodyH + (metaH > 0 ? 6f + metaH : 0f);
                y -= h + 8f;
                if (y < 80f)
                {
                    break;
                }

                GUI.Box(new Rect(x, y, width, h), GUIContent.none, _bubbleStyle);
                var ty = y + 8f;
                GUI.Label(new Rect(x + 12f, ty, width - 24f, titleH), d.title ?? "决策", _titleStyle);
                ty += titleH + 4f;
                GUI.Label(new Rect(x + 12f, ty, width - 24f, bodyH), body, _bodyStyle);
                if (metaH > 0)
                {
                    ty += bodyH + 6f;
                    GUI.Label(new Rect(x + 12f, ty, width - 24f, metaH), meta, _metaStyle);
                }
            }
        }

        private static string BuildStatsLine(AgentLlmStats stats)
        {
            if (stats == null)
            {
                return null;
            }

            var total = stats.totalTokens;
            if (total <= 0)
            {
                total = Math.Max(0, stats.prefillTokens) + Math.Max(0, stats.decodeTokens);
            }

            if (total <= 0 &&
                !stats.prefillTokPerSec.HasValue &&
                !stats.decodeTokPerSec.HasValue)
            {
                return null;
            }

            var parts = new List<string>();
            parts.Add("消耗 " + total.ToString(CultureInfo.InvariantCulture) + " tok");
            if (stats.prefillTokPerSec.HasValue)
            {
                parts.Add(
                    "prefill " +
                    stats.prefillTokPerSec.Value.ToString("0.#", CultureInfo.InvariantCulture) +
                    " TPS");
            }

            if (stats.decodeTokPerSec.HasValue)
            {
                parts.Add(
                    "decode " +
                    stats.decodeTokPerSec.Value.ToString("0.#", CultureInfo.InvariantCulture) +
                    " TPS");
            }

            if (stats.step > 0)
            {
                parts.Add("步骤 " + stats.step.ToString(CultureInfo.InvariantCulture));
            }

            return string.Join("  |  ", parts);
        }

        private static string BuildBody(AgentDecision d)
        {
            var sb = new StringBuilder();
            if (!string.IsNullOrEmpty(d.goal))
            {
                sb.Append(d.goal);
            }

            if (!string.IsNullOrEmpty(d.why))
            {
                if (sb.Length > 0)
                {
                    sb.Append('\n');
                }

                sb.Append("原因：").Append(d.why);
            }

            return sb.Length > 0 ? sb.ToString() : "（无正文）";
        }

        private static string BuildMeta(AgentDecision d)
        {
            var parts = new List<string>();
            if (d.step > 0)
            {
                parts.Add("步骤 " + d.step);
            }

            if (!string.IsNullOrEmpty(d.mood))
            {
                parts.Add(d.mood);
            }

            if (d.actions != null && d.actions.Length > 0)
            {
                parts.Add(string.Join(" · ", d.actions));
            }

            if (!string.IsNullOrEmpty(d.at))
            {
                parts.Add(d.at);
            }

            return string.Join("  |  ", parts);
        }

        private static Texture2D MakeTex(int w, int h, Color col)
        {
            var pix = new Color[w * h];
            for (var i = 0; i < pix.Length; i++)
            {
                pix[i] = col;
            }

            var tex = new Texture2D(w, h, TextureFormat.RGBA32, false);
            tex.SetPixels(pix);
            tex.Apply();
            return tex;
        }

        private void OnDestroy()
        {
            if (_bubbleTex != null)
            {
                Destroy(_bubbleTex);
            }
        }
    }
}
