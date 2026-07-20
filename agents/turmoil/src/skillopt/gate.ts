/**
 * SkillOpt-style selection gate: accept only on strict improvement.
 * Tie → reject (no promote).
 */

export interface GateScores {
  selectionScore: number | null;
  hiddenScore: number | null;
}

export interface GateDecision {
  accept: boolean;
  reason: string;
  baseline: GateScores;
  candidate: GateScores;
  hiddenRegression: number | null;
}

export interface GateOptions {
  /** Max allowed relative drop in hidden score vs baseline (e.g. 0.05 = 5%). */
  hiddenRegressionMax: number;
  /** When baseline has no selection score, allow bootstrap accept. */
  allowBootstrap: boolean;
}

export function evaluateSelectionGate(
  baseline: GateScores,
  candidate: GateScores,
  options: GateOptions,
): GateDecision {
  const hiddenRegression = computeHiddenRegression(
    baseline.hiddenScore,
    candidate.hiddenScore,
  );

  if (
    hiddenRegression != null &&
    hiddenRegression > options.hiddenRegressionMax
  ) {
    return {
      accept: false,
      reason: `hidden_regression=${hiddenRegression.toFixed(3)} > max=${options.hiddenRegressionMax}`,
      baseline,
      candidate,
      hiddenRegression,
    };
  }

  if (baseline.selectionScore == null) {
    if (options.allowBootstrap && candidate.selectionScore != null) {
      return {
        accept: true,
        reason: "bootstrap_first_best",
        baseline,
        candidate,
        hiddenRegression,
      };
    }
    if (options.allowBootstrap && candidate.selectionScore == null) {
      // Still allow first artifact if content was produced (score unknown).
      return {
        accept: true,
        reason: "bootstrap_unscored",
        baseline,
        candidate,
        hiddenRegression,
      };
    }
    return {
      accept: false,
      reason: "baseline_unscored_no_bootstrap",
      baseline,
      candidate,
      hiddenRegression,
    };
  }

  if (candidate.selectionScore == null) {
    return {
      accept: false,
      reason: "candidate_unscored",
      baseline,
      candidate,
      hiddenRegression,
    };
  }

  // Strict greater-than (SkillOpt: tie rejects).
  if (candidate.selectionScore > baseline.selectionScore) {
    return {
      accept: true,
      reason: `selection ${candidate.selectionScore.toFixed(3)} > ${baseline.selectionScore.toFixed(3)}`,
      baseline,
      candidate,
      hiddenRegression,
    };
  }

  if (candidate.selectionScore === baseline.selectionScore) {
    return {
      accept: false,
      reason: "selection_tie_reject",
      baseline,
      candidate,
      hiddenRegression,
    };
  }

  return {
    accept: false,
    reason: `selection ${candidate.selectionScore.toFixed(3)} <= ${baseline.selectionScore.toFixed(3)}`,
    baseline,
    candidate,
    hiddenRegression,
  };
}

/**
 * Candidate selection proxy: prefer harvest selectionProxy, else
 * baseline + small epsilon from edit count (dry-run only — prefer real proxy).
 */
export function scoreCandidate(opts: {
  harvestSelectionProxy: number | null;
  harvestHiddenMean: number | null;
  editCount: number;
  antiPatternCount: number;
}): GateScores {
  let selection = opts.harvestSelectionProxy;
  if (selection == null) {
    // Weak offline proxy: more anti-patterns absorbed → slight uplift signal.
    selection = opts.antiPatternCount > 0 ? opts.antiPatternCount * 0.01 : null;
  } else {
    // Reward absorbing failures without claiming huge gains.
    selection = selection + Math.min(0.5, opts.antiPatternCount * 0.05);
  }
  return {
    selectionScore: selection,
    hiddenScore: opts.harvestHiddenMean,
  };
}

function computeHiddenRegression(
  baseline: number | null,
  candidate: number | null,
): number | null {
  if (baseline == null || candidate == null) return null;
  if (baseline <= 0) {
    return candidate < baseline ? 1 : 0;
  }
  if (candidate >= baseline) return 0;
  return (baseline - candidate) / Math.abs(baseline);
}
