# Canonical Maps Engine Scenarios

These scenarios are stable workload identities for implementation tests, reference comparisons, runtime-profiler capture, Moonlight evaluation and CI. They are not benchmark names tied to a particular implementation.

## Contract

Every scenario must define:

- a stable id;
- deterministic fixture/input generation;
- declared viewport and device assumptions;
- observable semantic outputs that can be normalized for comparison;
- runtime phases worth measuring separately;
- explicit capability requirements;
- bounded execution and artifact sizes.

A scenario must not claim success when a required capability is unavailable. Capability absence is `unavailable`; incomparable baseline/candidate evidence is `inconclusive`.

## Initial scenario corpus

### `camera-world-pan-v1`

Purpose: exercise canonical camera/projection behavior independent of renderer.

Fixture:

- viewport 1280x720;
- start at `[0, 0]`, zoom 2;
- pan east across the antimeridian and back;
- zoom through integer and fractional levels;
- resize to 800x600;
- project/unproject a deterministic set of coordinates.

Semantic evidence:

- canonical camera state after every operation;
- projected screen coordinates;
- unprojected geographic coordinates;
- world-wrap identity;
- visible geographic bounds.

Runtime phases:

- camera update;
- projection batch;
- visible-world calculation.

### `raster-tile-churn-v1`

Purpose: exercise tile identity, scheduling, cancellation and cache lifecycle.

Fixture:

- deterministic local tile fixture source;
- cold initial viewport;
- rapid pan over several viewport widths;
- reverse direction before all requested tiles complete;
- revisit the original viewport.

Semantic evidence:

- canonical requested tile identities and priority order;
- cancellations;
- deduplicated requests;
- cache hits/misses;
- evictions;
- final visible tile set.

Runtime phases:

- visible-tile calculation;
- scheduling;
- decode/upload where applicable;
- warm-cache revisit.

Raster failure and cancellation regressions additionally run through the public
Rust runtime in `crates/maps-core/tests/raster_tile_lifecycle.rs` and the real
Rust/WASM Map View in `e2e/maps-runtime.spec.ts`. A failed tile releases its load
slot and is suppressed while continuously visible; leaving and revisiting the
cover makes it eligible again. Failed tiles are never marked ready. The browser
must ignore late callbacks from superseded requests without removing replacement
loads, and cancelled completions must not populate the runtime cache. These are
correctness checks, not runtime-performance evidence.

Directional prefetch extends the same lifecycle scenario. After a small eastward
pan, request tiles two columns ahead before they enter the viewport, then verify
their reuse. Reverse with requests still pending, ignore late cancelled results,
cross the antimeridian, and exercise polar coverage and small caches. The public
Rust tests remain in `raster_tile_lifecycle.rs`; `e2e/maps-engine-tiles.spec.ts`
checks early requests and reuse through the real worker/WASM Map View. Neither
prediction nor idle completion frames may grow the original ring's request-cover
budget. Visible demand preempts speculative work.

### `dense-points-100k-v1`

Purpose: measure the already-authoritative Rust point index together with render preparation and interaction.

Fixture:

- deterministic seeded 100k point dataset with numeric metrics;
- 1280x720 viewport;
- fixed pan/zoom journey;
- deterministic pick coordinates.

Semantic evidence:

- visible point/cluster identities;
- cluster metrics;
- expansion zoom;
- bounded leaves;
- pick results.

Runtime phases:

- index build;
- viewport aggregation;
- render-frame preparation;
- renderer upload/paint;
- picking.

### `geometry-edit-dense-v1`

Purpose: exercise line/polygon rendering and edit semantics under a non-trivial dataset.

Fixture:

- deterministic GeoJSON collection containing long lines, polygons, holes and overlapping features;
- scripted select, vertex move, insert, delete and reshape operations.

Semantic evidence:

- normalized resulting GeoJSON;
- topology/validation result;
- feature identity;
- pick result at defined screen coordinates.

Runtime phases:

- geometry preparation;
- render-frame preparation;
- paint;
- picking;
- edit operation application.

### `vector-city-style-v1`

Purpose: become the primary MapLibre reference scenario for Milestones D/E.

The current Shortbread foundation ([#138](https://github.com/moritzbrantner/maps/issues/138))
decodes ocean, water, land, site and building polygons in Rust, preserving interior rings,
multiple exterior rings and the source `kind` property. Ring grouping follows the
[MVT 2.1 polygon contract](https://github.com/mapbox/vector-tile-spec/blob/master/2.1/README.md);
layer classification follows the [Shortbread schema](https://shortbread-tiles.org/schema/1.0/).
The comparison demo paints these fills before linework and application features using its
fixed palette. Polygon frames use the existing Canvas fallback; line-only frames retain
their wgpu path. This is not yet a general style evaluator or GPU polygon pipeline.

Focused evidence lives in the Rust vector-tile tests and
`e2e/maps-wgpu-stroke-runtime.spec.ts`: deterministic MVT bytes exercise forest beneath
water, island holes, source classification, paint order and visible application points.
Malformed polygon command streams are rejected. The standalone fixed-style journey is now executable through
`bench:engine:interaction`, using `engine-scenarios/vector-city-style-v1.json` and
`e2e/fixtures/shortbread-tile.mjs`. Browser checks cover retained tile pixels,
water holes, style order, warm reuse and worker lifecycle. This scoped fixture
and journey do not establish full MapLibre style/cartographic parity.

The same browser suite verifies that Canvas base and overlay surfaces redraw after
`contextrestored`, and that a polygon with zero stroke width paints only its fill. Restoration
uses the retained frame/data and does not advance the tile request scheduler.

Fixture:

- committed deterministic vector-tile fixtures rather than live network data;
- committed style fixture using background/fill/line/circle first, then symbols once supported;
- fixed viewport journey across zoom levels.

Semantic evidence:

- decoded feature identities and properties;
- evaluated layer visibility/order/style values;
- render-bucket identities/counts;
- normalized pick results;
- later: normalized symbol placement.

Runtime phases:

- tile decode;
- style evaluation;
- bucket construction;
- upload;
- render;
- picking.

### `labels-dense-city-v1`

Purpose: validate stable cartographic label placement.

Fixture:

- deterministic label/sprite/glyph fixtures;
- dense overlapping point and line labels;
- pan/zoom path designed to cause candidate collisions.

Semantic evidence:

- shaped runs;
- placement/collision decisions;
- cross-tile identity;
- stable visible symbol set per camera state.

Runtime phases:

- shaping;
- candidate generation;
- collision/placement;
- glyph upload;
- rendering.

### `mixed-layer-journey-v1`

Purpose: profile the whole first-party Map View composition (#170 Fast), not camera math alone.

Fixture: the public `MapView flatRuntime="maps"` acceptance page
(`demo/MapsRuntimeAcceptance.tsx`, sequences mode). It uses an embedded raster base, a
Cluster Layer, a Flow Layer, a GeoJSON polygon, a Point Layer and anchored Map UI, at a
fixed 1280x720 viewport. The page passes identity-stable layer inputs. Map Layers
re-prepare any input whose identity changes, so stable inputs are what let the evidence
separate unrelated commits from real data changes.

Journey: drag, wheel and programmatic camera; repeated hover over flow, point and empty
map; select point, polygon and flow; 20 unrelated React commits; three unmount and
remount cycles.

Evidence: per-phase JS → WASM crossings and Canvas redraws, plus retained and frame
upload bytes. Also pointer → Map UI interaction latency, long tasks, rAF intervals and
JS heap after GC. See [the evidence contract](engine-evidence.md#mixed-layer-journey-evidence-170).

### `temporal-playback-journey-v1`

Purpose: profile moving features on a Map-Scoped Timeline (#172 Fast) through the public
temporal Convenience Map, not the sampling kernel alone.

Fixture: `e2e/fixtures/temporal-playback-journey.tsx`. A `TemporalClusteredMap` on
`flatRuntime="maps"` samples 2,000 moving tracks of 24 keyframes each
(`europe-courier-tracks-v1`, with late admission, early removal and gaps) from one shared
Map-Scoped Timeline clock, over a static grid of 48 GeoJSON polygons, with the public timeline
controls, at a fixed 1280x720 viewport.

Journey: paused idle frames; 180 frames of playback; 8 awaited seeks; a scrub of the timeline
slider; a pan while paused and a pan while playing; 3 track source replacements; 20 unrelated
React commits; three unmount and remount cycles on the same clock.

Evidence: per-phase temporal work (preparations, samples, changed features, bridge bytes) and
Map View runtime work (aggregation index rebuilds, frame plans, projections, repaints,
static-layer writes, tile uploads), rAF intervals, long tasks, slow input events,
input → presented latency and JS heap after GC. See
[the evidence contract](engine-evidence.md#temporal-playback-journey-evidence-172).

### `camera-transition-journey-v1`

Purpose: profile animated camera transitions (#433 Fast) through the public Map View, not the
flight trajectory alone.

Fixture: `e2e/fixtures/camera-transition-journey.tsx`. A `MapView` on `flatRuntime="maps"`,
controlled from React state through `onViewStateChange` → `viewState` as an application keeps
its camera, over 2,000 points (`europe-phyllotaxis-points-v1`) and the static grid of 48
GeoJSON polygons, at a fixed 1280x720 viewport.

Journey: idle frames; a Paris → Berlin flight across center, zoom and bearing and back; a jump
to Fiji, a 1,200 ms flight across the antimeridian to Samoa and back to Paris; three flights
each superseded by the next command after 8 presented frames or 400 ms, then one that
completes; a flight ended by a pointer press; a flight during which the Map View narrows; 10
`animate: false` jumps; three flights ended by unmounting the Map View, each remounted.

Reference: the fixture's `?implementation=reference` flies MapLibre GL itself
(`scripts/engine-reference/maplibre-camera-transition.ts`) through the same journey over the
same base, regions and points, with its camera kept in React state too.

Evidence: per-flight presented frames, the longest gap between them, frames after an
interruption and whether a completed flight ended on its target; per-phase frame plans, base
renders, Canvas redraws, retained Map Layer writes, tile uploads and released runtimes; rAF
intervals, long tasks, slow input events and JS heap after GC. See
[the evidence contract](engine-evidence.md#camera-transition-journey-evidence-433).

## Constrained-runtime browser evidence

`e2e/maps-runtime.spec.ts` exercises device loss on the real Rust/WASM + WebGPU
application path for #60. It destroys the browser GPU device while the camera is
idle, then requires Canvas rendering of points, clusters, polygon fills and flows
without changing the camera or selected Map Feature. Picking continues on the
Canvas path with the same feature identity and no MapLibre instance. This is
bounded fallback correctness evidence, not renderer performance acceptance.

## Evidence ownership

Maps owns the fixture and normalized map-domain observations. `runtime-profiler` owns runtime capture and immutable evidence bundles. Moonlight owns baseline/candidate evaluation policy. Renderer-specific diagnostic fields may be included as evidence, but they do not become semantic truth.

## Growth rule

Add a new scenario only when it introduces a materially different workload family or acceptance boundary. Do not add scenarios merely because a new internal type, layer implementation or optimization exists.

## Camera browser trace evidence

The canonical `camera-world-pan-v1` workload is also captured through
`runtime-profiler-scenarios/camera-world-pan-browser-v1.yaml`. The Maps-owned
TypeScript journey arranges the same built local fixture used by process capture;
runtime-profiler owns the real Chromium trace, normalized renderer-main/long-task
and hot-path summaries, explicit JS/WASM measures and strict comparability.
See [the engine evidence contract](engine-evidence.md) for commands, immutable
outputs, the separate process/Moonlight policy and unsupported attribution.

## Canonical processing kernels

The manifest also registers the exact five historical budget workloads:

| Scenario | Measured operation |
| --- | --- |
| `temporal-geojson-indexed-playback-v1` | Raw plus indexed playback of 512-coordinate line/ring tracks at time 5. |
| `geojson-transition-topology-plan-v1` | Topology plan plus interpolation of the 256-coordinate ring transition. |
| `geojson-transition-complex-topology-plan-v1` | Auto-matched two-to-three-part polygon plan plus interpolation. |
| `scalar-field-grid-v1` | 320×200 interpolation grid from ten fixed temperature observations. |
| `heat-map-density-index-v1` | Build and query the 10,000-point deterministic density index. |

These `bun-kernel` capabilities preserve existing processing boundaries and
sampling, with committed pre-convergence output observations. The same execution
body supplies kernel budgets and profiler command capture. They measure neither
Map View presentation nor a first-party feature's Fast gate. The
[evidence contract](engine-evidence.md#canonical-kernel-evidence-and-retained-diagnostics)
defines the retained kernel diagnostics, immutable history and verdict boundary.

## Versioned source lifecycle

The existing `vector-city-style-v1` / `raster-tile-churn-v1` families also exercise
versioned Maps Tilesets through the public Map View. See
[`maps-tilesets.md`](maps-tilesets.md) for the manifest and source transport seam.
`crates/maps-core/tests/tileset_sources.rs` covers source namespaces, global
retention, coverage and canonical world placement. `e2e/maps-tileset-sources.spec.ts`
covers both backends, A → B → A, resolved-paint reuse, revision changes,
non-cooperative reversed responses, camera/application selection and Inspector
failures. The canonical interaction command records dense-fixture source switch
observations in its existing artifact; descriptive measurements and an unavailable
historical source-switch comparison are reported separately.

Same-revision XYZ transport refresh is also covered on the public Map View:
pending non-cooperative old responses and failed credential URLs are replaced,
while loaded data, opaque source identity and camera remain unchanged. Observation
metadata and resolved paint do not restart requests. A deterministic building
fixture checks outline opacity at 0, 0.5 and 1 on WebGPU and Canvas without new
requests, decodes or bucket builds.
