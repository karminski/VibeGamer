using System.Globalization;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Preserves the fixed-width menu seed text across scene transitions.
    /// </summary>
    internal static class SeedIdentity
    {
        internal static string CanonicalText { get; private set; }

        internal static bool Capture(string raw, int expectedLength)
        {
            var text = SingleGameReader.SanitizeSeed(raw);
            if (expectedLength <= 0 || text.Length != expectedLength)
            {
                return false;
            }

            CanonicalText = text;
            return true;
        }

        internal static void ApplyRuntime(GameState state, ulong value)
        {
            var numeric = value.ToString(CultureInfo.InvariantCulture);
            var canonical = CanonicalMatchesValue(CanonicalText, value)
                ? CanonicalText
                : numeric.PadLeft(10, '0');
            state.values["seed"] = canonical;
            state.values["seedText"] = canonical;
            state.values["seedValue"] = numeric;
            state.raw["seedReconstructed"] = !CanonicalMatchesValue(CanonicalText, value);
        }

        private static bool CanonicalMatchesValue(string text, ulong value)
        {
            return !string.IsNullOrEmpty(text)
                   && ulong.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
                   && parsed == value;
        }
    }
}
