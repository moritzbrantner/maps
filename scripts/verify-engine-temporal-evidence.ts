// `temporal-playback-journey-v1` evidence (#172, Fast): checks that the journey kept the
// Map-Scoped Timeline work contract and summarizes it per phase. `journey-comparison.ts`
// captures it and, with `--reference <parent checkout>`, renders the parent-versus-candidate
// verdict the owner chose for #172 (Q2).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { runJourneyEvidence } from "./journey-comparison.ts";
import type { JourneySample } from "./journey-evaluation.ts";
import { buildSite } from "./profile-temporal-playback-journey.ts";

type Summary = { count: number; max: number | null; p50: number | null; p95: number | null };
type LongTasks = { count: number; maxMs: number; totalMs: number };
type Work = Record<string, number>;
type Commit = { label: string; latencyMs: number; runtime: Work; temporal: Work };
type Phase = {
  commits: Commit[];
  durationMs: number;
  frameIntervalsMs: Summary;
  longTasks: LongTasks;
  runtime: Work;
  slowInputEventsMs: Summary;
  temporal: Work;
};
type TemporalSample = JourneySample & {
  commitLatencyMs: Summary;
  jsHeapAfterGc: { jsHeapUsedBytes: unknown }[];
  load: { sampler: string; temporal: { playback: Work } };
  phases: Record<string, Phase>;
  timeKeptAcrossTeardown: boolean;
};

const canonical = JSON.parse(
  readFileSync(new URL("../engine-scenarios/temporal-playback-journey-v1.json", import.meta.url), "utf8"),
);
const TRACKS = canonical.fixture.tracks.trackCount as number;
/** Bytes of one packed Rust sample: `[kind, previous, next, progress, lon, lat]` per track. */
const SAMPLE_BYTES = TRACKS * 6 * 8;
const SEEKS = 8;
const SCRUB_STEPS = 40;
const SOURCE_REPLACEMENTS = 3;
const TEARDOWN_CYCLES = 3;

runJourneyEvidence<TemporalSample>({
  scenarioId: "temporal-playback-journey-v1",
  name: "temporal-playback",
  issue: "#172 Q2",
  outputDirectory:
    process.env.MAPS_TEMPORAL_EVIDENCE_DIR ?? ".runtime-profiler/maps-temporal-playback-journey-v1",
  observationSchema: "maps.temporal-playback-journey-observation/v1",
  evaluationSchema: "maps.temporal-playback-journey-evaluation/v2",
  requiredCrossing: "js-to-wasm:temporal-sample",
  build: buildSite,
  reference: "parent",
  checkComplete,
  checkCandidate: checkWorkContract,
  inputs: (observation) =>
    Object.values(observation.phases).map((phase) => phase.commits.map((commit) => commit.label)),
  latencies: {
    commitP50Ms: (observation) => observation.commitLatencyMs.p50,
    commitP95Ms: (observation) => observation.commitLatencyMs.p95,
  },
  describeCandidate: (observation) => ({ invariants: "passed", perPhase: perPhase(observation) }),
  reportDescription:
    "Temporal playback journey (#172): the parent revision and this revision, each built once, driven by one journey and interleaved in one job. Moonlight's score ≥ 75 policy is a regression guard; timings are advisory.",
});

function checkComplete(observation: TemporalSample, role: string) {
  assert.equal(observation.load.sampler, "ready", `${role}: the Rust temporal sampler was not ready`);
  for (const [name, phase] of Object.entries(observation.phases)) {
    assert(phase.frameIntervalsMs.count > 0, `${role} ${name}: no frame intervals`);
    for (const group of [phase.runtime, phase.temporal]) {
      assert(
        Object.values(group).every((value) => Number.isInteger(value)),
        `${role} ${name}: incomplete work counters`,
      );
    }
    assert(phase.slowInputEventsMs && typeof phase.slowInputEventsMs.count === "number");
  }
  assert.equal(
    observation.commitLatencyMs.count,
    SEEKS + SOURCE_REPLACEMENTS,
    `${role}: input → presented latency samples are missing`,
  );
  assert(
    observation.jsHeapAfterGc.every((sample) => typeof sample.jsHeapUsedBytes === "number"),
    `${role}: JS heap samples are unavailable`,
  );
}

function checkWorkContract({ load, phases, timeKeptAcrossTeardown }: TemporalSample) {
  // Load: the TypeScript reference samples until Rust is ready, then Rust prepares once; the
  // runtime's loading status alone never re-prepares the tracks.
  assert.equal(load.temporal.playback.rustTrackPreparations, 1);
  assert(
    load.temporal.playback.trackPreparations! <= 2,
    `load prepared the tracks ${load.temporal.playback.trackPreparations} times`,
  );

  for (const [name, phase] of Object.entries(phases)) {
    // Time, camera and source changes never rebuild the static regions or the runtime.
    assert.equal(
      phase.runtime.retainedPolygonSets! + phase.runtime.retainedPolygonUpdates!,
      0,
      `${name}: static regions were rewritten`,
    );
    assert.equal(phase.runtime.tileUploads, 0, `${name}: base tiles were re-uploaded`);
    if (name !== "teardown") {
      assert.equal(
        phase.runtime.freedRuntimes! + phase.runtime.freedRenderers!,
        0,
        `${name}: the Map View runtime was rebuilt`,
      );
    }
    // Every Rust sample is one measured crossing, and nothing else samples.
    assert.equal(phase.runtime.temporalSamples, phase.temporal.samples, `${name}: unattributed samples`);
    assert.equal(phase.temporal.sampledTracks, phase.temporal.samples! * TRACKS, `${name}: sampled tracks`);
    assert.equal(
      phase.temporal.bridgeBytesFromWasm,
      phase.temporal.samples! * SAMPLE_BYTES + phase.temporal.rustTrackPreparations! * 16,
      `${name}: bridge bytes`,
    );
  }

  for (const name of ["idle", "camera-pan-paused", "unrelated-commits"]) {
    const { samples, trackPreparations } = phases[name]!.temporal;
    assert.deepEqual(
      { samples, trackPreparations },
      { samples: 0, trackPreparations: 0 },
      `${name}: did temporal work`,
    );
  }
  assert(phases["camera-pan-paused"]!.runtime.framePlans! > 0, "camera-pan-paused: no camera frames");

  for (const name of ["playback", "seek", "scrub", "camera-pan-playing"]) {
    assert.equal(phases[name]!.temporal.trackPreparations, 0, `${name}: re-prepared the tracks`);
    assert(phases[name]!.temporal.samples! > 0, `${name}: sampled nothing`);
    assert(phases[name]!.temporal.changedFeatures! > 0, `${name}: changed no feature`);
  }
  assert(
    phases.scrub!.temporal.samples! <= SCRUB_STEPS + 2,
    `scrub: ${phases.scrub!.temporal.samples} samples for ${SCRUB_STEPS} inputs`,
  );

  assert.equal(phases.seek!.commits.length, SEEKS);
  for (const commit of phases.seek!.commits) {
    assert.equal(commit.temporal.samples, 1, `${commit.label}: samples`);
    assert.equal(commit.temporal.trackPreparations, 0, `${commit.label}: re-prepared the tracks`);
  }
  assert.equal(phases["source-replace"]!.commits.length, SOURCE_REPLACEMENTS);
  for (const commit of phases["source-replace"]!.commits) {
    assert.equal(commit.temporal.trackPreparations, 1, `${commit.label}: preparations`);
    assert.equal(commit.temporal.rustTrackPreparations, 1, `${commit.label}: not prepared by Rust`);
  }
  assert.equal(phases.teardown!.temporal.trackPreparations, TEARDOWN_CYCLES);
  assert.equal(phases.teardown!.temporal.rustTrackPreparations, TEARDOWN_CYCLES);
  assert.equal(timeKeptAcrossTeardown, true, "teardown lost the map-scoped time");
}

function perPhase({ phases }: TemporalSample) {
  return Object.fromEntries(
    Object.entries(phases).map(([name, phase]) => [
      name,
      {
        frameIntervalsMs: phase.frameIntervalsMs,
        longTasks: phase.longTasks,
        slowInputEventsMs: phase.slowInputEventsMs,
        temporal: {
          bridgeBytesFromWasm: phase.temporal.bridgeBytesFromWasm,
          changedFeatures: phase.temporal.changedFeatures,
          samples: phase.temporal.samples,
          trackPreparations: phase.temporal.trackPreparations,
        },
        runtime: {
          aggregationIndexesReleased: phase.runtime.freedAggregationIndexes,
          aggregationQueries: phase.runtime.aggregationQueries,
          framePlans: phase.runtime.framePlans,
          repaints: phase.runtime.gpuFrames! + phase.runtime.canvasOverlayRedraws!,
          projectedCoordinates: phase.runtime.projectedCoordinates,
        },
      },
    ]),
  );
}
