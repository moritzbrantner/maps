import assert from "node:assert/strict";
import { test } from "node:test";

import {
  combineMixedLayerOutcome,
  sameMixedLayerWorkload,
  summarizeMixedLayerJourneys,
  type MixedLayerJourneySample,
  type MixedLayerRound,
} from "./mixed-layer-evaluation.ts";

const round = (first: string, moonlightOutcome = "passed"): MixedLayerRound => ({
  order: first === "reference" ? ["reference", "candidate"] : ["candidate", "reference"],
  moonlightOutcome,
  moonlightSummary: `summary ${moonlightOutcome}`,
  runtimeScore: 90,
});
const interleaved = [round("reference"), round("candidate")];

function sample(
  implementation: string,
  cameraMs: number,
  { backend = "canvas2d", picks = 15 }: { backend?: string; picks?: number } = {},
): MixedLayerJourneySample {
  return {
    implementation,
    scenarioId: "mixed-layer-journey-v1",
    backend,
    viewport: { width: 1280, height: 720 },
    phases: Object.fromEntries(
      ["camera", "hover", "select", "unrelated-commits", "teardown"].map((name) => [
        name,
        {
          durationMs: name === "camera" ? cameraMs : 100,
          frameIntervalsMs: { p95: 16.7 },
          longTasks: { count: 0 },
        },
      ]),
    ),
    picks: { count: picks, latencyMs: { p50: 4 } },
  };
}

test("only interleaved, comparable, Moonlight-passed rounds over one workload pass", () => {
  const passing = { browserComparability: "comparable", rounds: interleaved, sameWorkload: true };
  assert.deepEqual(combineMixedLayerOutcome(passing), { outcome: "passed", reasons: [] });
  for (const [patch, reason] of [
    [{ rounds: [round("reference")] }, /fewer than 2/],
    [{ rounds: [round("reference"), round("reference")] }, /not interleaved/],
    [{ rounds: [round("reference"), round("candidate", "inconclusive")] }, /round 2 Moonlight outcome inconclusive/],
    [{ browserComparability: "incomparable" }, /browser evidence is incomparable/],
    [{ sameWorkload: false }, /same journey/],
  ] as const) {
    const { outcome, reasons } = combineMixedLayerOutcome({ ...passing, ...patch });
    assert.equal(outcome, "inconclusive");
    assert.match(reasons.join("\n"), reason);
  }
});

test("one Moonlight failure fails the evaluation even when another round passed", () => {
  assert.deepEqual(
    combineMixedLayerOutcome({
      browserComparability: "incomparable",
      rounds: [round("reference"), round("candidate", "failed")],
      sameWorkload: false,
    }),
    { outcome: "failed", reasons: ["summary failed"] },
  );
});

test("the workload is the journey shape, not its timings", () => {
  assert.equal(sameMixedLayerWorkload([sample("reference", 900)], [sample("candidate", 400)]), true);
  assert.equal(
    sameMixedLayerWorkload([sample("reference", 900)], [sample("candidate", 900, { backend: "wgpu" })]),
    false,
  );
  assert.equal(
    sameMixedLayerWorkload([sample("reference", 900)], [sample("candidate", 900, { picks: 14 })]),
    false,
  );
  assert.equal(sameMixedLayerWorkload([], []), false);
  assert.equal(sameMixedLayerWorkload([sample("reference", 1)], []), false);
});

test("summaries are per-phase medians and missing values stay missing", () => {
  const summary = summarizeMixedLayerJourneys([
    sample("candidate", 300),
    sample("candidate", 100),
    sample("candidate", 200),
  ]);
  assert.equal(summary.samples, 3);
  assert.equal(summary.phases.camera!.durationMs, 200);
  assert.equal(summary.phases.hover!.frameIntervalP95Ms, 16.7);
  assert.equal(summary.pickLatencyP50Ms, 4);
  const missing = sample("candidate", 100);
  missing.picks.latencyMs.p50 = null;
  assert.equal(summarizeMixedLayerJourneys([missing]).pickLatencyP50Ms, null);
});
