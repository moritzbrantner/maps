// Maps-side reading of the `maps-mixed-layer-journey-v1` parent comparison (#170 Fast).
// Moonlight owns each round's verdict and runtime-profiler owns comparability; this
// module only combines them and never turns missing or incomparable evidence into a pass.

export type MixedLayerOutcome = "passed" | "failed" | "inconclusive";

/** The subset of `maps.mixed-layer-journey-observation/v1` this evaluation reads. */
export type MixedLayerJourneySample = {
  implementation: string;
  scenarioId: string;
  backend: string | null;
  viewport: { width: number; height: number } | null;
  phases: Record<
    string,
    { durationMs: number; frameIntervalsMs: { p95: number | null }; longTasks: { count: number } }
  >;
  picks: { count: number; latencyMs: { p50: number | null } };
};

export type MixedLayerRound = {
  /** Capture order within the round, e.g. `["reference", "candidate"]`. */
  order: readonly string[];
  /** Moonlight's `agent.evaluation-result/v1` outcome, verbatim. */
  moonlightOutcome: string;
  moonlightSummary: string;
  runtimeScore: number | null;
};

export const MIXED_LAYER_MINIMUM_ROUNDS = 2;

/**
 * Passed needs every interleaved round passed by Moonlight, strictly comparable browser
 * evidence and the same journey on both revisions. Any Moonlight failure fails; everything
 * else, including an outcome this module does not know, is inconclusive.
 */
export function combineMixedLayerOutcome(input: {
  browserComparability: string;
  rounds: readonly MixedLayerRound[];
  sameWorkload: boolean;
}): { outcome: MixedLayerOutcome; reasons: string[] } {
  const failed = input.rounds.filter((round) => round.moonlightOutcome === "failed");
  if (failed.length > 0) {
    return { outcome: "failed", reasons: failed.map((round) => round.moonlightSummary) };
  }
  const reasons: string[] = [];
  if (input.rounds.length < MIXED_LAYER_MINIMUM_ROUNDS) {
    reasons.push(`fewer than ${MIXED_LAYER_MINIMUM_ROUNDS} parent/candidate rounds were captured`);
  }
  const first = new Set(input.rounds.map((round) => round.order[0]));
  if (!first.has("reference") || !first.has("candidate")) {
    reasons.push("parent and candidate captures were not interleaved in both orders");
  }
  for (const [index, round] of input.rounds.entries()) {
    if (round.moonlightOutcome !== "passed") {
      reasons.push(
        `round ${index + 1} Moonlight outcome ${round.moonlightOutcome}: ${round.moonlightSummary}`,
      );
    }
  }
  if (input.browserComparability !== "comparable") {
    reasons.push(`browser evidence is ${input.browserComparability}, not comparable`);
  }
  if (!input.sameWorkload) {
    reasons.push("parent and candidate did not run the same journey on the same backend");
  }
  return { outcome: reasons.length === 0 ? "passed" : "inconclusive", reasons };
}

/**
 * The journey is the candidate's own driver for both revisions, so the workload matches
 * when every sample ran the same scenario and phases at the same viewport, on the same
 * backend, and observed the same pointer interactions. Work counters and timings are what
 * the comparison measures and may differ.
 */
export function sameMixedLayerWorkload(
  reference: readonly MixedLayerJourneySample[],
  candidate: readonly MixedLayerJourneySample[],
): boolean {
  const shape = (sample: MixedLayerJourneySample) =>
    JSON.stringify([
      sample.scenarioId,
      sample.backend,
      sample.viewport,
      Object.keys(sample.phases),
      sample.picks.count,
    ]);
  const shapes = new Set([...reference, ...candidate].map(shape));
  return reference.length > 0 && reference.length === candidate.length && shapes.size === 1;
}

export function median(values: readonly number[]): number | null {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0 || sorted.length !== values.length) return null;
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Medians over one revision's measured journeys; raw samples stay in the evidence. */
export function summarizeMixedLayerJourneys(samples: readonly MixedLayerJourneySample[]) {
  const phaseNames = samples[0] ? Object.keys(samples[0].phases) : [];
  const phase = (name: string, read: (entry: MixedLayerJourneySample["phases"][string]) => number | null) =>
    median(samples.map((sample) => read(sample.phases[name]!) ?? Number.NaN));
  return {
    samples: samples.length,
    pickLatencyP50Ms: median(samples.map((sample) => sample.picks.latencyMs.p50 ?? Number.NaN)),
    phases: Object.fromEntries(
      phaseNames.map((name) => [
        name,
        {
          durationMs: phase(name, (entry) => entry?.durationMs ?? null),
          frameIntervalP95Ms: phase(name, (entry) => entry?.frameIntervalsMs.p95 ?? null),
          longTasks: phase(name, (entry) => entry?.longTasks.count ?? null),
        },
      ]),
    ),
  };
}
