// Captures `mixed-layer-journey-v1` (#170 Fast) through runtime-profiler and checks that
// the required evidence is complete.
//
// With `--reference <checkout>` (a clean checkout of the candidate's first parent) it also
// renders the Fast verdict the owner chose for #170: the parent and this revision are each
// built once and driven by this revision's journey, interleaved in one process on this
// machine. runtime-profiler decides browser comparability; Moonlight evaluates each round
// with the Maps foundation policy (≥ 5 samples, complete candidate execution, runtime score
// ≥ 75). Anything missing or incomparable is inconclusive. Without a reference, comparison
// stays explicitly unavailable and the command checks the candidate evidence only.
// With a reference, the command exits 0 only for `passed`, after writing the evidence.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  combineMixedLayerOutcome,
  sameMixedLayerWorkload,
  summarizeMixedLayerJourneys,
  type MixedLayerJourneySample,
  type MixedLayerRound,
} from "./mixed-layer-evaluation.ts";
import { buildMixedLayerSite, MIXED_LAYER_SCENARIO_ID } from "./profile-mixed-layer-journey.ts";

const MINIMUM_SCORE = 75;
const MINIMUM_SAMPLES = 5;
const ROLES = ["reference", "candidate"] as const;
type Role = (typeof ROLES)[number];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    reference: { type: "string" },
    report: { type: "string" },
    rounds: { type: "string", default: "2" },
  },
});
const roundCount = Number(values.rounds);
assert(Number.isInteger(roundCount) && roundCount >= 1, "--rounds must be a positive integer");
const output = path.resolve(
  root,
  process.env.MAPS_MIXED_LAYER_EVIDENCE_DIR ?? `.runtime-profiler/${MIXED_LAYER_SCENARIO_ID}`,
);
const profiler = process.env.RUNTIME_PROFILER_BIN ?? "runtime-profiler";
const moonlight = process.env.MOONLIGHT_RUNTIME_PROFILE_BIN ?? "moonlight-runtime-profile";
const scenarios = {
  process: path.join(root, "runtime-profiler-scenarios/mixed-layer-journey-v1.yaml"),
  browser: path.join(root, "runtime-profiler-scenarios/mixed-layer-journey-browser-v1.yaml"),
};
const canonical = JSON.parse(
  readFileSync(path.join(root, "engine-scenarios/mixed-layer-journey-v1.json"), "utf8"),
);
assert(!existsSync(output), `mixed-layer evidence already exists and is immutable: ${output}`);

const revision = git(root, ["rev-parse", "HEAD"]);
const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]).length > 0;
const referenceRoot = values.reference ? path.resolve(values.reference) : null;
let parent: string | null = null;
if (referenceRoot) {
  parent = git(root, ["rev-parse", "HEAD^"]);
  assert.equal(
    git(referenceRoot, ["rev-parse", "HEAD"]),
    parent,
    "the reference must be a checkout of the candidate's first parent",
  );
  assert.equal(
    git(referenceRoot, ["status", "--porcelain", "--untracked-files=no"]),
    "",
    "the reference checkout must be clean",
  );
}
mkdirSync(output, { recursive: true });

const temporary = mkdtempSync(path.join(os.tmpdir(), "maps-mixed-layer-evidence-"));
try {
  const sites: Partial<Record<Role, string>> = {};
  const wasm: Partial<Record<Role, string>> = {};
  for (const [role, source] of [
    ["candidate", root],
    ["reference", referenceRoot],
  ] as const) {
    if (!source) continue;
    if (role === "reference") prepareReference(source);
    sites[role] = path.join(temporary, role);
    buildMixedLayerSite(source, sites[role]);
    wasm[role] = sha256(path.join(sites[role], "wasm", "maps_wasm_bg.wasm"));
  }

  const capture = (kind: keyof typeof scenarios, role: Role, bundle: string) => {
    const observations = `${bundle}.observations.jsonl`;
    const captured = invoke(
      profiler,
      ["capture", "--scenario", scenarios[kind], "--output", bundle],
      {
        MAPS_MIXED_LAYER_OBSERVATIONS: observations,
        MAPS_MIXED_LAYER_SITE: sites[role]!,
        MAPS_RUNTIME_PROFILE_IMPLEMENTATION: role,
      },
      true,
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
    return readFileSync(observations, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as MixedLayerJourneySample & Record<string, unknown>);
  };

  // Browser traces: one journey per revision.
  const roles = referenceRoot ? ROLES : (["candidate"] as const);
  const browser = Object.fromEntries(
    roles.map((role) => {
      const bundle = path.join(output, "browser", role);
      mkdirSync(path.dirname(bundle), { recursive: true });
      const [observation] = capture("browser", role, bundle);
      checkObservation(observation!, role);
      const summary = json(path.join(bundle, "chromium-trace-summary.json"));
      assert(summary.top_level_task_count > 0, `${role} journey produced no renderer-main tasks`);
      assert(summary.hot_path_count > 0, `${role} journey produced no normalized hot paths`);
      const markers = new Map<string, { occurrences: number }>(
        summary.boundary_markers.map(
          (marker: { direction: string; label: string; occurrences: number }) => [
            `${marker.direction}:${marker.label}`,
            marker,
          ],
        ),
      );
      // Maps checks that the journey produced its explicit JS → WASM crossings.
      assert(markers.has("js-to-wasm:frame-plan"), `${role}: no measured js-to-wasm frame-plan crossings`);
      return [
        role,
        {
          observation,
          trace: {
            topLevelTasks: summary.top_level_task_count,
            longTasks: summary.long_task_count,
            longTaskTotalDurationUs: summary.long_task_total_duration_us,
            boundaryMarkers: Object.fromEntries(
              [...markers].map(([label, marker]) => [label, marker.occurrences]),
            ),
          },
        },
      ];
    }),
  ) as Partial<Record<Role, { observation: MixedLayerJourneySample; trace: Record<string, unknown> }>>;

  if (!referenceRoot) {
    const evaluation = {
      schemaVersion: "maps.mixed-layer-journey-evaluation/v2",
      scenarioId: MIXED_LAYER_SCENARIO_ID,
      outcome: "unavailable",
      reasons: ["no parent checkout was given (--reference), so nothing was compared"],
      source: { revision, dirty },
      candidate: browser.candidate,
    };
    writeFileSync(path.join(output, "evaluation.json"), `${JSON.stringify(evaluation, null, 2)}\n`);
    process.stdout.write(
      `${JSON.stringify({
        scenarioId: MIXED_LAYER_SCENARIO_ID,
        outcome: evaluation.outcome,
        backend: browser.candidate!.observation.backend,
        trace: browser.candidate!.trace,
        output,
      })}\n`,
    );
  } else {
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
    const journeys: Record<Role, MixedLayerJourneySample[]> = { reference: [], candidate: [] };
    const processSamples: Record<Role, Array<{ round: number; durationMs: number; maxRssKib: number }>> =
      { reference: [], candidate: [] };
    const rounds: Array<MixedLayerRound & { round: number; evaluation: string }> = [];
    let environmentFingerprint: string | null = null;
    for (let index = 0; index < roundCount; index += 1) {
      const directory = path.join(output, "process", `round-${index + 1}`);
      mkdirSync(directory, { recursive: true });
      const order = index % 2 === 0 ? ROLES : ([...ROLES].reverse() as Role[]);
      for (const role of order) {
        const bundle = path.join(directory, role);
        const observed = capture("process", role, bundle);
        const metrics = json(path.join(bundle, "metrics.json"));
        assert.equal(metrics.samples.length, MINIMUM_SAMPLES, `${role} capture lost process samples`);
        // The warmup journey is observed too; only the measured ones are evidence.
        assert.equal(observed.length, MINIMUM_SAMPLES + 1, `${role} journeys were not all observed`);
        for (const observation of observed) checkObservation(observation, role);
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
      const pair = [
        "--reference",
        path.join(directory, "reference"),
        "--candidate",
        path.join(directory, "candidate"),
      ];
      const evaluation = invoke(
        moonlight,
        [
          "--runtime-profiler",
          profiler,
          ...pair,
          "--reference-uri",
          `artifact://maps/${MIXED_LAYER_SCENARIO_ID}/${parent}/round-${index + 1}`,
          "--candidate-uri",
          `artifact://maps/${MIXED_LAYER_SCENARIO_ID}/${revision}/round-${index + 1}`,
          "--minimum-score",
          String(MINIMUM_SCORE),
          "--minimum-samples",
          String(MINIMUM_SAMPLES),
        ],
        {},
        true,
      );
      writeFileSync(path.join(directory, "moonlight-evaluation.json"), evaluation.stdout);
      let result: { outcome?: unknown; summary?: unknown; metrics?: { runtimeScore?: unknown } } = {};
      try {
        result = JSON.parse(evaluation.stdout);
      } catch {
        // No parseable evaluation is no verdict.
      }
      rounds.push({
        round: index + 1,
        order,
        moonlightOutcome: typeof result.outcome === "string" ? result.outcome : "unavailable",
        moonlightSummary:
          typeof result.summary === "string"
            ? result.summary
            : `Moonlight produced no evaluation (exit ${evaluation.status}): ${evaluation.stderr.trim()}`,
        runtimeScore:
          typeof result.metrics?.runtimeScore === "number" ? result.metrics.runtimeScore : null,
        evaluation: path.relative(output, path.join(directory, "moonlight-evaluation.json")),
      });
    }

    const sameWorkload =
      sameMixedLayerWorkload(journeys.reference, journeys.candidate) &&
      sameMixedLayerWorkload([browser.reference!.observation], [browser.candidate!.observation]);
    const { outcome, reasons } = combineMixedLayerOutcome({
      browserComparability: browserComparability.status,
      rounds,
      sameWorkload,
    });
    const summary = {
      reference: summarizeMixedLayerJourneys(journeys.reference),
      candidate: summarizeMixedLayerJourneys(journeys.candidate),
    };
    const evaluation = {
      schemaVersion: "maps.mixed-layer-journey-evaluation/v2",
      scenarioId: MIXED_LAYER_SCENARIO_ID,
      outcome,
      reasons,
      policy: {
        owner: "moonlight",
        minimumScore: MINIMUM_SCORE,
        minimumSamples: MINIMUM_SAMPLES,
        meaning:
          "Parent-versus-candidate regression guard on runtime-profiler's reference-relative process score (#170 Q1a). Absolute timings on this machine are advisory.",
      },
      source: { revision, dirty, parent },
      workload: {
        viewport: canonical.viewport,
        phases: canonical.runtimePhases,
        backend: browser.candidate!.observation.backend,
        wasmSha256: wasm,
        sameWorkload,
      },
      environment: { fingerprint: environmentFingerprint },
      browser: {
        comparability: browserComparability.status,
        comparabilityReasons: browserComparability.reasons,
        reference: browser.reference,
        candidate: browser.candidate,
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
        browserHeap: "JS heap after GC is in each journey observation; GPU and WASM linear memory are unavailable (#76)",
      },
      unavailable: [
        "WebGPU backend: the pinned collector launches Chromium without WebGPU.",
        "GPU completion time: frame intervals are requestAnimationFrame intervals.",
      ],
      samples: { process: processSamples, journeys },
    };
    writeFileSync(path.join(output, "evaluation.json"), `${JSON.stringify(evaluation, null, 2)}\n`);
    if (values.report) {
      const reportPath = path.resolve(root, values.report);
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(
        reportPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            producer: "moonlight-runtime-profile",
            repository: "moritzbrantner/maps",
            revision: dirty ? null : revision,
            source: { revision, dirty, parent },
            generatedAt: new Date().toISOString(),
            status: outcome,
            description:
              "Mixed-layer Map View journey (#170): the parent revision and this revision, each built once, driven by one journey and interleaved in one job. Moonlight's score ≥ 75 policy is a regression guard; timings are advisory.",
            metrics: [
              {
                id: "mixed-layer-moonlight",
                label: "Moonlight evaluation (minimum score 75, 5 samples per round)",
                state: outcome,
                value: reasons.length > 0 ? `${outcome}: ${reasons.join("; ")}` : outcome,
              },
              ...rounds.map((round) => ({
                id: `mixed-layer-round-${round.round}`,
                label: `Round ${round.round} runtime score (${round.order.join(" → ")})`,
                state: round.moonlightOutcome,
                value: round.runtimeScore ?? round.moonlightSummary,
              })),
            ],
            evaluation,
            accomplishments: [],
          },
          null,
          2,
        )}\n`,
      );
    }
    process.stdout.write(
      `${JSON.stringify({
        scenarioId: MIXED_LAYER_SCENARIO_ID,
        outcome,
        reasons,
        runtimeScores: rounds.map((round) => round.runtimeScore),
        browserComparability: browserComparability.status,
        summary,
        output,
      })}\n`,
    );
    if (outcome !== "passed") process.exitCode = 1;
  }
} finally {
  rmSync(temporary, { force: true, recursive: true });
}

/** The journey's Maps observation is complete: every phase counted, picks and heap observed. */
function checkObservation(observation: Record<string, any>, role: Role) {
  assert.equal(observation.schemaVersion, "maps.mixed-layer-journey-observation/v1");
  assert.equal(observation.scenarioId, canonical.id);
  assert.equal(observation.implementation, role);
  assert.match(observation.backend, /^(wgpu|canvas2d)$/);
  assert.deepEqual(Object.keys(observation.phases), canonical.runtimePhases);
  for (const [name, phase] of Object.entries<{ work: Record<string, unknown> }>(observation.phases)) {
    assert(
      Object.values(phase.work).every((value) => Number.isInteger(value)),
      `${role} phase ${name} has incomplete work counters`,
    );
  }
  assert(observation.picks.count >= 9, `${role}: pointer → interaction latency was not observed`);
  assert(
    observation.memory.jsHeapAfterGc.every(
      (sample: { jsHeapUsedBytes: unknown }) => typeof sample.jsHeapUsedBytes === "number",
    ),
    `${role}: JS heap samples are unavailable`,
  );
}

/** The parent builds with its own dependencies and WASM package; prepare what is missing. */
function prepareReference(source: string) {
  if (!existsSync(path.join(source, "node_modules"))) {
    invoke("bun", ["install", "--frozen-lockfile"], {}, false, source);
  }
  if (!existsSync(path.join(source, "dist", "wasm", "maps_wasm_bg.wasm"))) {
    invoke("bun", ["run", "build:wasm"], {}, false, source);
  }
}

function invoke(
  program: string,
  args: string[],
  env?: Record<string, string>,
  allowFailure?: false,
  cwd?: string,
): string;
function invoke(
  program: string,
  args: string[],
  env: Record<string, string>,
  allowFailure: true,
): { status: number | null; stdout: string; stderr: string };
function invoke(
  program: string,
  args: string[],
  env: Record<string, string> = {},
  allowFailure = false,
  cwd = root,
) {
  const result = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 8 * 1024 * 1024,
    timeout: 900_000,
  });
  if (result.error) throw result.error;
  if (allowFailure) return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  assert.equal(
    result.status,
    0,
    `${program} ${args[0]} failed\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}

function git(cwd: string, args: string[]) {
  return invoke("git", args, {}, false, cwd).trim();
}

function json(file: string) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
