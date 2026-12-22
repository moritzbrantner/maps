// Maps-side reading of a compared browser journey (#170, #172 Fast). Moonlight owns each
// round's verdict and runtime-profiler owns comparability; this module only combines them
// and never turns missing or incomparable evidence into a pass.

export type JourneyOutcome = "passed" | "failed" | "inconclusive";

/** What every compared journey observes; each journey adds its own work and latencies. */
export type JourneySample = {
  implementation: string;
  scenarioId: string;
  backend: string | null;
  viewport: { width: number; height: number } | null;
  phases: Record<
    string,
    { durationMs: number; frameIntervalsMs: { p95: number | null }; longTasks: { count: number } }
  >;
};

export type JourneyRound = {
  /** Capture order within the round, e.g. `["reference", "candidate"]`. */
  order: readonly string[];
  /** Moonlight's `agent.evaluation-result/v1` outcome, verbatim. */
  moonlightOutcome: string;
  moonlightSummary: string;
  runtimeScore: number | null;
};

export const JOURNEY_MINIMUM_ROUNDS = 2;

/**
 * Passed needs every interleaved round passed by Moonlight, strictly comparable browser
 * evidence and the same journey on both sides. Any Moonlight failure fails; everything
 * else, including an outcome this module does not know, is inconclusive.
 */
export function combineJourneyOutcome(input: {
  browserComparability: string;
  rounds: readonly JourneyRound[];
  sameWorkload: boolean;
}): { outcome: JourneyOutcome; reasons: string[] } {
  const failed = input.rounds.filter((round) => round.moonlightOutcome === "failed");
  if (failed.length > 0) {
    return { outcome: "failed", reasons: failed.map((round) => round.moonlightSummary) };
  }
  const reasons: string[] = [];
  if (input.rounds.length < JOURNEY_MINIMUM_ROUNDS) {
    reasons.push(
      `fewer than ${JOURNEY_MINIMUM_ROUNDS} reference/candidate rounds were captured`,
    );
  }
  const first = new Set(input.rounds.map((round) => round.order[0]));
  if (!first.has("reference") || !first.has("candidate")) {
    reasons.push("reference and candidate captures were not interleaved in both orders");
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
    reasons.push("reference and candidate did not run the same journey on the same backend");
  }
  return { outcome: reasons.length === 0 ? "passed" : "inconclusive", reasons };
}

/**
 * The journey is the candidate's own driver for both sides, so the workload matches when
 * every sample ran the same scenario and phases at the same viewport and performed the same
 * `inputs` (the journey's interaction counts). Each side must stay on one backend, and two
 * revisions must share it; another implementation (`acrossImplementations`) draws on its own.
 * Work counters and timings are what the comparison measures and may differ.
 */
export function sameJourneyWorkload<Sample extends JourneySample>(
  reference: readonly Sample[],
  candidate: readonly Sample[],
  inputs: (sample: Sample) => unknown,
  { acrossImplementations = false }: { acrossImplementations?: boolean } = {},
): boolean {
  const shape = (sample: Sample) =>
    JSON.stringify([
      sample.scenarioId,
      sample.viewport,
      Object.keys(sample.phases),
      inputs(sample),
    ]);
  const shapes = new Set([...reference, ...candidate].map(shape));
  const backends = (samples: readonly Sample[]) => new Set(samples.map((sample) => sample.backend));
  const sameBackend = acrossImplementations
    ? backends(reference).size === 1 && backends(candidate).size === 1
    : backends([...reference, ...candidate]).size === 1;
  return (
    reference.length > 0 &&
    reference.length === candidate.length &&
    shapes.size === 1 &&
    sameBackend
  );
}

/** Null when any value is missing: a partial median would hide the gap. */
export function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((value) => Number.isFinite(value)) as number[];
  if (sorted.length === 0 || sorted.length !== values.length) return null;
  sorted.sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Medians over one side's measured journeys; raw samples stay in the evidence. */
export function summarizeJourneys<Sample extends JourneySample>(
  samples: readonly Sample[],
  latencies: Record<string, (sample: Sample) => number | null>,
) {
  const phaseNames = samples[0] ? Object.keys(samples[0].phases) : [];
  const phase = (
    name: string,
    read: (entry: JourneySample["phases"][string]) => number | null,
  ) =>
    median(
      samples.map((sample) => {
        const entry = sample.phases[name];
        return entry ? read(entry) : null;
      }),
    );
  return {
    samples: samples.length,
    latencies: Object.fromEntries(
      Object.entries(latencies).map(([name, read]) => [name, median(samples.map(read))]),
    ) as Record<string, number | null>,
    phases: Object.fromEntries(
      phaseNames.map((name) => [
        name,
        {
          durationMs: phase(name, (entry) => entry.durationMs),
          frameIntervalP95Ms: phase(name, (entry) => entry.frameIntervalsMs.p95),
          longTasks: phase(name, (entry) => entry.longTasks.count),
        },
      ]),
    ),
  };
}
