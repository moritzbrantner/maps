// `camera-transition-journey-v1` evidence (#433, Fast): checks that the journey kept the camera
// transition work contract and summarizes it per phase. `journey-comparison.ts` captures it
// and, with `--reference maplibre`, renders the verdict the owner chose for #433: MapLibre's
// `flyTo` over the same fixture, evaluated by Moonlight with the camera viability policy.
import assert from "node:assert/strict";

import { runJourneyEvidence } from "./journey-comparison.ts";
import type { JourneySample } from "./journey-evaluation.ts";
import { buildSite } from "./profile-camera-transition-journey.ts";

type Summary = { count: number; max: number | null; p50: number | null; p95: number | null };
type LongTasks = { count: number; maxMs: number; totalMs: number };
type Work = Record<string, number>;
type Flight = {
  label: string;
  frames: number;
  presentedMs: number | null;
  maxFrameGapMs: number | null;
  endedOnTarget: boolean;
  ending: "completed" | "superseded" | "pointer" | "unmounted";
  framesAfterEnd: number;
  work: { animationFrames: number; framePlans: number; renders: number } | null;
};
type Phase = {
  durationMs: number;
  flights: Flight[];
  frameIntervalsMs: Summary;
  longTasks: LongTasks;
  renderer: { renders: number; translatedFrames: number } | null;
  runtime: Work;
  slowInputEventsMs: Summary;
};
type CameraSample = JourneySample & {
  animatedFlightFramesPerSecond: Summary;
  backendAtEnd: string | null;
  jsHeapAfterGc: { jsHeapUsedBytes: number | null; label: string }[];
  maxFlightFrameGapMs: Summary;
  phases: Record<string, Phase>;
};

const JUMPS = 10;
const TEARDOWN_CYCLES = 3;
/** Camera phases: each presented camera frame plans and renders the base once. */
const MOTION_PHASES = ["flight", "dateline", "successive", "pointer-interrupt", "resize"];

runJourneyEvidence<CameraSample>({
  scenarioId: "camera-transition-journey-v1",
  name: "camera-transition",
  issue: "#433",
  outputDirectory:
    process.env.MAPS_CAMERA_TRANSITION_EVIDENCE_DIR ??
    ".runtime-profiler/maps-camera-transition-journey-v1",
  observationSchema: "maps.camera-transition-journey-observation/v1",
  evaluationSchema: "maps.camera-transition-journey-evaluation/v2",
  requiredCrossing: "js-to-wasm:frame-plan",
  build: buildSite,
  reference: "maplibre",
  checkComplete,
  checkCandidate: checkWorkContract,
  // The same commands ended the same way: a flight that completed before its interruption
  // is a different workload.
  inputs: (observation) =>
    Object.values(observation.phases).map((phase) =>
      phase.flights.map((flight) => [flight.label, flight.ending]),
    ),
  latencies: {
    flightFramesPerSecondP50: (observation) => observation.animatedFlightFramesPerSecond.p50,
    flightFrameGapP95Ms: (observation) => observation.maxFlightFrameGapMs.p95,
    parisBerlinMs: (observation) => observation.phases.flight!.flights[0]!.presentedMs,
  },
  describeCandidate: (observation) => ({ invariants: "passed", perPhase: perPhase(observation) }),
  reportDescription:
    "Camera transition journey (#433): MapLibre's flyTo and the first-party Map View's over the same fixture, driven by one journey and interleaved in one job. Moonlight's score ≥ 75 policy is a viability guard, not a claim that Maps is faster; timings are advisory.",
});

function checkComplete(observation: CameraSample, role: string) {
  assert.equal(
    observation.backendAtEnd,
    observation.backend,
    `${role}: the base renderer changed mid-journey`,
  );
  for (const [name, phase] of Object.entries(observation.phases)) {
    assert(phase.frameIntervalsMs.count > 0, `${role} ${name}: no frame intervals`);
    assert(
      Object.values(phase.runtime).every((value) => Number.isInteger(value)),
      `${role} ${name}: incomplete work counters`,
    );
    assert(phase.slowInputEventsMs && typeof phase.slowInputEventsMs.count === "number");
  }
  for (const name of MOTION_PHASES) {
    const presented = observation.phases[name]!.flights.reduce((sum, { frames }) => sum + frames, 0);
    assert(presented > 0, `${role} ${name}: presented no flight frame`);
  }
  assert.equal(observation.phases.jumps!.flights.length, JUMPS);
  assert(
    observation.jsHeapAfterGc.every((sample) => typeof sample.jsHeapUsedBytes === "number"),
    `${role}: JS heap samples are unavailable`,
  );
}

function checkWorkContract({ jsHeapAfterGc, phases }: CameraSample) {
  for (const [name, phase] of Object.entries(phases)) {
    if (name !== "teardown") {
      // Camera motion never rebuilds the runtime or re-lowers the Map Layers. A pointer press
      // may legitimately update the hovered shape in place.
      assert.equal(
        phase.runtime.freedRuntimes! + phase.runtime.freedRenderers!,
        0,
        `${name}: the Map View runtime was rebuilt`,
      );
      assert.equal(
        phase.runtime.retainedPointSets! + phase.runtime.retainedPolygonSets!,
        0,
        `${name}: retained Map Layer groups were re-lowered`,
      );
      assert(phase.renderer, `${name}: renderer stats are unavailable`);
    }
    // Every interrupted flight stops where it is: no frame after the interruption.
    for (const flight of phase.flights) {
      assert.equal(flight.framesAfterEnd, 0, `${name}/${flight.label}: frames after the end`);
      if (flight.ending === "completed") {
        assert(flight.endedOnTarget, `${name}/${flight.label}: did not end on the target`);
      }
    }
  }

  // One frame plan and at most one base render per animation frame of a flight. Before #433's
  // Fast work, tile arrivals, raster fade-ins and the controlled echo planned and rendered again
  // inside the flight's frames (about 1.4-1.8 per frame on the Canvas fallback).
  let measuredFlights = 0;
  for (const name of MOTION_PHASES) {
    for (const flight of phases[name]!.flights) {
      if (!flight.work || flight.frames < 2) continue;
      measuredFlights += 1;
      const { animationFrames, framePlans, renders } = flight.work;
      // A resize re-plans once outside an animation frame (ResizeObserver).
      const slack = name === "resize" ? 2 : 0;
      assert(
        framePlans <= animationFrames + slack,
        `${name}/${flight.label}: ${framePlans} frame plans in ${animationFrames} animation frames`,
      );
      assert(
        renders <= animationFrames + slack,
        `${name}/${flight.label}: ${renders} base renders in ${animationFrames} animation frames`,
      );
    }
  }
  assert(measuredFlights >= 6, `only ${measuredFlights} completed flights were measured`);

  assert.deepEqual(
    phases.flight!.flights.map((flight) => flight.ending),
    ["completed", "completed"],
  );
  assert.deepEqual(
    phases.successive!.flights.map((flight) => flight.ending),
    ["superseded", "superseded", "superseded", "completed"],
    "successive commands did not supersede the flights in progress",
  );
  assert.equal(phases["pointer-interrupt"]!.flights[0]!.ending, "pointer", "no pointer interruption");
  for (const jump of phases.jumps!.flights) {
    assert.equal(jump.frames, 1, `${jump.label}: an animate:false jump presents one frame`);
  }
  assert.deepEqual(
    phases.teardown!.flights.map((flight) => flight.ending),
    Array.from({ length: TEARDOWN_CYCLES }, () => "unmounted"),
    "the Map View did not unmount mid-flight",
  );
  assert.equal(
    phases.teardown!.runtime.freedRuntimes,
    TEARDOWN_CYCLES,
    "teardown: released runtimes",
  );

  const unmounted = jsHeapAfterGc.filter((sample) => sample.label.startsWith("unmounted-"));
  assert.equal(unmounted.length, TEARDOWN_CYCLES);
  // Unmounted mid-flight, the heap returns to the same level each cycle (no retained flight).
  assert(
    unmounted.at(-1)!.jsHeapUsedBytes! - unmounted[0]!.jsHeapUsedBytes! < 1_000_000,
    "JS heap grew across unmount cycles",
  );
}

function perPhase({ phases }: CameraSample) {
  return Object.fromEntries(
    Object.entries(phases).map(([name, phase]) => [
      name,
      {
        animationFrames: phase.frameIntervalsMs.count + 1,
        frameIntervalsMs: phase.frameIntervalsMs,
        longTasks: phase.longTasks,
        slowInputEventsMs: phase.slowInputEventsMs,
        flightFrames: phase.flights.reduce((sum, flight) => sum + flight.frames, 0),
        maxFlightFrameGapMs: Math.max(
          0,
          ...phase.flights.map((flight) => flight.maxFrameGapMs ?? 0),
        ),
        baseRenders: phase.renderer?.renders ?? null,
        runtime: {
          framePlans: phase.runtime.framePlans,
          gpuFrames: phase.runtime.gpuFrames,
          canvasBaseRedraws: phase.runtime.canvasBaseRedraws,
          canvasOverlayRedraws: phase.runtime.canvasOverlayRedraws,
          projectedCoordinates: phase.runtime.projectedCoordinates,
          retainedWrites:
            phase.runtime.retainedPointSets! +
            phase.runtime.retainedPointUpdates! +
            phase.runtime.retainedPolygonSets! +
            phase.runtime.retainedPolygonUpdates!,
          tileUploads: phase.runtime.tileUploads,
        },
      },
    ]),
  );
}
