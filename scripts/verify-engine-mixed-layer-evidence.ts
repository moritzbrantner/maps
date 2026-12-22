// `mixed-layer-journey-v1` evidence (#170 Fast). `journey-comparison.ts` captures it and, with
// `--reference <parent checkout>`, renders the parent-versus-candidate verdict.
import assert from "node:assert/strict";

import { runJourneyEvidence } from "./journey-comparison.ts";
import type { JourneySample } from "./journey-evaluation.ts";
import { buildSite } from "./profile-mixed-layer-journey.ts";

type MixedLayerSample = JourneySample & {
  phases: Record<string, JourneySample["phases"][string] & { work: Record<string, unknown> }>;
  picks: { count: number; latencyMs: { p50: number | null } };
  memory: { jsHeapAfterGc: { jsHeapUsedBytes: unknown }[] };
};

runJourneyEvidence<MixedLayerSample>({
  scenarioId: "mixed-layer-journey-v1",
  name: "mixed-layer",
  issue: "#170 Q1a",
  outputDirectory:
    process.env.MAPS_MIXED_LAYER_EVIDENCE_DIR ?? ".runtime-profiler/mixed-layer-journey-v1",
  observationSchema: "maps.mixed-layer-journey-observation/v1",
  evaluationSchema: "maps.mixed-layer-journey-evaluation/v3",
  requiredCrossing: "js-to-wasm:frame-plan",
  build: buildSite,
  reference: "parent",
  checkComplete(observation, role) {
    for (const [name, phase] of Object.entries(observation.phases)) {
      assert(
        Object.values(phase.work).every((value) => Number.isInteger(value)),
        `${role} phase ${name} has incomplete work counters`,
      );
    }
    assert(observation.picks.count >= 9, `${role}: pointer → interaction latency was not observed`);
    assert(
      observation.memory.jsHeapAfterGc.every(
        (sample) => typeof sample.jsHeapUsedBytes === "number",
      ),
      `${role}: JS heap samples are unavailable`,
    );
  },
  inputs: (observation) => observation.picks.count,
  latencies: { pickP50Ms: (observation) => observation.picks.latencyMs.p50 },
  reportDescription:
    "Mixed-layer Map View journey (#170): the parent revision and this revision, each built once, driven by one journey and interleaved in one job. Moonlight's score ≥ 75 policy is a regression guard; timings are advisory.",
});
