/**
 * MapLibre oracle gate (#306). For every named scenario (`oracle/scenarios.ts`) it renders the
 * fixture through `MapView flatRuntime="maplibre"` and `flatRuntime="maps"` and checks:
 *
 * 1. image: NVIDIA FLIP of the map pixels, mean ≤ FLIP_MEAN_MAX and p99 ≤ FLIP_P99_MAX
 *    (or the scenario's measured MapLibre-vs-MapLibre noise floor, rounded up, if higher);
 * 2. interaction: the scripted hovers/clicks pick the same feature ids, and pan/zoom end in
 *    the same bounds (within BOUNDS_TOLERANCE_PX on screen);
 * 3. time: frame time of a scripted camera loop ≤ FRAME_TIME_MARGIN × MapLibre's (each side's
 *    fastest interleaved round of back-to-back frame batches; see FRAME_TIMING).
 *    A reported target, not a blocking gate (#343): on a hardware GPU a valid ratio over it is
 *    shown but only invalid or incomparable timing fails; software adapters (CI) are advisory.
 *
 * Images and interactions use SwiftShader (as the e2e suite does), so they are deterministic
 * and match CI. Timing runs in a second browser that asks for the local GPU.
 *
 * ```text
 * bun run oracle                       every scenario, all gates
 * bun run oracle -- --only labels      only these scenarios (repeatable)
 * bun run oracle -- --no-timing        image + interaction gates only
 * bun run oracle -- --out DIR          report directory (default target/oracle)
 * bun run oracle -- --list             scenario names
 * bun run oracle -- --canvas           the Canvas2D lane (default report target/oracle-canvas)
 * bun run oracle -- --with-canvas      both lanes over one MapLibre reference (Canvas in DIR/canvas)
 * bun run oracle -- --shard K/N        every Nth scenario from the Kth on (CI runs all N)
 * ```
 *
 * The Canvas2D lane (#346) hides WebGPU from the Maps page, so Maps draws through its Canvas2D
 * fallback, and gates image and interaction against the same MapLibre reference. Frame time is
 * not gated there. Its image limits and known gaps are each scenario's `canvas` entry: Canvas
 * antialiasing differs from the GPU's, so measured per-scenario tolerances are recorded there.
 * The reference does not depend on the lane, so `--with-canvas` renders it and its noise floor once.
 *
 * A failing gate listed in a scenario's `knownGaps` is reported, not failed; a listed image or
 * interaction gap that passes fails the run until its entry is removed. Time gaps are judged
 * only on a hardware GPU, where a stale one is reported.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, loadavg, platform, release } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { chromium, type Browser, type Page } from "@playwright/test";
import { createServer } from "vite";

import { browserTestPort } from "../e2e/helpers/test-port.ts";
import { WEBGPU_SWIFTSHADER_ARGS } from "../e2e/helpers/webgpu-args.ts";
import { renderReport } from "./report.ts";
import {
  judgeOracleGates,
  summarizeTiming,
  type TimingAttempt,
  type TimingFingerprint,
  type TimingRuntime,
} from "./timing-evidence.ts";
import {
  BOUNDS_TOLERANCE_PX,
  FLIP_MEAN_MAX,
  FLIP_P99_MAX,
  FRAME_TIME_MARGIN,
  TILE_ORIGIN,
  boundsOf,
  isNorthUp,
  scenarios,
  toScreen,
  type FrameTiming,
  type Scenario,
  type Step,
} from "./scenarios.ts";
import { demPng, SPRITE_JSON, spritePng, tilePng } from "./tiles.ts";
import { vectorTile } from "./vector-tiles.ts";

type Runtime = TimingRuntime;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const only = args.flatMap((arg, index) => (args[index - 1] === "--only" ? [arg] : []));
const canvasOnly = args.includes("--canvas");
const timing = !args.includes("--no-timing") && !canvasOnly;
const outDir = path.resolve(
  option("--out") ?? path.join(root, canvasOnly ? "target/oracle-canvas" : "target/oracle"),
);
/** One Maps renderer gated against the MapLibre reference, with its own report. */
type Lane = { canvas: boolean; outDir: string };
const lanes: Lane[] = canvasOnly
  ? [{ canvas: true, outDir }]
  : args.includes("--with-canvas")
    ? [
        { canvas: false, outDir },
        { canvas: true, outDir: path.join(outDir, "canvas") },
      ]
    : [{ canvas: false, outDir }];
const shard = parseShard(option("--shard"));
const python = process.env.ORACLE_PYTHON ?? "python3";
/**
 * Frame timing (#338, as render-engine#30 and 2d-lab#63): an untimed warm-up, then frames back
 * to back in batches, so an idle GPU does not drop to a lower power state mid-run. A round's
 * time is the median of its batch means.
 */
const FRAME_TIMING: FrameTiming = process.env.CI
  ? { batchFrames: 64, batches: 1, orbitFrames: 180, warmupFrames: 20, warmupMs: 250 }
  : { batchFrames: 64, batches: 5, orbitFrames: 180, warmupFrames: 30, warmupMs: 500 };
/** Interleaved Maps/MapLibre rounds per scenario; each side keeps its fastest round. */
const TIMING_ROUNDS = process.env.CI ? 1 : 2;
/** Extra round pairs a ratio over the margin gets before it is reported as over target. */
const TIMING_RETRIES = process.env.CI ? 0 : 2;
/** Raster crossfades (300 ms in both runtimes) and label placement settle within this. */
const SETTLE_MS = 800;
/** MapLibre defers a first ambiguous wheel event for 40 ms; never send tick two on that boundary.
 * This remains inside its 400 ms multi-notch gesture window. (#365) */
const WHEEL_TICK_GAP_MS = 100;

if (args.includes("--list")) {
  for (const scenario of scenarios) console.log(`${scenario.name}\t${scenario.capability}`);
  process.exit(0);
}
const unknown = only.find((name) => !scenarios.some((scenario) => scenario.name === name));
if (unknown) {
  console.error(`unknown scenario ${unknown} (see --list)`);
  process.exit(1);
}
// The reference must be the pinned MapLibre: a stale install renders and handles input
// differently, so every gate would compare against the wrong oracle.
const pinnedMaplibre = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const expectedMaplibre =
  pinnedMaplibre.dependencies?.["maplibre-gl"] ?? pinnedMaplibre.devDependencies?.["maplibre-gl"];
const installedMaplibre = maplibreVersion();
if (expectedMaplibre && /^\d/.test(expectedMaplibre) && installedMaplibre !== expectedMaplibre) {
  console.error(
    `maplibre-gl ${installedMaplibre ?? "missing"} is installed, but package.json pins ${expectedMaplibre}; reinstall dependencies (bun install --frozen-lockfile)`,
  );
  process.exit(1);
}

/** Hardware GPU, vsync and frame-rate cap off: rAF intervals measure the frame's work. */
const GPU_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-gpu",
  "--ignore-gpu-blocklist",
  "--use-angle=vulkan",
  "--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan",
  "--disable-gpu-vsync",
  "--disable-frame-rate-limit",
];
const UNTHROTTLED_ARGS = ["--disable-gpu-vsync", "--disable-frame-rate-limit"];

for (const lane of lanes) mkdirSync(lane.outDir, { recursive: true });
const port = browserTestPort(5191);
const server = await createServer({
  configFile: path.join(root, "vite.config.ts"),
  logLevel: "error",
  optimizeDeps: { entries: ["oracle/index.html"] },
  root,
  // Bun's isolated installs link packages (and MapLibre's worker) from outside the root.
  server: { fs: { strict: false }, host: "127.0.0.1", port, strictPort: true },
});
await server.listen();
const baseUrl = `http://127.0.0.1:${port}`;

const images = await chromium.launch({ args: WEBGPU_SWIFTSHADER_ARGS });
let timer: Browser | null = null;
let adapter = { renderer: "none", software: true };
/** The Maps base renderer the timing browser got (wgpu on a GPU, else a fallback). */
let timingBaseRenderer: string | null = null;
if (timing) {
  timer = await chromium.launch({
    args: process.env.CI ? [...WEBGPU_SWIFTSHADER_ARGS, ...UNTHROTTLED_ARGS] : GPU_ARGS,
  });
  adapter = await probeAdapter(timer);
}
const gateTiming = timing && !adapter.software;
console.log(
  `timing adapter: ${adapter.renderer}; frame-time target: ${
    gateTiming
      ? `≤ ${FRAME_TIME_MARGIN.toFixed(2)}× MapLibre, reported (only invalid timing fails)`
      : timing
        ? "advisory"
        : "off"
  }`,
);
console.log(
  `${"scenario".padEnd(24)}${"FLIP mean".padStart(10)}${"FLIP p99".padStart(10)}  ${"input".padEnd(8)}${"maps ms".padStart(9)}${"ml ms".padStart(9)}${"ratio".padStart(7)}  result`,
);

type ScenarioResult = Awaited<ReturnType<typeof runScenario>>[number];
const results = lanes.map((): ScenarioResult[] => []);
const selected = scenarios.filter(
  (entry, index) =>
    (!only.length || only.includes(entry.name)) && index % shard.count === shard.index,
);
try {
  for (const scenario of selected) {
    const fmt = (value: number | null, digits = 3) =>
      value === null ? "-" : value.toFixed(digits);
    for (const [index, result] of (await runScenario(scenario)).entries()) {
      results[index]!.push(result);
      const lane = lanes.length > 1 && lanes[index]!.canvas ? "  (Canvas2D)" : "";
      console.log(
        `${scenario.name.padEnd(24)}${fmt(result.image.mean, 4).padStart(10)}${fmt(result.image.p99, 4).padStart(10)}  ${(result.unsupported ? "-" : result.interaction.ok ? "same" : "DIFFER").padEnd(8)}${fmt(result.time.mapsMs).padStart(9)}${fmt(result.time.maplibreMs).padStart(9)}${fmt(result.time.ratio, 2).padStart(7)}  ${result.verdict}${lane}`,
      );
    }
  }
} finally {
  await images.close();
  await timer?.close();
  await server.close();
}

for (const [index, lane] of lanes.entries()) {
  const laneTiming = timing && !lane.canvas;
  const report = {
    adapter: { ...adapter, mapsBaseRenderer: laneTiming ? timingBaseRenderer : null },
    boundsTolerancePx: BOUNDS_TOLERANCE_PX,
    commit: gitCommit(),
    flipMeanMax: FLIP_MEAN_MAX,
    flipP99Max: FLIP_P99_MAX,
    frameTimeGate: gateTiming && !lane.canvas,
    frameTimeMargin: FRAME_TIME_MARGIN,
    timing: { ...FRAME_TIMING, retries: TIMING_RETRIES, rounds: TIMING_ROUNDS },
    generatedAt: new Date().toISOString(),
    maplibreVersion: installedMaplibre,
    timingEnvironment: laneTiming
      ? {
          browserVersion: timer?.version() ?? null,
          browserFlags: process.env.CI ? [...WEBGPU_SWIFTSHADER_ARGS, ...UNTHROTTLED_ARGS] : GPU_ARGS,
          host: { arch: arch(), node: process.version, platform: platform(), release: release() },
          sourceDirty: gitDirty(),
          bunLockSha256: fileSha256("bun.lock"),
          wasmSha256: fileSha256("public/wasm/maps_wasm_bg.wasm"),
        }
      : null,
    passed: results[index]!.every((result) => result.passed),
    scenarios: results[index]!,
  };
  writeFileSync(path.join(lane.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(path.join(lane.outDir, "index.html"), renderReport(report));
  console.log(`report: ${path.relative(process.cwd(), path.join(lane.outDir, "index.html"))}`);
}
if (timing) console.log(`Maps base renderer while timing: ${timingBaseRenderer ?? "unknown"}`);
process.exit(results.flat().every((result) => result.passed) ? 0 : 1);

// ---------------------------------------------------------------------------------------

/** `K/N`, 1-based. Every scenario is in exactly one of the N shards. */
function parseShard(value: string | undefined) {
  if (!args.includes("--shard")) return { count: 1, index: 0 };
  const [, k, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? "") ?? [];
  if (!k || !n || Number(k) > Number(n)) {
    console.error(`--shard needs K/N with 1 <= K <= N, not ${value}`);
    process.exit(1);
  }
  return { count: Number(n), index: Number(k) - 1 };
}

/** One result per lane, in the order of `lanes`. */
async function runScenario(scenario: Scenario) {
  const write = (file: string, png: Buffer) => {
    for (const lane of lanes) writeFileSync(path.join(lane.outDir, file), png);
    return file;
  };
  if (scenario.unsupported) {
    const result = await unsupportedResult(scenario, write);
    return lanes.map(() => result);
  }

  const picks: PickPoints = new Map();
  const reference = await capture(images, scenario, "maplibre", true, picks);
  const candidates = [];
  for (const lane of lanes) {
    candidates.push(await capture(images, scenario, "maps", true, picks, lane.canvas));
  }
  const floorRun = await capture(images, scenario, "maplibre", false, picks);

  const files = {
    flip: `${scenario.name}.flip.png`,
    maplibre: write(`${scenario.name}.maplibre.png`, reference.png),
    maps: `${scenario.name}.maps.png`,
  };
  const repeat = write(`${scenario.name}.maplibre-repeat.png`, floorRun.png);
  for (const [index, lane] of lanes.entries()) {
    writeFileSync(path.join(lane.outDir, files.maps), candidates[index]!.png);
  }
  // Single-threaded processes, and no page is open: they can run side by side.
  const [floor, ...flips] = await Promise.all([
    runFlip(outDir, files.maplibre, repeat, null),
    ...lanes.map((lane) => runFlip(lane.outDir, files.maplibre, files.maps, files.flip)),
  ]);

  const judgedLanes = [];
  for (const [index, lane] of lanes.entries()) {
    judgedLanes.push(
      await judgeLane(scenario, lane, reference, candidates[index]!, flips[index]!, floor, files),
    );
  }
  return judgedLanes;
}

type Capture = Awaited<ReturnType<typeof capture>>;

async function judgeLane(
  scenario: Scenario,
  { canvas }: Lane,
  reference: Capture,
  candidate: Capture,
  flip: Flip,
  floor: Flip,
  files: { flip: string; maplibre: string; maps: string },
) {
  // A principled per-scenario limit: MapLibre's own run-to-run noise, rounded up; on the
  // Canvas lane, also the scenario's recorded Canvas antialiasing tolerance.
  const lane = canvas ? (scenario.canvas ?? {}) : {};
  const meanMax = Math.max(
    FLIP_MEAN_MAX,
    Math.ceil(floor.mean * 1000) / 1000,
    lane.flipMeanMax ?? 0,
  );
  const p99Max = Math.max(FLIP_P99_MAX, Math.ceil(floor.p99 * 100) / 100, lane.flipP99Max ?? 0);
  const knownGaps = canvas ? (lane.knownGaps ?? []) : scenario.knownGaps;
  const imageOk = candidate.error === null && flip.mean <= meanMax && flip.p99 <= p99Max;

  const interaction = compareInteractions(scenario, reference.steps, candidate.steps);
  const interactionOk = candidate.error === null && interaction.ok;

  const gateLaneTiming = gateTiming && !canvas;
  const attempts: TimingAttempt[] = [];
  const measure = () =>
    summarizeTiming(attempts, {
      expectedBatches: FRAME_TIMING.batches,
      minRounds: TIMING_ROUNDS,
      requireHardwareRenderers: gateLaneTiming,
      viewport: scenario.size,
    });
  if (timer && !canvas) {
    const runPair = async (round: number) => {
      // Alternate the order so neither runtime always runs on a warmer browser.
      const order: Runtime[] = round % 2 ? ["maps", "maplibre"] : ["maplibre", "maps"];
      for (const runtime of order) {
        attempts.push(await measureFrameTime(timer, scenario, runtime, round));
      }
    };
    let round = 0;
    for (; round < TIMING_ROUNDS; round++) await runPair(round);
    for (let retry = 0; retry < TIMING_RETRIES && gateTiming; retry++, round++) {
      const current = measure();
      // Incomplete evidence cannot be repaired by selecting only later, successful rounds.
      if (
        current.validity !== "valid" ||
        (current.ratio !== null && current.ratio <= FRAME_TIME_MARGIN)
      ) {
        break;
      }
      await runPair(round);
    }
  }
  const time = measure();
  const judged = judgeOracleGates(knownGaps, imageOk, interactionOk, time, gateLaneTiming);

  return {
    capability: scenario.capability,
    errors: { maplibre: reference.error, maps: candidate.error },
    files,
    gates: judged.gates,
    image: { ...flip, floor, meanMax, p99Max },
    interaction,
    knownGaps,
    mapsBaseRenderer: candidate.baseRenderer,
    name: scenario.name,
    origin: scenario.origin,
    passed: judged.passed,
    time,
    unsupported: null,
    verdict: judged.verdict,
  };
}

/** MapLibre reference only: Maps has no implementation to gate (see `Unsupported`). */
async function unsupportedResult(scenario: Scenario, write: (file: string, png: Buffer) => string) {
  const unsupported = scenario.unsupported!;
  const reference = await capture(images, scenario, "maplibre", false, new Map());
  if (reference.error) throw new Error(`${scenario.name}/maplibre: ${reference.error}`);
  return {
    capability: scenario.capability,
    errors: { maplibre: reference.error, maps: null },
    files: {
      flip: null,
      maplibre: write(`${scenario.name}.maplibre.png`, reference.png),
      maps: null,
    },
    gates: null,
    image: { floor: null, mean: null, meanMax: null, p99: null, p99Max: null },
    interaction: { ok: true, steps: [] },
    knownGaps: scenario.knownGaps,
    mapsBaseRenderer: null,
    name: scenario.name,
    origin: scenario.origin,
    passed: true,
    time: summarizeTiming([], {
      expectedBatches: FRAME_TIMING.batches,
      minRounds: TIMING_ROUNDS,
      requireHardwareRenderers: gateTiming,
      viewport: scenario.size,
    }),
    unsupported,
    verdict: `unsupported: #${unsupported.issue}`,
  };
}

type StepResult = {
  label: string;
  kind: Step["kind"];
  hovered: Record<string, string | null>;
  selected: Record<string, string | null>;
  bounds: [number, number, number, number] | null;
  /** Camera after a pan/wheel/rotate step on a rotated or pitched scenario. */
  view: { center: [number, number]; zoom: number; bearing: number; pitch: number } | null;
  zoom: number | null;
  /** Ordered events since the start of this step, for failures on the same source SHA. */
  events: Array<{ kind: string; layer: string; id: string | null; source: string }>;
  inputs: Array<{ kind: string; x: number; y: number; timeMs: number; deltaY: number | null }>;
  readiness: Record<string, unknown>;
};

/**
 * Screen points of hover/click steps on rotated or pitched cameras, by step index. MapLibre
 * projects them during the reference run; Maps then points at the same pixels.
 */
type PickPoints = Map<number, { x: number; y: number }>;

async function openFixture(
  browser: Browser,
  scenario: Scenario,
  runtime: Runtime,
  { attributeFrames = false, canvas = false } = {},
) {
  const page = await browser.newPage({
    deviceScaleFactor: 1,
    viewport: { height: scenario.size.height, width: scenario.size.width },
  });
  // Before any page script, so both runtimes' frame callbacks are wrapped identically.
  if (attributeFrames) await page.addInitScript(installFrameAttribution);
  // The Canvas2D lane: without `navigator.gpu`, Maps draws through its Canvas2D fallback.
  if (canvas && runtime === "maps") {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => undefined });
    });
  }
  const errors: string[] = [];
  /** Console errors only explain a readiness timeout; page errors fail the capture. */
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
  });
  await page.route(`${TILE_ORIGIN}/**`, (route) => {
    const served = serveTile(decodeURIComponent(new URL(route.request().url()).pathname));
    if (!served) return route.fulfill({ status: 404 });
    return route.fulfill({ ...served, headers: { "Access-Control-Allow-Origin": "*" } });
  });
  const query = new URLSearchParams({ runtime, scenario: scenario.name });
  await page.goto(`${baseUrl}/oracle/index.html?${query}`);
  await waitReady(page, runtime, scenario.tileFree ?? false).catch((error: Error) => {
    const logged = [...errors, ...consoleErrors.slice(0, 5)];
    throw new Error(
      `${error.message}${logged.length ? `; page errors: ${logged.join(" | ")}` : ""}`,
    );
  });
  return { errors, page };
}

/** Everything under TILE_ORIGIN: raster, vector, DEM tiles, glyph ranges and the sprite. */
function serveTile(pathname: string): { body: Buffer; contentType: string } | null {
  const tile = /^\/([\w-]+)\/(\d+)\/(\d+)\/(\d+)\.(png|mvt)$/.exec(pathname);
  if (tile) {
    const [, pattern, z, x, y, extension] = tile;
    const [tz, tx, ty] = [Number(z), Number(x), Number(y)];
    if (extension === "mvt") {
      return { body: vectorTile(tz, tx, ty), contentType: "application/vnd.mapbox-vector-tile" };
    }
    if (pattern === "dem") return { body: demPng(tz, tx, ty), contentType: "image/png" };
    return { body: tilePng(pattern!, tz, tx, ty), contentType: "image/png" };
  }
  const glyphs = /^\/glyphs\/([^/]+)\/(\d+-\d+)\.pbf$/.exec(pathname);
  if (glyphs) {
    // Only the Latin-1 range is committed; other ranges are empty glyph sets.
    const file = path.join(root, "oracle/glyphs", glyphs[1]!, `${glyphs[2]}.pbf`);
    return {
      body: existsSync(file) ? readFileSync(file) : Buffer.alloc(0),
      contentType: "application/x-protobuf",
    };
  }
  if (pathname === "/sprite/oracle.json") {
    return { body: Buffer.from(JSON.stringify(SPRITE_JSON)), contentType: "application/json" };
  }
  if (pathname === "/sprite/oracle.png") return { body: spritePng(), contentType: "image/png" };
  return null;
}

async function capture(
  browser: Browser,
  scenario: Scenario,
  runtime: Runtime,
  interact: boolean,
  picks: PickPoints,
  canvas = false,
) {
  const { errors, page } = await openFixture(browser, scenario, runtime, { canvas }).catch(
    (error: Error) => {
      throw new Error(`${scenario.name}/${runtime}: ${error.message}`);
    },
  );
  try {
    const baseRenderer = await page
      .locator('canvas[data-flat-runtime="maps"]')
      .first()
      .getAttribute("data-map-base-renderer", { timeout: 1000 })
      .catch(() => null);
    if (canvas && runtime === "maps" && baseRenderer !== "canvas2d") {
      errors.unshift(`Canvas lane drew with base renderer ${baseRenderer}, not canvas2d`);
    }
    const png = await page.locator("#map").screenshot({ animations: "disabled" });
    const steps: StepResult[] = [];
    if (interact) {
      for (const [index, step] of scenario.steps.entries()) {
        steps.push(await perform(page, scenario, step, index, picks));
      }
    }
    return { baseRenderer, error: errors[0] ?? null, png, steps };
  } finally {
    await page.close();
  }
}

async function waitReady(page: Page, runtime: Runtime, tileFree: boolean) {
  if (runtime === "maps") {
    await page.waitForSelector('[data-map-ready="true"]', { timeout: 30_000 });
    const canvasState = () =>
      page.evaluate(() =>
        JSON.stringify(
          document.querySelector<HTMLCanvasElement>('canvas[data-flat-runtime="maps"]')?.dataset ??
            null,
        ),
      );
    await page
      .waitForFunction(
        (tileFree) => {
          const canvas = document.querySelector<HTMLCanvasElement>(
            'canvas[data-flat-runtime="maps"]',
          );
          return (
            canvas !== null &&
            canvas.dataset.mapBaseRenderer !== "pending" &&
            (tileFree ||
              Number(canvas.dataset.mapBaseTiles) > 0 ||
              Number(canvas.dataset.mapVectorTiles) > 0) &&
            canvas.dataset.mapSourceState !== "loading" &&
            canvas.dataset.mapBasePendingTiles === "0"
          );
        },
        tileFree,
        { timeout: 30_000 },
      )
      .catch(async (error: Error) => {
        throw new Error(`${error.message}; canvas ${await canvasState()}`);
      });
  } else {
    await page
      .waitForFunction(
        () => {
          const map = window.__oracle?.maplibre;
          return Boolean(map && map.loaded() && map.areTilesLoaded() && !map.isMoving());
        },
        undefined,
        { timeout: 30_000 },
      )
      .catch(async (error: Error) => {
        const state = await page.evaluate(() => {
          const map = window.__oracle?.maplibre;
          return map
            ? {
                areTilesLoaded: map.areTilesLoaded(),
                isMoving: map.isMoving(),
                loaded: map.loaded(),
              }
            : null;
        });
        throw new Error(`${error.message}; maplibre ${JSON.stringify(state)}`);
      });
  }
  await page.waitForFunction(() => window.__oracle?.controller !== null, undefined, {
    timeout: 10_000,
  });
  await settle(page, runtime);
}

/** Waits until tiles are loaded and the camera has stopped, then for crossfades to end. */
async function settle(page: Page, runtime: Runtime) {
  let previous = "";
  let stableSince = Date.now();
  const deadline = Date.now() + 10_000;
  let settled = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate((maps) => {
      const view = window.__oracle.viewState();
      const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-flat-runtime="maps"]');
      const map = window.__oracle.maplibre;
      const busy = maps
        ? canvas?.dataset.mapBasePendingTiles !== "0" ||
          canvas?.dataset.mapSourceState === "loading"
        : !map || !map.areTilesLoaded() || map.isMoving();
      return JSON.stringify({ busy, view });
    }, runtime === "maps");
    if (state !== previous) {
      previous = state;
      stableSince = Date.now();
    } else if (!JSON.parse(state).busy && Date.now() - stableSince >= 250) {
      settled = true;
      break;
    }
    await page.waitForTimeout(50);
  }
  if (!settled) throw new Error(`${runtime}: map did not become idle (last state ${previous})`);
  await page.waitForTimeout(SETTLE_MS);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function perform(
  page: Page,
  scenario: Scenario,
  step: Step,
  index: number,
  picks: PickPoints,
): Promise<StepResult> {
  const eventOffsets = await page.evaluate(() => ({
    events: window.__oracle.events.length,
    inputs: window.__oracle.inputs.length,
  }));
  const box = (await page.locator("#map").boundingBox())!;
  const center = { x: box.x + scenario.size.width / 2, y: box.y + scenario.size.height / 2 };
  const runtime = new URL(page.url()).searchParams.get("runtime") as Runtime;
  const view = await page.evaluate(() => window.__oracle.viewState());
  const camera = view ? { center: view.center, zoom: view.zoom } : scenario.camera;
  const northUp = isNorthUp(scenario.camera);
  if (step.kind === "hover" || step.kind === "click") {
    let point = northUp ? toScreen(step.at, camera, scenario.size) : picks.get(index);
    if (!point) {
      if (runtime !== "maplibre")
        throw new Error(`${scenario.name}: no reference pixel for step ${index}`);
      point = await page.evaluate((at) => window.__oracle.maplibre!.project(at), step.at);
      picks.set(index, point);
    }
    await page.mouse.move(box.x + point.x, box.y + point.y, { steps: 4 });
    if (step.kind === "click") await page.mouse.click(box.x + point.x, box.y + point.y);
  } else if (step.kind === "pan" || step.kind === "rotate") {
    const button = step.kind === "rotate" ? "right" : "left";
    const start = {
      x: center.x + (step.kind === "pan" ? (step.from?.[0] ?? 0) : 0),
      y: center.y + (step.kind === "pan" ? (step.from?.[1] ?? 0) : 0),
    };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down({ button });
    await page.mouse.move(start.x + step.by[0], start.y + step.by[1], { steps: 12 });
    // Hold still before releasing: the step checks where a drag lands, not release inertia.
    await page.waitForTimeout(300);
    await page.mouse.up({ button });
  } else {
    await page.mouse.move(center.x + step.at[0], center.y + step.at[1]);
    for (let tick = 0; tick < step.ticks; tick++) {
      await page.mouse.wheel(0, step.deltaY);
      await page.waitForTimeout(WHEEL_TICK_GAP_MS);
    }
  }
  await settle(page, runtime);
  const state = await page.evaluate((offsets) => {
    const hovered: Record<string, string | null> = {};
    const selected: Record<string, string | null> = {};
    for (const event of window.__oracle.events) {
      (event.kind === "hover" ? hovered : selected)[event.layer] = event.id;
    }
    const map = window.__oracle.maplibre;
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-flat-runtime="maps"]');
    return {
      events: window.__oracle.events.slice(offsets.events),
      inputs: window.__oracle.inputs.slice(offsets.inputs),
      hovered,
      readiness: map
        ? { loaded: map.loaded(), tilesLoaded: map.areTilesLoaded(), moving: map.isMoving() }
        : {
            sourceState: canvas?.dataset.mapSourceState ?? null,
            pendingTiles: canvas?.dataset.mapBasePendingTiles ?? null,
          },
      selected,
      view: window.__oracle.viewState(),
    };
  }, eventOffsets);
  const moved = step.kind !== "hover" && step.kind !== "click";
  return {
    bounds: moved && northUp && state.view ? boundsOf(state.view, scenario.size) : null,
    hovered: state.hovered,
    kind: step.kind,
    label: step.label,
    selected: state.selected,
    view:
      moved && !northUp && state.view
        ? {
            bearing: state.view.bearing ?? 0,
            center: state.view.center,
            pitch: state.view.pitch ?? 0,
            zoom: state.view.zoom,
          }
        : null,
    zoom: state.view?.zoom ?? null,
    events: state.events,
    inputs: state.inputs,
    readiness: state.readiness,
  };
}

/**
 * How far two rotated/pitched cameras put the view's corners apart, in screen pixels: the
 * center offset plus the corner displacement of the zoom, bearing and pitch differences.
 */
function viewErrorPx(
  a: NonNullable<StepResult["view"]>,
  b: NonNullable<StepResult["view"]>,
  scenario: Scenario,
) {
  const world = 512 * 2 ** a.zoom;
  const dx = Math.abs(a.center[0] - b.center[0]) * (world / 360);
  const dy = Math.abs(mercatorY(a.center[1]) - mercatorY(b.center[1])) * (world / (2 * Math.PI));
  const halfDiagonal = Math.hypot(scenario.size.width, scenario.size.height) / 2;
  const radians = (degrees: number) => (Math.abs(degrees) * Math.PI) / 180;
  const bearing = ((a.bearing - b.bearing + 540) % 360) - 180;
  return Math.max(
    Math.hypot(dx, dy),
    Math.abs(2 ** (a.zoom - b.zoom) - 1) * halfDiagonal,
    radians(bearing) * halfDiagonal,
    radians(a.pitch - b.pitch) * (scenario.size.height / 2),
  );
}

function compareInteractions(scenario: Scenario, reference: StepResult[], candidate: StepResult[]) {
  const steps = scenario.steps.map((step, index) => {
    const expected = reference[index];
    const actual = candidate[index];
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
    let boundsPx: number | null = null;
    if (expected?.bounds && actual?.bounds && expected.zoom !== null) {
      // Edge error in screen pixels at the reference zoom.
      const world = 512 * 2 ** expected.zoom;
      const pxPerDegree = world / 360;
      const [w0, s0, e0, n0] = expected.bounds;
      const [w1, s1, e1, n1] = actual.bounds;
      const latPx = (a: number, b: number) =>
        Math.abs(mercatorY(a) - mercatorY(b)) * (world / (2 * Math.PI));
      boundsPx = Math.max(
        Math.abs(w0 - w1) * pxPerDegree,
        Math.abs(e0 - e1) * pxPerDegree,
        latPx(s0, s1),
        latPx(n0, n1),
      );
    } else if (expected?.view && actual?.view) {
      boundsPx = viewErrorPx(expected.view, actual.view, scenario);
    }
    const picksSame =
      expected !== undefined &&
      actual !== undefined &&
      same(expected.hovered, actual.hovered) &&
      same(expected.selected, actual.selected);
    const boundsSame =
      boundsPx === null
        ? expected?.bounds === actual?.bounds && expected?.view === actual?.view
        : boundsPx <= BOUNDS_TOLERANCE_PX;
    return {
      bounds: { maplibre: expected?.bounds ?? null, maps: actual?.bounds ?? null, px: boundsPx },
      boundsOk: boundsSame,
      events: { maplibre: expected?.events ?? [], maps: actual?.events ?? [] },
      view: { maplibre: expected?.view ?? null, maps: actual?.view ?? null },
      hovered: { maplibre: expected?.hovered ?? null, maps: actual?.hovered ?? null },
      inputs: { maplibre: expected?.inputs ?? [], maps: actual?.inputs ?? [] },
      label: step.label,
      ok: picksSame && boundsSame,
      picksOk: picksSame,
      readiness: { maplibre: expected?.readiness ?? null, maps: actual?.readiness ?? null },
      selected: { maplibre: expected?.selected ?? null, maps: actual?.selected ?? null },
    };
  });
  return { ok: steps.every((step) => step.ok), steps };
}

function mercatorY(latitude: number) {
  const sin = Math.sin((latitude * Math.PI) / 180);
  return Math.log((1 + sin) / (1 - sin)) / 2;
}

function sortKeys(value: unknown) {
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

async function measureFrameTime(
  browser: Browser,
  scenario: Scenario,
  runtime: Runtime,
  round: number,
): Promise<TimingAttempt> {
  const attempt: TimingAttempt = {
    batchMeansMs: null,
    error: null,
    fingerprint: null,
    rendererAfter: null,
    rendererBefore: null,
    round,
    runtime,
  };
  let page: Page | null = null;
  try {
    const fixture = await openFixture(browser, scenario, runtime, { attributeFrames: true });
    page = fixture.page;
    attempt.fingerprint = await page.evaluate((): TimingFingerprint => ({
      devicePixelRatio: window.devicePixelRatio,
      platform: navigator.platform,
      userAgent: navigator.userAgent,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      visibility: document.visibilityState,
    }));
    attempt.rendererBefore = await timingRenderer(page, runtime);
    const loadBefore = loadavg()[0]!;
    const measured = await page.evaluate(
      (config) => window.__oracle.frameTimes(config),
      FRAME_TIMING,
    );
    attempt.hostLoad = { after: loadavg()[0]!, before: loadBefore };
    attempt.batchMeansMs = measured.batchMeansMs;
    attempt.attribution = measured.attribution;
    attempt.rendererAfter = await timingRenderer(page, runtime);
    if (fixture.errors.length) {
      attempt.error = `page error: ${fixture.errors.join(" | ")}`;
    }
    if (runtime === "maps") {
      timingBaseRenderer = attempt.rendererAfter;
    }
  } catch (error) {
    attempt.error = error instanceof Error ? error.message : String(error);
  } finally {
    await page?.close();
  }
  return attempt;
}

/**
 * Page init script for timing pages (advisory #343 attribution, see `FrameAttribution`):
 * sums main-thread time in requestAnimationFrame callbacks and, within it, time blocked in
 * WebGPU `getCurrentTexture`. Serialized by Playwright, so it must be self-contained.
 */
function installFrameAttribution() {
  const totals = { activeMs: 0, presentWaitMs: 0 };
  (window as unknown as { __frameAttribution: typeof totals }).__frameAttribution = totals;
  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    request((time) => {
      const start = performance.now();
      try {
        callback(time);
      } finally {
        totals.activeMs += performance.now() - start;
      }
    });
  const context = (globalThis as { GPUCanvasContext?: { prototype: { getCurrentTexture(): unknown } } })
    .GPUCanvasContext?.prototype;
  if (context) {
    const getCurrentTexture = context.getCurrentTexture;
    context.getCurrentTexture = function (this: unknown) {
      const start = performance.now();
      try {
        return getCurrentTexture.call(this);
      } finally {
        totals.presentWaitMs += performance.now() - start;
      }
    };
  }
}

async function timingRenderer(page: Page, runtime: Runtime): Promise<string | null> {
  return page.evaluate((target) => {
    if (target === "maps") {
      return (
        document.querySelector<HTMLCanvasElement>('canvas[data-flat-runtime="maps"]')?.dataset
          .mapBaseRenderer ?? null
      );
    }
    const canvas = document.querySelector<HTMLCanvasElement>("canvas.maplibregl-canvas");
    return canvas?.getContext("webgl2") ? "webgl2" : null;
  }, runtime);
}

async function probeAdapter(browser: Browser) {
  const page = await browser.newPage();
  try {
    // WebGPU needs a secure context; about:blank has no navigator.gpu.
    await page.goto(`${baseUrl}/oracle/index.html?scenario=zoom-crossfade&runtime=none`);
    const renderer = await page.evaluate(async () => {
      const gl = document.createElement("canvas").getContext("webgl2");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      const webgl = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "no webgl";
      const gpu = (
        navigator as Navigator & {
          gpu?: {
            requestAdapter(): Promise<{
              info?: { description?: string; vendor?: string; architecture?: string };
            } | null>;
          };
        }
      ).gpu;
      const adapter = await gpu?.requestAdapter();
      const webgpu = adapter?.info
        ? [adapter.info.vendor, adapter.info.architecture, adapter.info.description]
            .filter(Boolean)
            .join(" ")
        : "no webgpu";
      return `WebGL: ${webgl}; WebGPU: ${webgpu}`;
    });
    return {
      renderer,
      software: /swiftshader|llvmpipe|lavapipe|software|no webgl/i.test(renderer),
    };
  } finally {
    await page.close();
  }
}

type Flip = { mean: number; p99: number };

async function runFlip(
  dir: string,
  referenceFile: string,
  testFile: string,
  heatmapFile: string | null,
) {
  const { stdout } = await promisify(execFile)(python, [
    path.join(root, "oracle/flip.py"),
    path.join(dir, referenceFile),
    path.join(dir, testFile),
    ...(heatmapFile ? [path.join(dir, heatmapFile)] : []),
  ]).catch((error: Error & { stderr?: string }) => {
    throw new Error(`FLIP failed (${python} oracle/flip.py): ${error.stderr || error.message}`);
  });
  return JSON.parse(stdout) as Flip;
}

function gitCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function gitDirty() {
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().length > 0 : null;
}

function fileSha256(relativePath: string) {
  const file = path.join(root, relativePath);
  return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
}

function maplibreVersion() {
  const result = spawnSync(
    process.execPath,
    ["-p", "require('maplibre-gl/package.json').version"],
    { cwd: root, encoding: "utf8" },
  );
  return result.status === 0 ? result.stdout.trim() : null;
}
