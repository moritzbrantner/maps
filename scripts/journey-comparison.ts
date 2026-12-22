// Captures one browser journey through runtime-profiler, checks that the required evidence is
// complete and, with `--reference`, renders its Fast verdict against one of two references:
//
// - a parent revision (#170 Q1a, #172 Q2): `--reference <checkout>`, a clean checkout of the
//   candidate's first parent. The parent and this revision are each built once.
// - another implementation at this revision (#433): `--reference maplibre`, for a journey whose
//   page mounts MapLibre as its `reference`. Both sides use this revision's one build.
//
// Both sides are driven by this revision's journey, interleaved in one process on this
// machine. runtime-profiler decides
// browser comparability; Moonlight evaluates each round with the Maps foundation policy
// (≥ 5 samples, complete candidate execution, runtime score ≥ 75). Anything missing or
// incomparable is inconclusive, and the command exits 0 only for `passed`, after writing the
// evidence. Without a reference, comparison stays explicitly unavailable and the command
// checks the candidate evidence only.
//
// A journey joins by describing itself as a `JourneySpec`: its canonical scenario, its two
// runtime-profiler scenarios (`<journey>-browser-v1.yaml` and `<journey>-v1.yaml`), how to
// build its page and what makes its observation complete.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { BuildJourneySite } from "./browser-journey-support.ts";
import {
  combineJourneyOutcome,
  sameJourneyWorkload,
  summarizeJourneys,
  type JourneyRound,
  type JourneySample,
} from "./journey-evaluation.ts";

const MINIMUM_SCORE = 75;
const MINIMUM_SAMPLES = 5;
const ROLES = ["reference", "candidate"] as const;
export type JourneyRole = (typeof ROLES)[number];

/** One normalized crossing kind of a trace, keyed `<direction>:<label>` in the summary. */
export type BoundaryMarker = {
  direction: string;
  label: string;
  occurrences: number;
  total_duration_us: number;
};

export type JourneySpec<Sample extends JourneySample> = {
  /** Canonical scenario identity, e.g. `mixed-layer-journey-v1`. */
  scenarioId: string;
  /** Short name for messages and report metrics, e.g. `mixed-layer`. */
  name: string;
  issue: string;
  /** Where the evidence is written; each run needs a new directory. */
  outputDirectory: string;
  observationSchema: string;
  evaluationSchema: string;
  /** A `<direction>:<label>` crossing the journey must have measured. */
  requiredCrossing: string;
  build: BuildJourneySite;
  /** What `--reference` compares against. */
  reference: "maplibre" | "parent";
  /** Asserts that an observation of either side is complete. */
  checkComplete(observation: Sample, role: JourneyRole): void;
  /** Asserts the work contract of this revision; the reference is only compared, not judged. */
  checkCandidate?(observation: Sample): void;
  /** The journey's interaction counts, which must match on both sides. */
  inputs(observation: Sample): unknown;
  /** Journey latencies to summarize next to the per-phase medians. */
  latencies: Record<string, (observation: Sample) => number | null>;
  /** Extra per-journey detail recorded for the traced candidate. */
  describeCandidate?(observation: Sample): Record<string, unknown>;
  reportDescription: string;
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profiler = process.env.RUNTIME_PROFILER_BIN ?? "runtime-profiler";
const moonlight = process.env.MOONLIGHT_RUNTIME_PROFILE_BIN ?? "moonlight-runtime-profile";

/** `identity` is the revision, or `maplibre-gl@<version>` for the other implementation. */
type Side = { root: string; identity: string };

/** Runs `spec` with this process's `--reference`, `--report` and `--rounds` options. */
export function runJourneyEvidence<Sample extends JourneySample>(spec: JourneySpec<Sample>) {
  const { values } = parseArgs({
    options: {
      reference: { type: "string" },
      report: { type: "string" },
      rounds: { type: "string", default: "2" },
    },
  });
  const roundCount = Number(values.rounds);
  assert(Number.isInteger(roundCount) && roundCount >= 1, "--rounds must be a positive integer");
  const output = path.resolve(root, spec.outputDirectory);
  assert(!existsSync(output), `${spec.name} evidence already exists and is immutable: ${output}`);
  const canonical = json(path.join(root, "engine-scenarios", `${spec.scenarioId}.json`));
  const scenarios = {
    process: scenarioFile(`${spec.scenarioId}.yaml`),
    browser: scenarioFile(`${spec.scenarioId.replace(/-(v\d+)$/, "-browser-$1")}.yaml`),
  };

  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]).length > 0;
  const revision = git(root, ["rev-parse", "HEAD"]);
  const candidate: Side = { root, identity: revision };
  const acrossImplementations = spec.reference === "maplibre";
  let reference: Side | null = null;
  if (values.reference && acrossImplementations) {
    assert.equal(values.reference, "maplibre", `${spec.name} compares with --reference maplibre`);
    reference = { root, identity: `maplibre-gl@${installedVersion("maplibre-gl")}` };
  } else if (values.reference) {
    reference = parentSide(path.resolve(values.reference));
  }
  const source = { revision, dirty };
  mkdirSync(output, { recursive: true });

  const temporary = mkdtempSync(path.join(os.tmpdir(), `maps-${spec.name}-evidence-`));
  try {
    const sites: Partial<Record<JourneyRole, string>> = {};
    const wasmSha256: Partial<Record<JourneyRole, string>> = {};
    for (const [role, side] of [
      ["candidate", candidate],
      ["reference", reference],
    ] as const) {
      if (!side) continue;
      let site = path.join(temporary, role);
      if (role === "reference" && acrossImplementations) {
        site = sites.candidate!;
      } else {
        if (role === "reference") prepareReference(side.root);
        spec.build(side.root, site);
      }
      sites[role] = site;
      wasmSha256[role] = sha256(path.join(site, "wasm", "maps_wasm_bg.wasm"));
    }

    const check = (observation: Sample & Record<string, unknown>, role: JourneyRole) => {
      assert.equal(observation.schemaVersion, spec.observationSchema);
      assert.equal(observation.scenarioId, canonical.id);
      assert.equal(observation.implementation, role);
      assert.match(
        observation.backend ?? "",
        role === "reference" && acrossImplementations ? /^webgl2$/ : /^(wgpu|canvas2d)$/,
      );
      assert.deepEqual(Object.keys(observation.phases), canonical.runtimePhases);
      spec.checkComplete(observation, role);
      if (role === "candidate") spec.checkCandidate?.(observation);
    };

    const capture = (kind: keyof typeof scenarios, role: JourneyRole, bundle: string) => {
      const observations = `${bundle}.observations.jsonl`;
      const captured = run(
        profiler,
        ["capture", "--scenario", scenarios[kind], "--output", bundle],
        {
          MAPS_JOURNEY_OBSERVATIONS: observations,
          MAPS_JOURNEY_SITE: sites[role]!,
          MAPS_RUNTIME_PROFILE_IMPLEMENTATION: role,
        },
      );
      if (captured.status !== 0) {
        const journeyError = `${observations}.error`;
        assert.fail(
          `${kind} ${role} capture failed\n${captured.stdout}\n${captured.stderr}\n${
            existsSync(journeyError)
              ? `journey error:\n${readFileSync(journeyError, "utf8")}`
              : "the journey recorded no error: it failed before it ran (driver, Playwright or Chromium launch)"
          }`,
        );
      }
      invoke(profiler, ["validate", "--bundle", bundle]);
      const observed = readFileSync(observations, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Sample & Record<string, unknown>);
      for (const observation of observed) check(observation, role);
      return observed;
    };

    // Browser traces: one journey per side.
    const trace = (role: JourneyRole) => {
      const bundle = path.join(output, "browser", role);
      mkdirSync(path.dirname(bundle), { recursive: true });
      const observation = capture("browser", role, bundle)[0]!;
      const summary = json(path.join(bundle, "chromium-trace-summary.json"));
      assert(summary.top_level_task_count > 0, `${role} journey produced no renderer-main tasks`);
      assert(summary.hot_path_count > 0, `${role} journey produced no normalized hot paths`);
      const markers = Object.fromEntries(
        (summary.boundary_markers as BoundaryMarker[]).map((marker) => [
          `${marker.direction}:${marker.label}`,
          { occurrences: marker.occurrences, totalDurationUs: marker.total_duration_us },
        ]),
      );
      // MapLibre never crosses into the Maps engine; a page that does is not the reference.
      const crosses = !(role === "reference" && acrossImplementations);
      assert.equal(
        spec.requiredCrossing in markers,
        crosses,
        `${role}: ${crosses ? "no measured" : "unexpected"} ${spec.requiredCrossing} crossings`,
      );
      return {
        observation,
        trace: {
          topLevelTasks: summary.top_level_task_count,
          longTasks: summary.long_task_count,
          longTaskTotalDurationUs: summary.long_task_total_duration_us,
          boundaryMarkers: markers,
        },
      };
    };
    const browserCandidate = trace("candidate");
    const detail = spec.describeCandidate?.(browserCandidate.observation) ?? {};

    if (!reference) {
      const evaluation = {
        schemaVersion: spec.evaluationSchema,
        scenarioId: spec.scenarioId,
        outcome: "unavailable",
        reasons: ["no --reference was given, so nothing was compared"],
        source,
        candidate: { ...browserCandidate, ...detail },
      };
      writeJson(path.join(output, "evaluation.json"), evaluation);
      print({
        scenarioId: spec.scenarioId,
        outcome: evaluation.outcome,
        backend: browserCandidate.observation.backend,
        trace: browserCandidate.trace,
        output,
      });
      return;
    }

    const browserReference = trace("reference");
    const comparability = invoke(profiler, [
      "compare-browser",
      "--reference",
      path.join(output, "browser", "reference"),
      "--candidate",
      path.join(output, "browser", "candidate"),
      "--json",
    ]);
    writeFileSync(path.join(output, "browser", "comparability.json"), comparability);
    const browserComparability = JSON.parse(comparability) as { status: string; reasons: string[] };

    // Process samples: interleaved rounds in alternating order, each evaluated by Moonlight.
    const journeys: Record<JourneyRole, Sample[]> = { reference: [], candidate: [] };
    const processSamples: Record<
      JourneyRole,
      Array<{ round: number; durationMs: number; maxRssKib: number }>
    > = { reference: [], candidate: [] };
    const rounds: Array<JourneyRound & { round: number; evaluation: string }> = [];
    let environmentFingerprint: string | null = null;
    for (let index = 0; index < roundCount; index += 1) {
      const directory = path.join(output, "process", `round-${index + 1}`);
      mkdirSync(directory, { recursive: true });
      const order = index % 2 === 0 ? [...ROLES] : [...ROLES].reverse();
      for (const role of order) {
        const bundle = path.join(directory, role);
        const observed = capture("process", role, bundle);
        const metrics = json(path.join(bundle, "metrics.json"));
        assert.equal(metrics.samples.length, MINIMUM_SAMPLES, `${role} capture lost process samples`);
        // The warmup journey is observed too; only the measured ones are evidence.
        assert.equal(observed.length, MINIMUM_SAMPLES + 1, `${role} journeys were not all observed`);
        journeys[role].push(...observed.slice(1));
        for (const sample of metrics.samples) {
          processSamples[role].push({
            round: index + 1,
            durationMs: sample.duration_ms,
            maxRssKib: sample.max_rss_kib,
          });
        }
        environmentFingerprint = json(path.join(bundle, "manifest.json")).environment_fingerprint;
      }
      rounds.push({
        round: index + 1,
        order,
        ...evaluateRound(directory, {
          reference: `artifact://maps/${spec.scenarioId}/${reference.identity}/round-${index + 1}`,
          candidate: `artifact://maps/${spec.scenarioId}/${candidate.identity}/round-${index + 1}`,
        }),
        evaluation: path.relative(output, path.join(directory, "moonlight-evaluation.json")),
      });
    }

    const sameWorkload = (
      [
        [journeys.reference, journeys.candidate],
        [[browserReference.observation], [browserCandidate.observation]],
      ] as const
    ).every(([left, right]) =>
      sameJourneyWorkload<Sample>(left, right, spec.inputs, { acrossImplementations }),
    );
    const { outcome, reasons } = combineJourneyOutcome({
      browserComparability: browserComparability.status,
      rounds,
      sameWorkload,
    });
    const summary = {
      reference: summarizeJourneys(journeys.reference, spec.latencies),
      candidate: summarizeJourneys(journeys.candidate, spec.latencies),
    };
    const evaluation = {
      schemaVersion: spec.evaluationSchema,
      scenarioId: spec.scenarioId,
      outcome,
      reasons,
      policy: {
        owner: "moonlight",
        minimumScore: MINIMUM_SCORE,
        minimumSamples: MINIMUM_SAMPLES,
        meaning: `${
          acrossImplementations
            ? "Viability guard against another implementation, not a claim that Maps is faster,"
            : "Parent-versus-candidate regression guard"
        } on runtime-profiler's reference-relative process score (${spec.issue}). Absolute timings on this machine are advisory.`,
      },
      source: acrossImplementations ? source : { ...source, parent: reference.identity },
      reference: { kind: spec.reference, identity: reference.identity },
      workload: {
        viewport: canonical.viewport,
        phases: canonical.runtimePhases,
        backend: browserCandidate.observation.backend,
        referenceBackend: browserReference.observation.backend,
        wasmSha256,
        sameWorkload,
      },
      environment: { fingerprint: environmentFingerprint },
      browser: {
        comparability: browserComparability.status,
        comparabilityReasons: browserComparability.reasons,
        reference: browserReference,
        candidate: { ...browserCandidate, ...detail },
      },
      rounds,
      summary,
      memory: {
        processRssKib: {
          scope:
            "VmRSS of the journey driver process sampled by runtime-profiler's process collector. It does not include Chromium's processes.",
          reference: processSamples.reference.map((sample) => sample.maxRssKib),
          candidate: processSamples.candidate.map((sample) => sample.maxRssKib),
        },
        browserHeap:
          "JS heap after GC is in each journey observation; GPU and WASM linear memory are unavailable (#76)",
      },
      unavailable: [
        "WebGPU backend: the pinned collector launches Chromium without WebGPU.",
        "GPU completion time: frame intervals are requestAnimationFrame intervals.",
      ],
      samples: { process: processSamples, journeys },
    };
    writeJson(path.join(output, "evaluation.json"), evaluation);
    if (values.report) {
      const reportPath = path.resolve(root, values.report);
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeJson(reportPath, {
        schemaVersion: 1,
        producer: "moonlight-runtime-profile",
        repository: "moritzbrantner/maps",
        revision: dirty ? null : revision,
        source: evaluation.source,
        generatedAt: new Date().toISOString(),
        status: outcome,
        description: spec.reportDescription,
        metrics: [
          {
            id: `${spec.name}-moonlight`,
            label: `Moonlight evaluation (minimum score ${MINIMUM_SCORE}, ${MINIMUM_SAMPLES} samples per round)`,
            state: outcome,
            value: reasons.length > 0 ? `${outcome}: ${reasons.join("; ")}` : outcome,
          },
          ...rounds.map((round) => ({
            id: `${spec.name}-round-${round.round}`,
            label: `Round ${round.round} runtime score (${round.order.join(" → ")})`,
            state: round.moonlightOutcome,
            value: round.runtimeScore ?? round.moonlightSummary,
          })),
        ],
        evaluation,
        accomplishments: [],
      });
    }
    print({
      scenarioId: spec.scenarioId,
      outcome,
      reasons,
      runtimeScores: rounds.map((round) => round.runtimeScore),
      browserComparability: browserComparability.status,
      summary,
      output,
    });
    if (outcome !== "passed") process.exitCode = 1;
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

/** Moonlight's evaluation of one round's process bundles, kept verbatim next to them. */
function evaluateRound(directory: string, uris: Record<JourneyRole, string>) {
  const evaluation = run(moonlight, [
    "--runtime-profiler",
    profiler,
    "--reference",
    path.join(directory, "reference"),
    "--candidate",
    path.join(directory, "candidate"),
    "--reference-uri",
    uris.reference,
    "--candidate-uri",
    uris.candidate,
    "--minimum-score",
    String(MINIMUM_SCORE),
    "--minimum-samples",
    String(MINIMUM_SAMPLES),
  ]);
  writeFileSync(path.join(directory, "moonlight-evaluation.json"), evaluation.stdout);
  let result: { outcome?: unknown; summary?: unknown; metrics?: { runtimeScore?: unknown } } = {};
  try {
    result = JSON.parse(evaluation.stdout);
  } catch {
    // No parseable evaluation is no verdict.
  }
  return {
    moonlightOutcome: typeof result.outcome === "string" ? result.outcome : "unavailable",
    moonlightSummary:
      typeof result.summary === "string"
        ? result.summary
        : `Moonlight produced no evaluation (exit ${evaluation.status}): ${evaluation.stderr.trim()}`,
    runtimeScore:
      typeof result.metrics?.runtimeScore === "number" ? result.metrics.runtimeScore : null,
  };
}

function parentSide(checkout: string): Side {
  const revision = git(root, ["rev-parse", "HEAD^"]);
  assert.equal(
    git(checkout, ["rev-parse", "HEAD"]),
    revision,
    "the reference must be a checkout of the candidate's first parent",
  );
  assert.equal(
    git(checkout, ["status", "--porcelain", "--untracked-files=no"]),
    "",
    "the reference checkout must be clean",
  );
  return { root: checkout, identity: revision };
}

function installedVersion(name: string): string {
  return json(path.join(root, "node_modules", name, "package.json")).version;
}

/** The parent builds with its own dependencies and WASM package; prepare what is missing. */
function prepareReference(source: string) {
  if (!existsSync(path.join(source, "node_modules"))) {
    invoke("bun", ["install", "--frozen-lockfile"], source);
  }
  if (!existsSync(path.join(source, "dist", "wasm", "maps_wasm_bg.wasm"))) {
    invoke("bun", ["run", "build:wasm"], source);
  }
}

function run(program: string, args: string[], env: Record<string, string> = {}, cwd = root) {
  const result = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 8 * 1024 * 1024,
    timeout: 900_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function invoke(program: string, args: string[], cwd = root) {
  const result = run(program, args, {}, cwd);
  assert.equal(
    result.status,
    0,
    `${program} ${args[0]} failed\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}

function git(cwd: string, args: string[]) {
  return invoke("git", args, cwd).trim();
}

function scenarioFile(name: string) {
  return path.join(root, "runtime-profiler-scenarios", name);
}

function json(file: string) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function print(value: unknown) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
