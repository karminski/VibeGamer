using System.Collections.Generic;
using Turmoil;

namespace VibeGamer.Turmoil.Observer.State
{
    /// <summary>
    /// Compact OilField loan intel for agent cash decisions (no Finance Menu UI).
    /// </summary>
    internal static class LoanIntelBuilder
    {
        private const int MaxLoanUnits = 100;

        internal static Dictionary<string, object> Build(Level level)
        {
            var empty = new Dictionary<string, object>
            {
                ["unit"] = 0f,
                ["monthlyInterest"] = 0f,
                ["interestFactor"] = 0f,
                ["debt"] = 0f,
                ["interest"] = 0f,
                ["totalDebt"] = 0f,
                ["currentRate"] = 0f,
                ["unitsTaken"] = 0,
                ["maxUnits"] = MaxLoanUnits,
                ["remainingUnits"] = 0,
                ["canLoan"] = false
            };

            if (level?.Data == null || level.Config == null)
            {
                return empty;
            }

            var unit = (float)level.Config.LoanUnitAmount;
            var debt = (float)(Fix64)level.Data.Debt;
            var interest = (float)(Fix64)level.Data.Interest;
            var unitsTaken = unit > 0f ? (int)(debt / unit + 0.0001f) : 0;
            if (unitsTaken < 0)
            {
                unitsTaken = 0;
            }

            if (unitsTaken > MaxLoanUnits)
            {
                unitsTaken = MaxLoanUnits;
            }

            var remaining = MaxLoanUnits - unitsTaken;
            return new Dictionary<string, object>
            {
                ["unit"] = unit,
                ["monthlyInterest"] = (float)level.Config.LoanMonthlyInterest,
                ["interestFactor"] = (float)level.Config.LoanInterestFactor,
                ["debt"] = debt,
                ["interest"] = interest,
                ["totalDebt"] = (float)(Fix64)level.TotalDebt,
                ["currentRate"] = (float)level.CurrentLoanInterestRate,
                ["unitsTaken"] = unitsTaken,
                ["maxUnits"] = MaxLoanUnits,
                ["remainingUnits"] = remaining,
                ["canLoan"] = level.CanLoan()
            };
        }
    }
}
