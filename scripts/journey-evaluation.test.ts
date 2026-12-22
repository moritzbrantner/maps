import assert from "node:assert/strict";
import { test } from "node:test";

import {
  combineJourneyOutcome,
  sameJourneyWorkload,
  summarizeJourneys,
  type JourneyRound,
  type JourneySample,
} from "./journey-evaluation.ts";

const round = (first: string, moonlightOutcome = "passed"): JourneyRound => ({
  order: first === "reference" ? ["reference", "candidate"] : ["candidate", "reference"],
  moonlightOutcome,
  moonlightSummary: `summary ${moonlightOutcome}`,
  runtimeScore: 90,
});
const interleaved = [round("reference"), round("candidate")];

const phases = (names: string[], durationMs: number): JourneySample["phases"] =>
  Object.fromEntries(
    names.map((name, index) => [
      name,
      {
        durationMs: index === 0 ? durationMs : 100,
        frameIntervalsMs: { p95: 16.7 },
        longTasks: { count: 0 },
      },
    ]),
  );

type PickSample = JourneySample & { picks: number; pickMs: number | null };
/** A pointer journey, like `mixed-layer-journey-v1`: its inputs are observed picks. */
const pickSample = (
  implementation: string,
  durationMs: number,
  { backend = "canvas2d", picks = 15 }: { backend?: string; picks?: number } = {},
): PickSample => ({
  implementation,
  scenarioId: "mixed-layer-journey-v1",
  backend,
  viewport: { width: 1280, height: 720 },
  phases: phases(["camera", "hover", "teardown"], durationMs),
  picks,
  pickMs: 4,
});

type CommitSample = JourneySample & { commits: string[]; commitMs: number };
/** A clock journey, like `temporal-playback-journey-v1`: its inputs are labelled commits. */
const commitSample = (
  implementation: string,
  commitMs: number,
  commits = ["seek-800", "seek-120"],
): CommitSample => ({
  implementation,
  scenarioId: "temporal-playback-journey-v1",
  backend: "canvas2d",
  viewport: { width: 1280, height: 720 },
  phases: phases(["playback", "seek"], 3000),
  commits,
  commitMs,
});

test("only interleaved, comparable, Moonlight-passed rounds over one workload pass", () => {
  const passing = { browserComparability: "comparable", rounds: interleaved, sameWorkload: true };
  assert.deepEqual(combineJourneyOutcome(passing), { outcome: "passed", reasons: [] });
  for (const [patch, reason] of [
    [{ rounds: [round("reference")] }, /fewer than 2/],
    [{ rounds: [round("reference"), round("reference")] }, /not interleaved/],
    [
      { rounds: [round("reference"), round("candidate", "inconclusive")] },
      /round 2 Moonlight outcome inconclusive/,
    ],
    [{ browserComparability: "incomparable" }, /browser evidence is incomparable/],
    [{ sameWorkload: false }, /same journey/],
  ] as const) {
    const { outcome, reasons } = combineJourneyOutcome({ ...passing, ...patch });
    assert.equal(outcome, "inconclusive");
    assert.match(reasons.join("\n"), reason);
  }
});

test("one Moonlight failure fails the evaluation even when another round passed", () => {
  assert.deepEqual(
    combineJourneyOutcome({
      browserComparability: "incomparable",
      rounds: [round("reference"), round("candidate", "failed")],
      sameWorkload: false,
    }),
    { outcome: "failed", reasons: ["summary failed"] },
  );
});

test("the workload is the journey shape and its inputs, not its timings", () => {
  const picks = (sample: PickSample) => sample.picks;
  const reference = [pickSample("reference", 900)];
  assert.equal(sameJourneyWorkload(reference, [pickSample("candidate", 400)], picks), true);
  assert.equal(
    sameJourneyWorkload(reference, [pickSample("candidate", 900, { backend: "wgpu" })], picks),
    false,
  );
  assert.equal(
    sameJourneyWorkload(reference, [pickSample("candidate", 900, { picks: 14 })], picks),
    false,
  );
  // Another implementation draws on its own backend, but each side stays on one.
  const maplibre = [pickSample("reference", 900, { backend: "webgl2" })];
  const across = { acrossImplementations: true };
  assert.equal(sameJourneyWorkload(maplibre, [pickSample("candidate", 400)], picks), false);
  assert.equal(sameJourneyWorkload(maplibre, [pickSample("candidate", 400)], picks, across), true);
  assert.equal(
    sameJourneyWorkload(maplibre, [pickSample("candidate", 400, { picks: 14 })], picks, across),
    false,
  );
  assert.equal(
    sameJourneyWorkload(
      [...maplibre, ...maplibre],
      [pickSample("candidate", 400), pickSample("candidate", 400, { backend: "wgpu" })],
      picks,
      across,
    ),
    false,
  );
  assert.equal(sameJourneyWorkload([], [], picks), false);
  assert.equal(sameJourneyWorkload(reference, [], picks), false);

  const commits = (sample: CommitSample) => sample.commits;
  assert.equal(
    sameJourneyWorkload([commitSample("reference", 30)], [commitSample("candidate", 20)], commits),
    true,
  );
  assert.equal(
    sameJourneyWorkload(
      [commitSample("reference", 30)],
      [commitSample("candidate", 30, ["seek-800"])],
      commits,
    ),
    false,
  );
});

test("summaries are per-phase medians and missing values stay missing", () => {
  const latencies = { pickP50Ms: (sample: PickSample) => sample.pickMs };
  const summary = summarizeJourneys(
    [pickSample("candidate", 300), pickSample("candidate", 100), pickSample("candidate", 200)],
    latencies,
  );
  assert.equal(summary.samples, 3);
  assert.equal(summary.phases.camera!.durationMs, 200);
  assert.equal(summary.phases.hover!.frameIntervalP95Ms, 16.7);
  assert.equal(summary.latencies.pickP50Ms, 4);
  assert.equal(
    summarizeJourneys(
      [pickSample("candidate", 100), { ...pickSample("candidate", 100), pickMs: null }],
      latencies,
    ).latencies.pickP50Ms,
    null,
  );
  assert.equal(
    summarizeJourneys([commitSample("candidate", 20), commitSample("candidate", 40)], {
      commitP50Ms: (sample) => sample.commitMs,
    }).latencies.commitP50Ms,
    30,
  );
});
