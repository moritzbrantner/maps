# Maps engine evidence contract

Maps uses shared tooling instead of growing a private performance/evaluation platform.

## Ownership

- **Maps** owns canonical scenario identity, deterministic fixtures, map-domain observations and reference adapters.
- **coding-tooling** discovers/invokes repository-declared deterministic scenario capabilities.
- **runtime-profiler** captures, validates and summarizes immutable runtime evidence. It owns profiler-specific bundle formats and strict comparability.
- **Moonlight** owns baseline/candidate comparison policy and verdicts.
- **reusable-workflows** may transport/reuse exact build and evidence artifacts; it does not reinterpret evidence.

Maps CI and Pages consume the same source-addressed Linux runtime-profiler binary
from the upstream `Publish Score History` run using
`scripts/install-runtime-profiler-ci.sh`. The publisher has already built and
smoke-tested these bytes; the consumer downloads the public, source-pinned
release asset **without a workflow token**, installs it, and checks `--version`
and `detect`.
The Pages flow still fetches that exact upstream source commit because it uses
the profiler's score-history helper script; it no longer rebuilds the CLI.
The source/run pin is only advanced deliberately when adopting a new profiler,
not by a recurring checksum-refresh job. The producer's Actions artifact also
retains a 90-day receipt; the separately published release asset is the durable
consumer endpoint.

## Required flow

```text
immutable reference identity + immutable candidate identity
                 |
                 +--> Maps semantic scenario observations
                 |
                 +--> runtime-profiler evidence bundles
                                |
                                v
                             Moonlight
                                |
                                v
                    pass / fail / inconclusive / error
```

A Maps PR may still use focused unit/browser checks, but architectural performance claims must be backed by named canonical scenarios when the required profiler capability exists.

## Semantic observation contract

`docs/contracts/maps-engine-observation-v1.schema.json` defines the versioned Maps-owned semantic envelope. The implementation identity is evidence provenance; the remaining normalized fields are the semantic comparison surface.

The first executable path is `camera-world-pan-v1`:

```text
engine-scenarios/camera-world-pan-v1.json
              |
              +--> maps-core executor --> native CLI
              |                     |
              |                     +--> maps-wasm --> browser candidate
              |
              +--> MapLibre public-API reference adapter
                                     |
                                     v
                     maps.engine-observation/v1 parity
```

`maps-core` is the only candidate semantic implementation. The CLI and WASM functions are transports over the same executor. The MapLibre adapter stays under `scripts/engine-reference/` so reference-specific normalization cannot become Maps engine truth.

The repository capability `test:integration` builds the Maps WASM transport, executes the canonical browser scenario against the MapLibre reference, and fails on a normalized semantic mismatch. It is deterministic semantic evidence, not a replacement for runtime-profiler performance capture or Moonlight policy.

## Milestone B runtime evidence

`runtime-profiler-scenarios/camera-world-pan-v1.yaml` is the representative Milestone B runtime scenario. It wraps a real Chromium journey implemented by `scripts/profile-engine-camera-runtime.mjs` while retaining the same Maps canonical camera workload.

Reference and candidate captures use one identical runtime-profiler scenario digest and one execution environment. The only selected implementation value is `MAPS_RUNTIME_PROFILE_IMPLEMENTATION`:

- `reference` executes the pinned MapLibre public-API reference adapter;
- `candidate` executes the generated first-party Rust/WASM scenario transport.

The selector name is declared as inherited environment in the profiler scenario so target construction is explicit. Its value is not used as a Maps-side comparability override. Runtime-profiler remains responsible for deciding whether the resulting immutable bundles have compatible scenario and environment identities.

`profile:runtime` performs the complete acceptance flow:

1. re-run canonical browser semantic parity first;
2. capture and validate an immutable reference runtime-profiler bundle;
3. capture and validate an immutable candidate bundle using the same scenario;
4. ask runtime-profiler for its descriptive reference-relative score;
5. pass the validated bundles and neutral `agent.evidence/v1` references to Moonlight;
6. require Moonlight's `agent.evaluation-result/v1` outcome to be `passed`;
7. preserve the reference bundle, candidate bundle, descriptive score and Moonlight result as the hosted evidence artifact.

For this foundation milestone, Moonlight requires at least five measured samples, complete candidate execution, and a runtime score of at least 75. That threshold is a broad viability guard, not a package-size or microbenchmark optimization target. A lower score fails acceptance; valid but non-comparable evidence is inconclusive and therefore does not pass.

The process collector continues to record process wall time, success/timeout state and supported process memory around the real browser journey. Its five-sample Moonlight policy remains separate from browser trace evidence.

`runtime-profiler-scenarios/camera-world-pan-browser-v1.yaml` uses the same canonical camera identity with the shared `browser-chromium` collector. Both collectors execute `scripts/profile-engine-camera-journey.ts`; Maps arranges the built, local fixture and owns the camera operations, while runtime-profiler owns Chromium launch, CDP tracing, normalization, immutable bundle validation and browser comparability. The browser collector captures exactly one journey containing 12 scenario executions. It does not supply process samples or satisfy the five-sample Moonlight process policy.

`verify:engine-runtime-evidence` also runs `verify:engine-browser-evidence` and preserves its `browser/` reference/candidate bundles plus the upstream `comparability.json` report in the existing artifact. The browser verifier requires real renderer-main tasks and normalized hot paths, all 12 explicit candidate boundary measures, and the upstream `comparable` result. Missing, incomplete or incompatible browser evidence fails this evidence command; comparable is an identity assessment, not a performance verdict. Run only browser evidence with:

```sh
bun run verify:engine-browser-evidence
```

This command expects an already built WASM package, the pinned runtime-profiler CLI, Node 24 or newer (for the TypeScript journey module), and installed Playwright Chromium. Output is immutable; choose a fresh `MAPS_BROWSER_EVIDENCE_DIR` for another run. The full command uses its existing `MAPS_RUNTIME_EVIDENCE_DIR` and nests browser bundles beneath it.

The candidate emits ordinary User Timing measures named `runtime-profiler:js-to-wasm:camera-world-pan` around scenario serialization, the WASM call and returned observation. These describe the inclusive instrumented section, not isolated marshaling/copying overhead. Do not infer a separate WASM-to-JavaScript cost from it. Raw trace events remain artifacts; bounded long-task/hot-path/boundary summaries come from runtime-profiler. Trace durations include loading and fixture execution, while the explicit measure identifies only the scenario boundary section. React render summaries, source-file/line attribution, worker/GPU work and browser memory remain outside this shipped collector's scope and unavailable here. #76 therefore remains open for its richer attribution requirements.

## Mixed-layer journey evidence (#170)

`runtime-profiler-scenarios/mixed-layer-journey-browser-v1.yaml` captures the canonical
`mixed-layer-journey-v1` through the same `browser-chromium` collector. Its Maps-owned journey,
`scripts/profile-mixed-layer-journey.ts`, serves a production build of the existing
acceptance page with its built `dist/wasm` package and drives the public Map View. It
appends a Maps observation (`maps.mixed-layer-journey-observation/v1`) next to the
immutable bundle. `verify:engine-runtime-evidence` runs it as
`verify:engine-mixed-layer-evidence`, under `mixed-layer/` in the existing artifact:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler bun run verify:engine-mixed-layer-evidence
```

The counters in `e2e/helpers/mixed-layer-work.ts` wrap the prototypes of the WASM classes
the Map View already loaded. They count actual crossings, not React renders or mocks:

- frame plans, projection batches and coordinates, and aggregation queries;
- WebGPU frame submissions and their packed bytes;
- retained point and shape writes, updates, evictions and their bytes;
- tile uploads;
- released runtimes, renderers and aggregation indexes;
- Canvas base and overlay redraws.

The profiler journey also emits each crossing as a `runtime-profiler:js-to-wasm:<label>`
measure. Chromium coarsens `performance.now()` to 100 µs on this page and records
zero-length measures as instant events, which the pinned collector does not aggregate.
The profiler's marker occurrences therefore count only crossings of at least one timer
tick. The Maps observation counts every crossing.

The same counters back `e2e/maps-runtime.spec.ts` on WebGPU and Canvas. That test asserts
four invariants:

- an idle page does no work;
- a camera-only change keeps every prepared source, retained group and runtime resource;
- each hover change repaints only the application overlay (no frame plan, projection,
  aggregation, base redraw or upload);
- unrelated React commits reach no runtime, renderer or draw at all.

Each repaint is one WebGPU frame or one Canvas clear.

Limits:

- The pinned collector launches Chromium without WebGPU flags, so this capture measures
  the Canvas fallback. WebGPU work counts come from the Chromium test, not from a
  profiled trace.
- Trace long tasks include page load and the journey's forced GCs for heap sampling.
  The in-page phase observer reports long tasks per phase separately.
- GPU memory, WASM linear memory and total browser memory are unavailable.
- Without `--reference`, `evaluation.json` records the outcome as `unavailable`: that
  capture is descriptive, not a Fast verdict. The parent comparison below renders one.

### Parent comparison: the #170 and #172 Fast verdicts

The owner chose a parent-versus-candidate Moonlight comparison as the Fast gate of #170 (Q1a)
and #172 (Q2): it passes on the first comparable, non-regressing run. Both journeys run it
through `scripts/journey-comparison.ts`. Give the journey's verifier a clean checkout of the
candidate's first parent:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler \
  MOONLIGHT_RUNTIME_PROFILE_BIN=/path/to/moonlight-runtime-profile \
  bun run verify:engine-mixed-layer-evidence -- --reference /path/to/parent-checkout
# or verify:engine-temporal-evidence
```

The verifier builds each revision's page once, with that revision's own dependencies and WASM
package. It installs and builds the parent's when they are missing.
This revision's journey drives both builds, so both run one workload. It captures:

- one browser trace per revision, strictly compared by `runtime-profiler compare-browser`;
- two interleaved rounds (parent first, then candidate first) of the journey's process
  scenario (`runtime-profiler-scenarios/<journey>-v1.yaml`): one warmup and five measured
  journeys per revision, each its own Chromium launch.

Moonlight evaluates each round with the Maps foundation policy: at least 5 samples, complete
candidate execution and a runtime score of at least 75. `scripts/journey-evaluation.ts`
combines the evidence:

- **Passed** needs every round passed, comparable browser evidence and the same workload
  (scenario, phases, viewport, backend and the journey's inputs: observed picks, labelled
  seeks and source replacements, or labelled flights and how each ended).
- **Failed** means any round failed.
- **Inconclusive** covers everything else.

The command exits 0 only for a pass. It writes `evaluation.json`, and with `--report` a
Moonlight-style report.

To compare another journey, wrap its `run` in `runSiteJourney`
(`scripts/browser-journey-support.ts`), add its process scenario over
`scripts/run-browser-journey.mjs`, and describe it as a `JourneySpec`. A spec's `reference` is
the `parent` revision or `maplibre`: another implementation, mounted by the journey's own page
at the candidate's revision. Then both sides use one build, each stays on its own backend, and
the result is a viability guard rather than a regression guard
([#433](#maplibre-comparison-the-433-fast-verdict)).

## Heat/scalar journey evidence (#171)

`runtime-profiler-scenarios/heat-scalar-journey-browser-v1.yaml` captures the canonical
`heat-scalar-journey-v1` through the same `browser-chromium` collector. Its Maps-owned
journey, `scripts/profile-heat-scalar-journey.ts`, builds `e2e/fixtures/heat-scalar-journey.html`
for production, serves it with the built `dist/wasm` package and drives the public Map View
in two lanes: the heat lane, and a control lane (`?heat=0`) with the same Map View without its
Heat Layers. It writes a Maps observation (`maps.heat-scalar-journey-observation/v1`) next
to the immutable bundle. `verify:engine-runtime-evidence` runs it as
`verify:engine-heat-scalar-evidence`, under `heat-scalar/` in the existing artifact:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler bun run verify:engine-heat-scalar-evidence
```

Per phase and lane the observation records `requestAnimationFrame` intervals, long tasks and
the heat/scalar work counters (`src/heat-layer-work.ts`, read through the evidence-only
`observeHeatLayerWork()` registry): index, grid, image, contour and raster builds, reuses,
discarded async results, uploads, decoded images, raster draws and their Canvas triangles,
plus GPU draws, texture uploads, RGBA upload bytes and texture releases. RGBA upload bytes
also count the pixel payload crossing into WASM; serialized mesh/object overhead is not counted.
Data and style phases also record input → presented-surface latency: from the input until
the new raster is decoded, plus one animation frame. JS heap is sampled after forced GC.

The verifier fails when evidence is missing or the invalidation contract is broken: the
control lane must do no heat work, camera and resize phases must rebuild no index, grid,
image or contours, density seeks must not touch the field, field refreshes must not
re-index density points, and ramp changes must reuse the retained grid. It writes
`evaluation.json` with the heat lane against the control lane per camera phase.

Limits:

- The heat/scalar scenario declares the same SwiftShader WebGPU flags as the browser tests.
  Its `wgpu` observation now includes heat/scalar presentation in the GPU application pass;
  SwiftShader is software rendering and does not prove hardware GPU performance.
  The earlier Canvas capture used a different collector/browser and is not a matched baseline.
- The control lane isolates the cost of the heat surfaces; it is not a reference
  implementation. Without `--reference`, `evaluation.json` records comparison as
  `unavailable`. Moonlight browser performance policy remains unavailable. These captures
  are descriptive, not an automatic Fast verdict.
- GPU memory, WASM linear memory, total browser memory and GPU completion time are unavailable.
  Heat/scalar computation remains in TypeScript; prepared RGBA pixels and projected meshes
  cross into WASM for GPU presentation.

### Hardware heat/scalar captures

`verify:engine-heat-scalar-evidence --gpu` selects
`heat-scalar-journey-hardware-browser-v1.yaml`: the same journey with Linux ANGLE/Vulkan
flags instead of SwiftShader. Confirm the physical adapter on the capture host; selecting
`wgpu` alone does not prove hardware acceleration. Keep software-rendered browser checks
as the portable correctness lane.

Supply a previous immutable bundle with `--reference /path/to/bundle` to require
runtime-profiler's strict browser comparability check. Both captures must use the same
scenario, journey, browser, profiler and execution environment. The command preserves
`comparability.json`; an incompatible reference fails rather than being silently ignored.
The no-heat control lane is still diagnostic, not a reference implementation. A comparable
bundle is not a Moonlight performance verdict; that policy remains unavailable here.

```sh
MAPS_HEAT_SCALAR_EVIDENCE_DIR=.runtime-profiler/heat-hardware-candidate \
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler \
bun run verify:engine-heat-scalar-evidence --gpu --reference /path/to/reference-bundle
```


## Temporal playback journey evidence (#172)

`runtime-profiler-scenarios/temporal-playback-journey-browser-v1.yaml` captures the canonical
`temporal-playback-journey-v1` through the same `browser-chromium` collector. Its Maps-owned
journey, `scripts/profile-temporal-playback-journey.ts`, builds
`e2e/fixtures/temporal-playback-journey.html` for production, serves it with the built
`dist/wasm` package and drives the public temporal Convenience Map. It writes a Maps observation
(`maps.temporal-playback-journey-observation/v1`) next to the immutable bundle.
`verify:engine-runtime-evidence` runs it as `verify:engine-temporal-evidence`, under
`temporal/` in the existing artifact:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler bun run verify:engine-temporal-evidence
```

The heat/scalar and temporal journeys share their fixture build, static server, in-page timing
and heap sampling (`scripts/browser-journey-support.ts`).

Per phase the observation records `requestAnimationFrame` intervals, long tasks, slow input
events (Event Timing entries of at least 16 ms: input → next paint), and two work sets:

- the temporal work counters (`src/temporal-work.ts`, read through the evidence-only
  `observeTemporalWork()` registry): track preparations (and those by Rust), prepared tracks and
  keyframes, samples, sampled tracks, emitted and changed features, and bridge bytes into and out
  of the Rust/WASM sampler;
- the Map View runtime counters (`e2e/helpers/mixed-layer-work.ts`): aggregation queries and
  released aggregation indexes (one per rebuild), frame plans, projected coordinates, repaints,
  retained point/polygon writes, tile uploads, released runtimes and renderers, and Rust
  temporal samples, each also a measured `runtime-profiler:js-to-wasm:<label>` crossing.

Seeks and source replacements also record input → presented latency: from the input until the
new positions were sampled and repainted, plus one animation frame. JS heap is sampled after
forced GC.

The verifier fails when evidence is missing or the work contract is broken: no phase may
rewrite the static regions, re-upload tiles or (outside teardown) rebuild the runtime; every
sample is one measured Rust crossing over every track with the exact packed bridge bytes;
idle, paused camera and unrelated commits must neither prepare nor sample; playback, seeks,
scrubbing and camera-while-playing must sample without re-preparing; each seek samples once;
each source replacement and remount prepares once, with Rust; the scrub samples at most once
per input; the map-scoped time survives teardown. Load may prepare twice at most: the
TypeScript reference before the Rust runtime is ready, then Rust. It writes `evaluation.json`
with a per-phase summary.

Limits:

- The pinned collector launches Chromium without WebGPU flags, so the capture measures the
  Canvas fallback. WebGPU frame timing is not measured; on WebGPU the static regions are
  GPU-retained, and `e2e/maps-temporal-playback-journey.spec.ts` checks that time changes
  write no retained polygons there, without timing.
- The idle phase is the same Map View paused, not a reference implementation. Without
  `--reference`, `evaluation.json` records the outcome as `unavailable`: that capture is
  descriptive, not a Fast verdict. The
  [parent comparison](#parent-comparison-the-170-and-172-fast-verdicts) renders one. It holds
  only the candidate to the work contract above; the parent must be complete and comparable.
- GPU memory, WASM linear memory, total browser memory and GPU completion time are unavailable.

## Camera transition journey evidence (#433)

`runtime-profiler-scenarios/camera-transition-journey-browser-v1.yaml` captures the canonical
`camera-transition-journey-v1` through the same `browser-chromium` collector. Its Maps-owned
journey, `scripts/profile-camera-transition-journey.ts`, builds
`e2e/fixtures/camera-transition-journey.html` for production, serves it with the built
`dist/wasm` package and flies the public controlled Map View with `flyTo`. It writes a Maps
observation (`maps.camera-transition-journey-observation/v1`) next to the immutable bundle.
`verify:engine-runtime-evidence` runs it as `verify:engine-camera-transition-evidence`, under
`camera-transition/` in the existing artifact:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler bun run verify:engine-camera-transition-evidence
```

Per flight the observation records the presented `fly-to` frames (from the fixture's
`onViewStateChange` trace, on each frame's animation-frame time), the longest gap between
them counted from the command, `fly-to` frames after an interruption, and whether a completed
flight's last frame is its target. Per phase it records `requestAnimationFrame` intervals,
long tasks, slow input events, the Map View's base renders (renderer stats) and the runtime
counters (`e2e/helpers/mixed-layer-work.ts`): frame plans, each also a measured
`runtime-profiler:js-to-wasm:frame-plan` crossing, projected coordinates, GPU frames, Canvas
base and overlay redraws, retained point/polygon writes, tile uploads and released runtimes
and renderers. JS heap is sampled after forced GC, including after each mid-flight unmount.

The verifier fails when evidence is missing or the contract is broken:

- every completed flight plans and renders the base at most once per animation frame it spans,
  counted in the page from the command to the flight's last frame (a resize may re-plan once
  outside one);
- no phase outside teardown rebuilds the runtime or re-lowers a retained Map Layer group;
- every completed flight ends on its target and every interrupted one presents no later frame;
- successive commands supersede the flights in progress, a pointer press and each unmount end
  a running flight, and each `animate: false` jump presents exactly one frame;
- teardown releases one runtime per unmount, and the JS heap after GC grows by less than 1 MB
  across the three mid-flight unmounts.

It writes `evaluation.json` with a per-phase summary.

Limits:

- The pinned collector launches Chromium without WebGPU flags, so the capture measures the
  Canvas fallback. `e2e/maps-camera-transition-journey.spec.ts` checks the per-frame plan and
  render contract on SwiftShader WebGPU as well, without timing. Hardware GPU timing is not
  measured.
- Without `--reference`, `evaluation.json` records the outcome as `unavailable`: that capture
  is descriptive, not a Fast verdict.
- GPU memory, WASM linear memory, total browser memory and GPU completion time are unavailable.

### MapLibre comparison: the #433 Fast verdict

The owner chose MapLibre's `flyTo` over the same fixture, evaluated by Moonlight with the
camera viability policy, as #433's Fast gate:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler \
  MOONLIGHT_RUNTIME_PROFILE_BIN=/path/to/moonlight-runtime-profile \
  bun run verify:engine-camera-transition-evidence -- --reference maplibre
```

It runs like the [parent comparison](#parent-comparison-the-170-and-172-fast-verdicts), from
one build of this revision. `verify:engine-runtime-evidence` runs it last, so the manual CI
job renders the same verdict.

- **The reference is MapLibre GL itself**, not `flatRuntime="maplibre"`. That adapter gives
  each of the 2,000 points its own source and layer; with it, MapLibre spent its time diffing
  layers and presented about one frame per second. The reference draws one source each for
  the base, regions and points, with the same paint, and echoes its camera into React state.
- **Both sides receive the same commands.** An interruption comes after 8 presented flight
  frames or 400 ms, so a slower renderer is interrupted mid-flight too. A flight that ended
  differently is a different workload, and the outcome is then inconclusive.
- **Only the candidate is held to the work contract.** The reference must be complete, stay on
  WebGL2 and never cross into the Maps engine.
- **It is a viability guard.** Moonlight scores the journey's process wall time. MapLibre
  renders with software WebGL in the pinned collector and Maps with Canvas 2D, so neither the
  score nor the frame rates claim that Maps is faster on a GPU.

## Comparability

Runtime evidence may only be compared when runtime-profiler considers it strictly comparable. Missing or incomparable evidence is not reinterpreted as success by Maps or Moonlight.

Reference semantic evidence must identify the reference implementation/version and normalized observation contract. Incidental implementation details (for example MapLibre-internal cluster ids) are excluded unless Maps intentionally adopts them as public semantics.

For numeric camera observations, the browser parity adapter uses a bounded floating-point tolerance while structure, operation order, boolean world-wrap state, scenario identity and declared observation/runtime-phase identity remain exact. A tolerance is not widened to hide a discovered semantic difference; the implementation or normalization contract is corrected instead.

## Promotion/removal rule

A subsystem responsibility can move from MapLibre/TypeScript/reference code into the first-party Rust engine when:

1. the replacement has one explicit semantic owner;
2. representative canonical semantic observations match the adopted contract;
3. runtime evidence shows the replacement is viable for the representative workload rather than merely micro-benchmark-fast;
4. exact-head correctness/browser checks are green;
5. fallback behavior is explicit and fail-closed;
6. the superseded path is removed or reduced to an intentional reference/fallback boundary in the same milestone.

## Performance dimensions

Do not optimize one number in isolation. Depending on scenario capability, evidence should distinguish:

- initialization/index/decode cost;
- repeated camera/query/render-frame cost;
- frame-time distribution;
- long tasks/main-thread occupancy;
- memory/retained-resource behavior;
- JS/WASM bridge cost;
- GPU upload/rebuild cost;
- paint/draw cost;
- picking latency;
- source-level hotspots where supported.

Thresholds and release verdict policy remain outside runtime-profiler and belong in Moonlight/repository evaluation configuration.

## Canonical kernel evidence and retained diagnostics

The temporal/topology/scalar/heat workloads previously embedded in
`verify-benchmark-budgets.mjs` now have canonical `engine-scenarios/*-v1.json`
fixtures and matching `runtime-profiler-scenarios/` command scenarios.
`scripts/engine-kernel-scenarios.mjs` is their single execution body. The ordinary
`verify:benchmarks` gate and profiler target execute that same body through the
existing public processing APIs. Pre-refactor Bun observations at `748166c` protect
fixture, option and output equivalence; the gate retains its two warmups, eight
measured runs, five p95 budgets, warnings and historical baseline unchanged.

Kernel observation hashes cover a canonical numeric form, not raw IEEE-754 bit
patterns: every number is rounded to nine decimal places and twelve significant
digits before hashing, while structure, keys, strings and ordering stay exact.
`Math.hypot` and the other libm-backed `Math` functions are not correctly rounded
and their last bit varies with the engine, C library version and CPU, so a
bit-exact hash is a property of one machine rather than of the kernel. The
canonical form keeps observations comparable across runner images and local
machines without hiding any difference of map-domain size.

These are **kernel harness processes**, not browser Map Views. Profiler wall time
includes Bun startup, imports, fixture/index setup and all repeated kernel calls;
it cannot replace the gate's per-operation p95 or establish frame-rate/Fast
acceptance. The old baseline is historical kernel evidence, not an architectural
performance authority. Existing deterministic retained-work contracts and the
canonical camera runtime/Moonlight path remain separate.

Capture and publish the kernel evidence with the same pinned profiler checkout
and CLI used by CI:

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler \
RUNTIME_PROFILER_SOURCE=/path/to/pinned/runtime-profiler-checkout \
  bun run profile:engine-kernels -- --output=.runtime-profiler/kernels-run-1
```

The command requires a fresh output directory and preserves all five validated
immutable bundles. `--reference=/path/to/clean-parent-checkout` optionally captures
the actual first-parent source with its own committed entrypoints and frozen
dependencies. It requires equal kernel observations before asking the profiler
to score strictly comparable bundles. No Maps environment/digest override exists.
Missing parent entrypoints, changed observations or incomparable captures produce
an unavailable comparison, never a passing score. Candidate capture failure fails
the command. No new Moonlight thresholds are declared for these processes; their
Moonlight evaluations are explicitly unavailable.

`--previous-history=<directory-or-HTTPS-base>` extends existing per-scenario
`runtime-profiler/score-history/v1` files through the **upstream**
`scripts/append-score-history.mjs`. A missing remote history (404) starts a cohort;
unreadable or malformed history fails rather than resetting it. Scores retain
their upstream descriptive meaning and source/workload/environment identities;
they are not release verdicts or controlled long-term trends. The first main
revision adopting these entrypoints has no parent capture and records that gap.
Development comparisons between the committed adapter and its own same-PR parent
validate transport only, not performance against a previously accepted main.

The remaining standalone commands are intentionally non-authoritative kernel
diagnostics with distinct coverage, not competing runtime acceptance:

| Command | Kernel property retained beyond the representative gate |
| --- | --- |
| `bench:temporal-geojson` | Raw/indexed playback across geometry sizes and three interpolation strategies. |
| `bench:geojson-transition` | Plan versus interpolation cost across algorithms, multipart matching and geometry collections. |
| `bench:scalar-field` | Grid, contour and image kernels at multiple sizes, with the explicit Canvas shim and optional WASM kernel. |
| `bench:heat-layer` | SVG rasterization kernel across source counts, radii and brute-force/indexed density evaluation. |
| `bench:heat-map` | Headless density/query/projection/SVG stages and cache-coverage diagnostics; its emulated viewport is not a first-party renderer. |
| `bench:performance` | Low-level flat resampling, temporal points, density-index build and Voronoi kernels. |

Their canonical family links are declared in each representative fixture's
`relatedKernelDiagnostics`. None replaces canonical browser journeys, publishes
a Moonlight verdict, or establishes first-party runtime authority.

## Versioned tileset observations

`bench:engine:interaction` includes `sourceLifecycle` observations from the public
Map View in the existing Engine Inspector, using the canonical dense
`vector-city-style-v1` fixture. Actual network requests, Rust decode calls,
bucket builds, bounded resource reuse, switch-to-ready latency and descriptive
Chromium JS heap are recorded for cold A, B/A revisits, resolved-paint changes and
an immutable revision change. Two decoder calls per cold WebGPU tile are reported:
the retained GPU bucket decode and the existing Canvas fallback representation.
Warm source/style changes must not repeat either decode or GPU bucket creation.

These observations do not provide total browser/GPU memory or controlled timing
comparisons. The parent lacks the public source-switch capability; that historical
comparison is explicitly unavailable. No Maps-generated success substitutes for
runtime-profiler comparability or a Moonlight evaluation. Rust and Chromium tile
churn checks remain correctness evidence, not camera-churn performance scores.

## Atlas tileset journey evidence (#270)

`maps-atlas-tileset-v1` is the matched reference/candidate comparison for the
content-pinned Atlas tileset. Both sides read the **same** Liechtenstein PMTiles
archives (full and northern, digest-verified by `scripts/fetch-atlas-tiles.ts`) from
one range-serving origin, at a 1280×720 viewport, through one journey:

`cold` → `pan-north` → `zoom-13` → `zoom-14` → `zoom-11` → `warm-revisit` →
`pan-shared` → `source-b` → `source-a`.

- **reference:** MapLibre GL + `pmtiles` (`scripts/engine-reference/maplibre-atlas.ts`)
  with the Maps Shortbread class palette as a MapLibre style. Both regions stay
  loaded once visited, like the candidate's inactive sources.
- **candidate:** the public `MapView flatRuntime="maps"` with the Atlas `tileset`
  (`e2e/fixtures/atlas-tileset-journey-candidate.tsx`) and nothing else on the page.

`e2e/fixtures/atlas-tileset-journey.ts` puts both behind one handle and one settle
rule: a step is done at the first animation frame, at least two frames after it was
applied, in which the runtime reports every visible tile loaded and presented (`idle`
for MapLibre; ready source, no pending tiles and the requested camera for Maps). The Node journey
`scripts/profile-atlas-tileset-journey.ts` cannot tell the two apart. It fails when
an archive response is not an HTTP 206 range read.

```sh
RUNTIME_PROFILER_BIN=/path/to/runtime-profiler \
MOONLIGHT_RUNTIME_PROFILE_BIN=/path/to/moonlight-runtime-profile \
  bun run verify:engine-atlas-tileset-evidence -- --report atlas-tileset-runtime.json
```

The command needs the built `dist/wasm` package and Playwright Chromium. It:

1. builds the fixture once and re-checks each archive against its digest-named file;
2. captures one browser trace per side (`atlas-tileset-browser-v1.yaml`) and asks
   runtime-profiler's `compare-browser` for strict comparability;
3. captures interleaved process rounds (`atlas-tileset-v1.yaml`, one warmup and five
   measured journeys per side), alternating which side runs first (two rounds by
   default; `--rounds`);
4. has Moonlight evaluate every round with the camera foundation policy: at least five
   samples, complete candidate execution, runtime score ≥ 75;
5. writes `evaluation.json` with source revision, archive and WASM digests, the
   environment fingerprint, browser/runtime identity, every raw sample and the outcome.

The outcome is `passed` only when every round passed, both capture orders ran, the
browser bundles are `comparable` and both sides ran the same steps over the same
archive revisions. One failed round is `failed`. Everything else is `inconclusive`. The
command exits 0 only for `passed`; it writes the evidence first in every case.

Read the result with these limits:

- The Moonlight score rates **process wall time and RSS of the journey driver**, which
  includes Chromium launch and teardown. It is a viability guard, not a claim that Maps
  is faster than MapLibre. Absolute timings on a shared runner are advisory.
- The sampled RSS is the driver process, not Chromium. Browser heap and GPU memory are
  unavailable (#76). The candidate's retained tile count and RGBA + MVT lower-bound
  bytes are recorded; GPU-buffer bytes only exist on the WebGPU backend.
- The pinned collector launches Chromium without WebGPU, so the candidate runs its
  Canvas2D backend against MapLibre's WebGL.
- Per-step first-useful-map, warm-revisit and switch-to-ready times, range requests and
  transferred bytes are Maps observations for both sides. Rust decodes, bucket builds
  and cache reuses are counted for the candidate; they are not timed.
- The journey jumps between settled cameras. It measures no frame time during motion.
- The archives are sparse inside their declared bounds and the first-party transport
  fails closed on a missing tile, so the cameras were chosen with every visible and
  neighbouring tile present. The journey does not cover a view over such a gap.

Every Pages deploy build runs the command and publishes the bundles under
`/maps/evidence/atlas-tileset/` and the report at
`/maps/evidence/atlas-tileset-runtime.json`. PR previews skip it.

## Canvas fallback zoom memory (#447)

Sustained wheel zoom on the Canvas2D fallback makes browser memory grow. Maps does not
hold that memory. The memory Maps owns there is bounded as follows:

- **Decoded tile images.** These are the only tile memory the Canvas fallback keeps. Rust's
  tile cache bounds them for the active and inactive sources together. Its capacity is
  `DEFAULT_CACHE_CAPACITY` (512 tiles) in `crates/maps-core/src/flat_runtime.rs`; a Map View
  sets another with `tileLimits.cacheCapacity`. The base canvas publishes the count as
  `data-map-base-retained-tiles`. The browser runtime closes every image Rust evicts and
  every image whose load was superseded.
- **JS heap.** After a forced GC it returns to within a few MB of its starting size.

`src/maps-canvas-tile-retention.test.ts` checks the eviction contract. The browser check
`e2e/maps-canvas-zoom-memory.spec.ts` checks the live counts during a real zoom journey.

The growth is in Chromium's GPU process. The page draws its 2D canvases on the CPU. Each
presented frame of the base surface and the overlay is uploaded to a texture, and the
compositor's GPU resource cache keeps those uploads. A Chromium memory-infra dump after 60
zoom steps under the CI flags (`e2e/helpers/webgpu-args.ts`: Graphite on Dawn/SwiftShader,
`--disable-accelerated-2d-canvas`) showed 1.05 GB of Skia GPU resources. They were mostly
`TextureUploadBuffer`s: 175 of 3.96 MB, the 1328×736 base surface, and 174 of 2.09 MB,
the 1072×480 overlay. In the renderer process, the largest allocator was V8 at 76 MB.

Advisory measurements on a loaded workstation, from the `maps-runtime` acceptance page
with 400 alternating wheel steps (zoom 6 to 15 and back):

| Backend | Chromium configuration | JS heap after GC | Renderer private | GPU process |
| --- | --- | --- | --- | --- |
| Canvas2D | CI flags (Graphite, software 2D canvas) | 34.5 → 36.5 MB | ~165 → ~185 MB | 0.25 → 9.7 GB RSS, still growing |
| WebGPU | CI flags | 34.8 → 37.0 MB | ~160 → ~185 MB | 0.31 → 3.4 GB RSS, still growing |
| Canvas2D | Ganesh (`--disable-skia-graphite`), software 2D canvas | 34.5 → 36.5 MB | ~165 → ~190 MB | 145 → ~350 MB RSS, levels off from step 50 |
| WebGPU | Ganesh, software 2D canvas | 34.8 → 36.9 MB | ~160 → ~190 MB | 195 → ~305 MB RSS |
| Canvas2D | Graphite, accelerated 2D canvas | 34.5 → 36.5 MB | ~140 → ~165 MB | 260 → 150–335 MB RSS, no trend |
| Canvas2D | Default headless Chromium | 34.5 → 35.9 MB | ~175 → ~200 MB | 92 MB RSS throughout |

The ~350 MB level in #447 is the Ganesh row: the GPU process fills its resource cache
and stops growing. That cache belongs to the browser; Maps sets no budget for it. Under
Graphite on SwiftShader the uploads are not reclaimed, even after 20 s idle. A plain page
that redraws one 2D canvas for 600 frames under the same flags stays at about 66 MB, so
how much is kept depends on page state that this investigation did not isolate. Specs
that zoom on the Canvas fallback therefore run in their own browser, so the next spec does
not inherit the grown GPU process. The Moonlight evidence path still has no browser or
GPU memory (#76); these figures are advisory and not a gate.

## MapLibre oracle gate

`bun run oracle` ([oracle/](../oracle/run.ts), [#306](https://github.com/moritzbrantner/maps/issues/306)) renders each named scenario in `oracle/scenarios.ts` through `MapView flatRuntime="maplibre"` and `flatRuntime="maps"` with the same style, tiles, camera and data. It checks each scenario three ways. Image and interaction block; the frame-time target is reported:

- **image:** NVIDIA FLIP of the map pixels (controls hidden) on SwiftShader, mean ≤ 0.005 and p99 ≤ 0.05, or MapLibre's own run-to-run floor rounded up when that is higher;
- **interaction:** scripted hovers and clicks pick the same feature ids, and drag/wheel steps end in the same bounds (≤ 1 px per edge);
- **time:** the median rAF interval of a scripted camera loop (vsync and frame-rate cap off) should be ≤ 1.10× MapLibre's. This is a measured target, not a blocking gate, until the owner restores it ([#343](https://github.com/moritzbrantner/maps/issues/343), 2026-11-17). On a hardware GPU the report shows every real ratio: over the target, a scenario carries its `FRAME_TIME_GAP` or reads `OVER TARGET`, and neither counts as parity. Invalid or incomparable hardware timing still fails the run. CI's software adapter is advisory.

Each timed round also records an advisory frame attribution (#343): per batch, the main-thread time per frame spent in page `requestAnimationFrame` callbacks plus the harness camera update, and the part of it blocked in WebGPU `getCurrentTexture`. The rest of the frame is browser work outside page script. The report shows the breakdown of each runtime's reported round. It never changes timing validity or a verdict.

Rotated and pitched cameras (`bearing`, `pitch`) click at the pixel MapLibre projects for each step. After a move they compare the camera (center, zoom, bearing, pitch, converted to corner displacement in pixels) instead of north-up bounds.

All data is free and served locally through request interception ([#320](https://github.com/moritzbrantner/maps/issues/320)):

- raster tiles are generated in Node (`oracle/tiles.ts`);
- vector tiles are Shortbread-shaped MVT cut on demand with `geojson-vt` and `vt-pbf` from `oracle/data/alpine-foreland.json`, a public-domain Natural Earth 1:10m extract (`oracle/clip-natural-earth.mjs`). Maps reads them through `tileset`; MapLibre reads them through the same Shortbread class palette, written as a data-driven style;
- SDF glyphs are Noto Sans (OFL-1.1, `oracle/glyphs/OFL.txt`), Latin-1 range only, built with `build_pbf_glyphs`. The sprite and the Terrarium DEM tiles are generated.

Every scenario is gated. Earlier ones covered capabilities Maps did not implement at all and were marked `unsupported` until their issue landed: `symbols`, SDF glyph symbol layers (#321); `line-dash-caps-joins` and `tileset-lines`, line dashes, caps and joins (#322); `fill-pattern`, sprite patterns on tileset and GeoJSON fills (#323); `hillshade` and `hillshade-terrain`, raster-dem hillshade and 3D terrain (#324). `symbol-icons` (#346) was gated from the start: plain and SDF sprite icons with joint text/icon collision; so were `symbol-zoom` (camera and composite symbol sizes and paint), `symbol-lines` (line and line-center labels under a bearing) and `symbol-lines-pitch` (line labels on the pitched map plane), #346,, `line-pattern` (sprite patterns on tileset and GeoJSON lines), #349, and `fill-pattern-pitch` and `line-pattern-pitch` (patterned GeoJSON shapes on the projected pitched path), #350. An `unsupported` scenario renders only the MapLibre reference, so the report shows the target; it claims no gate and does not fail the run. New capabilities Maps lacks enter the same way.

A failing gate listed in the scenario's `knownGaps` points to its follow-up issue. A known gap that starts passing fails the run until its entry is removed, so the list only shrinks. CI runs the gate in the two shards of the `oracle` job (`--with-canvas --shard K/2`: the wgpu and the Canvas2D lane over one MapLibre reference per scenario) and uploads `oracle-report-1` and `oracle-report-2`. Pages publishes the wgpu report of that run at `/maps/oracle/`, without frame times ([ci-execution.md](ci-execution.md)). MapLibre stays the default until a consumer's scenarios pass and the owner approves a switch (ADR 0003).
