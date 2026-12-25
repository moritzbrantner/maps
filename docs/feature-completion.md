# Maps Feature Completion Protocol

The first-party Maps program uses one completion rule for product/runtime features:

> **Developed → Correct → Fast**

A feature is not complete merely because an implementation exists. It is complete only after all three gates have passed on the same authoritative path.

## Gates

### 1. Developed

The feature has a coherent, usable implementation on the intended Maps-owned runtime path.

- It is integrated through the owning map-domain contracts rather than a parallel demo-only implementation.
- Authority boundaries are explicit: Rust owns map-domain results; browser backends own pixels/picking; React owns composition/lifecycle.
- Required fallback behavior is explicit and fail-closed.
- The implementation has an observable end-to-end path, not only scaffolding or isolated helpers.

### 2. Correct

The developed feature is proven before optimization work changes its shape.

- Deterministic unit/integration coverage protects map-domain invariants.
- Browser evidence covers user-visible rendering and interaction where applicable.
- MapLibre/Leaflet reference parity is used only where their behavior is the compatibility target.
- Edge cases that affect semantics are covered, including invalid geometry, world wrapping, holes/order, picking identity, fallback/recovery, and controlled interaction state where relevant.
- Exact-head required checks are green.

A feature with unresolved semantic correctness is **not eligible for Fast work** except diagnostic instrumentation needed to identify the defect.

### 3. Fast

Optimization starts from a correct implementation and is driven by representative evidence.

- Reuse canonical Maps scenarios; do not create a microbenchmark that cannot represent the user path.
- Measure the costs the architecture can move: main-thread work, frame-time distribution, bridge crossings/bytes, allocation, GPU upload, draw submission, memory, and picking latency where supported.
- Remove unnecessary work before adding complexity: retain stable data, separate invalidation domains, batch crossings, reuse buffers/resources, cull invisible work, and avoid React in per-frame engine paths.
- Use 2d-lab for renderer experiments/evidence when useful, then graduate proven techniques into a Maps-owned implementation.
- A data-volume or operation-count reduction is useful evidence but is not, by itself, an FPS or end-to-end performance claim.
- Missing or incomparable runtime evidence is inconclusive, not Fast.

If a performance change breaks correctness, the feature returns to the Correct gate.

## Program sequencing

Work vertically by feature or coherent subsystem:

```text
Develop feature
    ↓
prove correctness
    ↓
profile representative path
    ↓
optimize measured bottlenecks
    ↓
prove correctness again
    ↓
record Fast evidence
    ↓
complete
```

Do not accumulate many half-finished features and postpone correctness/performance to a final cleanup phase. Conversely, do not spend repeated optimization cycles on one already-usable feature while a required neighboring feature is still absent unless evidence shows that feature is the dominant blocker for the Maps experience.

## Core v1 completion boundary

The first-party engine is **v1 complete** when Milestones B through E are complete under this protocol:

- B — independent camera, interaction, raster source/tile runtime;
- C — first-party rendering for the Leaflet-class application feature set;
- D — practical vector-tile/style engine;
- E — credible labels/symbol cartography.

Milestone F remains an advanced program. Terrain, globe, native/offline, extrusion and similar work must not hide unfinished B-E foundations.

MapLibre remains a reference/fallback at explicit edges until the replacement responsibility has passed Developed, Correct and Fast. Once a replacement is proven, converge by deleting the superseded production authority rather than keeping two engines indefinitely.

## Current completion matrix

This is a planning snapshot, not a substitute for issue/PR evidence. Update a row only when the owning issue or merged evidence changes.

| Capability | Developed | Correct | Fast | Current direction |
| --- | --- | --- | --- | --- |
| Geographic camera, project/unproject, fit/interaction | Yes | Yes | In progress | Keep Rust authoritative; profile the full camera presentation path, not camera math in isolation. |
| Animated camera transitions (`flyTo`) | Yes (#433: `?acceptance=maps-runtime-flyto` flies center/zoom/bearing on `flatRuntime="maps"` with an `animate: false` opt-out) | Yes (#433: Rust trajectory reproduces recorded MapLibre 6.4.1 flights; host and Rust/WASM browser coverage, see [below](#animated-flyto-433)) | Yes on the Canvas fallback (#433: `camera-transition-journey-v1` passed the Moonlight comparison with MapLibre's `flyTo`; the journey found and fixed up to ~9 base plans and renders per animation frame, so flights now plan and render once per frame on Canvas and SwiftShader WebGPU; see [below](#animated-flyto-fast-evidence-433). No hardware GPU timing, #343) | Rust owns the trajectory, constraints and cancellation; the browser host schedules one frame per animation frame. Timeline-keyframed camera sampling (#432) should reuse `CameraFlight`/`CameraPose`. |
| Raster tile/source lifecycle and first-party base map | Yes | Yes | In progress | Retain GPU resources, prove churn/overzoom/world-copy/memory behavior, then retire superseded paths. |
| Points and clusters | Yes | Yes | In progress | Circle instancing landed in #153; finish packed/retained application transport under #154/#60 with representative density evidence. Labeled points are GPU-retained like the others; camera frames project only the labeled points, for the Canvas label pass (#204). Deterministic work contracts (#189, `performance:work`) hold camera pan/zoom/bearing/pitch at 1k/10k/100k points to zero point encoding and upload, and in-place updates to work linear in the changed points only. Cluster layers still use the projected path. |
| Lines and flows | Yes | Yes (#195: retained WebGPU lines and flows match the Canvas oracle) | In progress | Lines, flow direction markers and flow endpoints are GPU-retained in shape groups (#195). Frames with labeled points stay retained too (#204), and the MapLibre/Leaflet comparison is #197. |
| GeoJSON polygon fills/strokes and holes | Yes | Yes (#161: WebGPU matches the Canvas oracle) | In progress | Polygons are GPU-retained (#196): Rust lowers rings once and camera frames upload nothing. Frames that mix polygons, lines and points keep them retained as point and shape groups in one painter order (#195). Deterministic work contracts (#189, `performance:work`) hold camera pan and zoom/bearing at 100/1k/10k polygons to zero geometry rebuilds and uploads, in-place shape updates (`updateRetainedPolygons`) to work linear in the changed shapes only, and dataset replacement to declared linear work. |
| Picking, hover and selection | Yes | Yes | In progress | Preserve Maps feature/primitive identity; optimize misses/broad phase only from representative pointer evidence. The mixed-layer journey (#170, `mixed-layer-journey-v1`) now records pointer → Map UI latency, and a hover change repaints only the application overlay. Its parent-versus-candidate Moonlight comparison passed (Canvas fallback, see [below](#mixed-layer-map-view-composition-170)). Historical selection validity (#170 phase D): selection, hover and popup clear in the render the Map-Scoped Timeline leaves a feature's period, with browser evidence on the Maps runtime (`e2e/maps-historical-selection.spec.ts`); no Fast evidence recorded for it. The History demo's integrated journey (#231 phase D) runs on the Maps runtime with the same composition and clock (`?acceptance=maps-runtime-history`, `e2e/maps-history-runtime.spec.ts`), and a popup now closes when the controlled selection that selected its feature moves away, as on MapLibre; no Fast evidence recorded for it. |
| Heat/scalar surfaces | Developed: density and masked field on the public HeatLayer API, including GPU raster presentation and Canvas fallback | Correct on Chromium SwiftShader and Canvas: deterministic and retained-vs-uncached oracles, masks/holes, browser alignment during pan/zoom/orientation/resize and mutation/teardown coverage | Verified on the interleaved RTX 3060 Ti journey (#171): pitched p95 16.7–16.8 ms, zero pitched long tasks; see hardware scope and remaining transient costs below | Prepared TypeScript rasters now upload once per image to the existing wgpu backend and draw in application painter order. Camera frames retain textures; replacement/removal/disposal release them. Initial density indexing runs once after module loading. See [GPU evidence](#heatscalar-gpu-continuation-171). |
| Moving features and Map-Scoped Timeline | Yes (#172 A: moving tracks over static regions on `flatRuntime="maps"` with one public map-scoped clock and play/pause/seek; #172 D: `TemporalClusteredMap` clustering and `TemporalHeatMap` heat over static regions on `flatRuntime="maps"`, both on one shared clock, with no MapLibre canvas, `e2e/maps-temporal-composition.spec.ts`) | Partial (#172 A–C: seek/playback parity and edge sequences against an independent naive sampler, async/source-change guards, Rust/WASM sampler parity in the browser; #172 D: clusters at the map-scoped time equal clustering the naive sample through seek, playback, backward seek and resume, and a direct seek, playback then seek, and a burst of seeks present identical cluster and heat pixels on WebGPU and the Canvas fallback; screenshots and picking while camera and features move together are not covered) | Yes on the Canvas fallback (#172 E: work counters and the full-map journey `temporal-playback-journey-v1` at 2,000 tracks, with a passed parent-versus-candidate Moonlight comparison, see [below](#moving-features-fast-evidence-172-phase-e); WebGPU timing is not measured) | Rust samples moving tracks; TypeScript keeps the clock and application data. Time changes only sample and rebuild the aggregation index (declared required work); camera frames and unrelated commits do no temporal work; static regions and tiles stay retained. The counters found and fixed re-preparation on runtime status changes, a placeholder-time sample on remount and a Rust aggregation trap on empty point sets. Phase D found and fixed heat and cluster Map Layers remounting whenever a temporal overlay before them became empty or non-empty. |
| Geographic transforms and operations (#173) | Phase A: usable standalone data-only APIs and timeline metric transform reference | Regional transform/static-operation fixtures; full runtime parity awaits B/C/E | Not measured; D/E pending | [Regional contract and public static example](geojson.md#regional-transforms-and-static-operations). TypeScript remains the phase-A reference; #173 stays open through approved A→B→C→D→E and final authoritative-path evidence. |
| Measurement and GeoJSON editing | Partial (#174 A): controlled bee-line measurement on the first-party Map View with mixed Map Layers; geometry editing remains MapLibre-backed pending B | Partial: public integration tests and real Rust/WASM browser evidence on Canvas/WebGPU cover bearing, create/select/save, navigation ownership and draft cancellation including pitch restriction | Not yet: dense-edit/measurement profiling and work counters remain #174 E | The consumer retains document/save ownership. Exact inputs depend on #173 and phase C; wider editor correctness is phase D. A is an integrated measurement slice, not completion of #174. |
| MVT/vector source lifecycle | Partial | Partial | Not yet | Finish the production source/cache contract and polygon geometry path before performance promotion. Opt-in raw-tile persistence (#264 phase 1) is developed with correctness coverage; its Fast evidence is not measured yet. |
| Style-spec-compatible vector layers/expressions | Not complete | Not complete | Not started | Develop background/fill/line/circle/raster + filters/expressions, then parity, then bucket/render optimization. |
| Labels, icons and collision placement | Not complete | Not complete | Not started | Develop the cartography model first; correctness includes shaping/collision/stability; optimize only afterward. |
| MapLibre responsibility retirement | Partial | Evidence-gated | Evidence-gated | Remove each responsibility only after its first-party replacement passes all three gates. |

## Public workflow and API inventory (#176 A)

The capability rows above track engine features. This inventory tracks the public workflows a consumer actually uses (Map View, Map Layers, Convenience Maps, Native Map Data and Map UI) and says which of them run on the first-party Flat Map (`flatRuntime="maps"`). It is a planning snapshot taken from the public API (`api-surface.json`) and the code paths that accept or reject each component; it is not evidence by itself.

How to read it:

- **Intended runtime** is the runtime the workflow should end up on. Every Flat Map workflow targets `flatRuntime="maps"`; MapLibre stays the default and the reference/fallback until #176 D (cutover).
- **Today** says what happens on `flatRuntime="maps"` right now. "Fails closed" means the Map View throws a descriptive error instead of approximating or mounting a hidden MapLibre map.
- **D / C / F** are the Developed / Correct / Fast gates *on the first-party path*, copied from the capability rows above and the linked evidence. "No" or "—" is unavailable, not failed; nothing here is green from a coverage row alone.

### Map View and Map UI

| Public workflow / API | Intended runtime | Today on `flatRuntime="maps"` | Outstanding gap | Owner | D / C / F |
| --- | --- | --- | --- | --- | --- |
| `MapView` camera: controlled/uncontrolled view state, `fitToData`, `maxBounds`, pan/zoom/rotate/pitch, `onMapControllerReady` | Maps | Supported; Rust owns the camera | Fast verdict | #170 | Yes / Yes / In progress |
| `MapSurfaceController.flyTo` (animated camera) | Maps | Supported, with `animate: false` | Hardware run | #433, #343 | Yes / Yes / Yes on the Canvas fallback |
| Raster `mapStyle` basemap (`RasterMapStyle`, `defaultRasterMapStyle`) | Maps | Supported for explicit raster tile styles; a style URL fails closed | MapLibre style-URL documents are not first-party | #79 | Yes / Yes / In progress |
| Versioned `tileset`, `tilesetStyle`, `tilesetLayers`, `tilePersistence`, `tileLimits` | Maps only | Supported; MapLibre `circle`/`symbol` layers only, other style layer types fail closed | Style-spec layer families, icons, line placement | #79, #80, #346 | Partial / Partial / Not yet |
| `mapDisplay="globe"` | MapLibre (Globe Map) | Fails closed: the Maps runtime is flat-only | Globe is not part of Flat Map parity | #81 | — |
| `onMapReady`, `MapLibreLayerRender` / `registerMapLibreLayer`, `MapSurfaceContext.maplibreMap` | MapLibre only | `onMapReady` and `registerMapLibreLayer` fail closed; `maplibreMap` is `null` | MapLibre escape hatches have no first-party equivalent by design | #176 D | — |
| Picking, hover, selection, `onFeatureSelect`, controlled `selectedFeatureId`/`hoveredFeatureId`, context menus | Maps | Supported for the layers the Maps runtime accepts and for interactive Tileset layers | Fast verdict | #170 | Yes / Yes / In progress |
| Map UI: `MapControls`, `MapOverlay`, `MapLegend` and the color-ramp, size, category and flow legends | Runtime-independent | Supported; overlays are split from layers before the runtime sees them | None known | — | Not runtime work |
| `MapPlaceSearch`, `createMapsPlaceSearchIndex` | Runtime-independent | Supported; the consumer moves the camera through the controller | Tileset-revision indexes | #281 | Developed |
| `MapScopedTimelineControls`, `createMapScopedTimelineClock`, `HistoricalMapFeatureContextPanel` | Runtime-independent Map UI | Supported; the clock drives Maps-runtime layers (#172) and History (#231) | Picking while camera and features move; Fast verdict | #172 | Yes / Partial / In progress |
| `GeoJsonTimelineEditor` | Runtime-independent editor UI | Not a Map View; renders the shared Timeline Editor | Keyframe authoring scope | #432 | Not runtime work |

### Map Layers

| Public workflow / API | Intended runtime | Today on `flatRuntime="maps"` | Outstanding gap | Owner | D / C / F |
| --- | --- | --- | --- | --- | --- |
| `PointLayer` (points, labels, filtering, selection) | Maps | Supported, GPU-retained | Draggable points fail closed (`draggable`, `onFeatureDrag*`) | #174 (editing) | Yes / Yes / In progress |
| `BubbleLayer` (weighted bubbles) | Maps | Supported: the overlay adapter sizes the points through the point path, with the same weighting as MapLibre (`src/maps-wrapper-layers.test.tsx`). Draggable bubbles fail closed like `PointLayer` | Browser evidence; Fast verdict | #176 | Yes / Partial (unit only) / Not yet |
| `ClusterLayer` (clusters, counts, metrics, expansion, leaves/members, stable selection) | Maps | Supported; Rust aggregation | Clusters still use the projected path; Fast verdict | #154 / #60 (closed), #176 | Yes / Yes / In progress |
| `FlowLayer` (lines/routes, weighted directional flows) | Maps | Supported, GPU-retained | MapLibre/Leaflet comparison and Fast verdict | #197 (closed), #176 | Yes / Yes / In progress |
| `GeoJsonLayer` (mixed geometry, polygons with holes) | Maps | Supported, GPU-retained | Fast verdict | #161 (closed), #176 | Yes / Yes / In progress |
| `HeatLayer` (density and masked scalar field, contours) | Maps | Supported, GPU raster with Canvas fallback | Canvas fallback parity gaps; terrain drape | #470, #476 | Yes / Yes / Verified on one hardware journey (#171) |
| `HeatFieldLayer` | Maps | Supported: resolves to `HeatLayer` with `heatmapSurfaceMode="field"` (`src/maps-wrapper-layers.test.tsx`) | Browser evidence for the wrapper; heat gaps as `HeatLayer` | #176, #470 | Yes / Partial (unit only) / Not yet |
| `BeeLineMeasurementLayer` | Maps | Supported, controlled measurement with mode arbitration | Dense-measurement profiling | #174 A (closed; B–E below) | Partial / Partial / Not yet |
| `GeoJsonEditorLayer` (geometry editing, snapping, history, constraints) | Maps | **Fails closed**; editing remains MapLibre-backed | First-party geometry editing (#174 phases B–E). #174 closed after phase A, so this has no open owner yet | #174 (closed) | No / No / No |
| `MapLayers` slot | Runtime-independent | Supported; children are treated as layers | None known | — | Not runtime work |

### Native Map Data

| Public workflow / API | Intended runtime | Today on `flatRuntime="maps"` | Outstanding gap | Owner | D / C / F |
| --- | --- | --- | --- | --- | --- |
| `MapEngineProvider`, `MapDataset`, `ensureMapsAggregationWasm`, `createPointAggregationIndex` | Runtime-independent data | Supported; Rust aggregation with the no-WASM/SSR boundary of #47 | Flow computational-authority audit | #75 / #78 | Developed |
| `GeoPointLayer`, `GeoClusterLayer`, `GeoHeatLayer`, `GeoFlowLayer`, `EngineGeoJsonLayer` | Maps | Supported: each resolves to its underlying layer over the `MapDataset` registered with the `MapEngineProvider`, including datasets declared inside the Map View (`src/maps-wrapper-layers.test.tsx`, `src/maps-map-view.test.tsx`). No provider fails closed | Browser evidence; Fast verdict | #176 | Yes / Partial (unit only) / Not yet |

### Convenience Maps

| Public workflow / API | Intended runtime | Today on `flatRuntime="maps"` | Outstanding gap | Owner | D / C / F |
| --- | --- | --- | --- | --- | --- |
| `HeatMap`, `HeatFieldMap`, `FlatHeatMap`, `FlatHeatFieldMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop plus `tileset`/`tilesetStyle`/`tilesetLayers`/tile props (#441, #463); the bee-line measurement layer mounts only when measurement props are supplied. `/features/?feature=heat` asserts no MapLibre canvas (`e2e/maps-features-page.spec.ts`) | Default cutover | #176 C, D | Yes / Yes / Verified on one hardware journey (#171) |
| `ClusteredMap`, `FlatClusteredMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop (`src/maps-cluster-canvas-runtime.test.tsx`, features page). No `tileset` props | Tileset basemap props; default cutover | #176 C, D | Yes / Yes / In progress |
| `TemporalClusteredMap`, `TemporalHeatMap` | Maps opt-in, MapLibre default | Supported; they inherit `flatRuntime` from `ClusteredMap`/`HeatMap` and share one clock (`e2e/maps-temporal-composition.spec.ts`) | Picking while features move; Fast verdict | #172 | Yes / Partial / In progress |
| `PointMap`, `FlatPointMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop (`src/maps-map-view.test.tsx`); draggable points fail closed. No `tileset` props | Browser evidence; tileset basemap props; default cutover | #176 C, D | Yes / Partial (unit only) / Not yet |
| `BubbleMap`, `FlatBubbleMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop (`src/maps-map-view.test.tsx`); draggable bubbles fail closed. No `tileset` props | Browser evidence; tileset basemap props; default cutover | #176 C, D | Yes / Partial (unit only) / Not yet |
| `FlowMap`, `FlatFlowMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop (`src/maps-map-view.test.tsx`). No `tileset` props | Browser evidence; tileset basemap props; default cutover | #176 C, D | Yes / Partial (unit only) / Not yet |
| `GeoJsonMap`, `FlatGeoJsonMap` | Maps opt-in, MapLibre default | Supported through the optional `flatRuntime` prop (`src/maps-map-view.test.tsx`). `/features/?feature=polygons` now uses `GeoJsonMap` and asserts no MapLibre canvas (`e2e/maps-features-page.spec.ts`). No `tileset` props | Picking on the map in the browser; tileset basemap props; default cutover | #176 C, D | Yes / Partial / Not yet |
| `EditableGeoJsonMap` | Maps after first-party editing | **MapLibre only**: no `flatRuntime` prop, and `GeoJsonEditorLayer` fails closed | First-party geometry editing first | #174 (closed) | No / No / No |
| Data-only GeoJSON operations and transforms (`createGeoJsonTransitionPlan`, Boolean operations, containment, clipping, validation) | Runtime-independent (TypeScript reference, Rust where proven) | Usable as data APIs; transitions play and pick on the first-party Map View, and their plans are kept between samples | Phases D–E (Fast evidence, Rust ownership) | #173 | Phases A–C |

### Gaps this inventory found

- Resolved by #176 C: `PointMap`, `BubbleMap`, `FlowMap` and `GeoJsonMap` (and their `Flat*` variants) now take the optional `flatRuntime` prop, and the wrapper layers (`BubbleLayer`, `HeatFieldLayer` and the five Native Map Data layers) resolve to their underlying layer on the Maps runtime. The evidence is unit/jsdom only; browser evidence, `tileset` props on these Convenience Maps and the Fast verdict remain open.
- First-party geometry editing (`GeoJsonEditorLayer`, `EditableGeoJsonMap`, draggable points) has no open owning issue since #174 closed after phase A.

## Near-term order

1. Finish the **Fast** gate for dense points/clusters without broadening semantics.
2. Take **polygons** through Developed → Correct → Fast on WebGPU, using the existing Canvas even-odd/hole behavior as the correctness oracle and 2d-lab retained/chunk/culling work as experiment input.
3. Finish lines/flows and heat/scalar performance on the same retained/batched renderer foundation.
4. Complete vector-source/style features one vertical layer family at a time: develop, parity-test, then optimize.
5. Complete labels/symbols the same way.
6. Retire MapLibre responsibilities immediately after their replacements pass all three gates; do not defer convergence indefinitely.

### Versioned Maps Tilesets (#268)

The public source contract and source-aware runtime have focused Rust/TypeScript
and Chromium coverage, including both renderers, warm data/style reuse,
revision changes, reversed responses, camera/application selection and bounded
eviction. The existing canonical interaction artifact now includes dense-fixture
source lifecycle observations. Executed gates and measurements are recorded in
the owning PR; an unavailable historical source-switch comparison remains
unavailable and is not a comparative performance pass. This scoped work does not
complete the general vector-style/cartography milestones.

Executed at `f034eedf9a8ef39a84cf4ab5e4b048bb9a274ea9` (shared convention
source revision `c104800c7aaeaea12d56f9093e71bdef6a2ce6fa`):

- Rust/WASM gate passed; the source contract has five native integration tests.
- `verify:agent` passed 64 files / 579 tests. Chromium smoke passed 70/70 on the
  fresh isolated candidate; the later metadata-only refactor passed its 14
  focused tests, typecheck and all eight affected browser cases.
- The existing five-sample canonical interaction command stayed on WebGPU. Cold
  A used one network request, two Rust decodes and one bucket build; after loading
  B, five A revisits and five resolved-paint changes added **zero** requests,
  decodes or bucket builds. A revision bump added one request, two decodes and one
  bucket build. Warm A switch-to-ready latency was 17.9 ms median (17.3–22.1 ms).
- Retaining A/B recorded 2,231,552 RGBA/MVT lower-bound bytes and 6,790,480 actual
  GPU geometry-buffer bytes; retaining revision 2 increased these to 3,347,328
  and 10,185,720 bytes. These exclude decoded JS object overhead, driver memory,
  other GPU allocations and total browser memory. The privacy-coarsened reported
  JS heap was 10 MB and cannot establish precise growth.
- The canonical interaction frame interval p95 was 16.8 ms in this descriptive
  software-GPU run. It is not GPU-completion FPS, a controlled historical
  comparison or a Moonlight verdict. The parent source-switch comparison remains
  unavailable. Capture SHA-256:
  `4562ad2b871d98886c15304ae18a7e96f05fa54f740c94a6b1c6117dcb8d3585`.
- Six SHA/byte-verified real MVT samples from the owning asset-tooling producer
  passed both current Rust/WASM geographic and pixel decoders, including the
  expected two water holes. Production ODbL bytes remain outside Maps Git.
- Full package validation passed API, unit/integration, build, entry bundles and
  clean packed consumers, then **failed the unchanged size gate**: compressed
  package 466,311 > 446,000 bytes; WASM 678,690 > 625,500 bytes. Unpacked
  1,600,239 < 1,752,500 bytes, 75 < 84 entries and both stylesheet budgets passed.
  The equivalent main baseline was 442,200 compressed / 1,525,127 unpacked /
  624,781 WASM bytes. This feature is not declared complete while required size
  acceptance remains unresolved.

The `f034eed` capture and producer decoder proof above are historical, scoped
observations. They predate the following correctness repair and are not new-head
performance claims; the decoder and shared data-field contract did not change.

Follow-up executable repair `4b8eda5eca95196fafba56b4ea61f998544ece36`:

- Same-identity XYZ URL/credential refresh now clears Rust pending/failed work,
  aborts old browser loads and reissues missing tiles without evicting ready
  decoded data or GPU buckets. Metadata/date-only and style-only updates do not
  restart the network. Non-cooperative old responses cannot overwrite or remove
  replacement work.
- Canvas now applies the resolved building-outline opacity, matching WebGPU at
  opacity 0, 0.5 and 1 without fetching, decoding or rebuilding buckets.
- The native regression first failed with no replacement request; both public
  URL-refresh regressions first failed (no new request / old HTTP 401 remained).
  The Canvas outline regression first showed opaque black instead of the
  underlying `[196, 216, 180]` color at opacity zero. These cases then passed.
- Required Rust/WASM and agent gates passed (64 files / 579 tests), as did all
  six native source tests, fourteen public source browser cases, the complete
  76-test Chromium smoke suite, and `format:check`. The two formatting failures
  observed in the earlier PR CI were repaired in the same change.
- Full package validation again passed API, tests, build, entry bundles and clean
  packed consumers, then failed only the unchanged size ceilings: **466,500 >
  446,000 compressed bytes; 678,727 > 625,500 WASM bytes**. Unpacked 1,600,423 <
  1,752,500 bytes, 75 < 84 entries, and both stylesheet limits passed.
  Candidate growth over the same main baseline is 24,300 compressed, 75,296
  unpacked and 53,946 WASM bytes. WASM SHA-256:
  `2440c4b5e2cc8bb8992adb364e2961c21eb48e9b2bf34dfc475cb600e8945971`.
  The existing #268.Q1 decision remains open; no ceiling was changed and the
  feature is not declared complete or mergeable.

### Tileset integrity QA (#276, part 1 of 3)

The owner split #276 into three PRs. Part 1 is the archive/manifest integrity audit
with its `maps-tileset-qa-v1` artifact and CLI, described in
[Versioned Maps Tilesets](maps-tilesets.md#tileset-integrity-qa-276-part-1). Revision
A/B comparison with the Inspector view is part 2 and seam QA is part 3, both below.

- **Developed:** `bun run qa:tileset` audits a manifest and a PMTiles archive through
  the upstream `pmtiles` reader, the Map View's manifest/header/metadata rules and the
  Rust kernel `maps-core::tileset_qa` (runtime MVT decoder and coverage rule, via WASM).
- **Correct:** nine Rust kernel tests and 29 integration cases against the built WASM
  module (`bun run verify:tileset-qa`). Expected results come from archives written by
  a test-only PMTiles/MVT writer, or from how the committed fixtures were generated.
  The published Liechtenstein archive is an opt-in case that runs when it has been
  fetched. **Pinned `go-pmtiles verify` runs only in the CI `Tileset QA` job**; a run
  without it reports `inconclusive`, never `passed`. No browser path exists for part 1,
  so there is no browser evidence.
- **Fast:** measured, with no earlier implementation to compare against. Five runs each
  on Linux x64 (WSL2), Bun 1.4.4, WASM SHA-256
  `dbc64ee647ee7e7896e73d77021a5a6369f98e49c11fb7298c86e5a82021a714`, over the
  2,730,127-byte Liechtenstein archive (203 addressed tiles):

  | Mode | Range reads | Bytes read | Checks, median | Peak process RSS |
  | --- | --- | --- | --- | --- |
  | `sampled` (32 tiles) | 34 | 560,286 (20.5 %) | 39 ms (38–43) | 87–90 MB |
  | `full` (203 tiles) | 205 | 2,730,127 (100 %) | 117 ms (110–122) | 98–100 MB |

  Hashing the archive for the identity check streams the whole file once in both modes
  (about 9 ms here) and is not in the range-read columns. RSS is the whole Bun process
  including the WASM module, not QA allocations alone. Budgets bound the directory scan
  (250,000 addressed tiles sampled, 4,000,000 full) and the decoded tiles (32 sampled,
  20,000 full); beyond them a check is `inconclusive`. No archive larger than this one
  has been measured.

### Tileset revision diff (#276, part 2 of 3)

Part 2 compares two archives before the candidate is adopted: the `maps-tileset-diff-v1`
artifact from `bun run qa:tileset -- diff`, and the Revision QA panel of the Engine
inspector. See [Versioned Maps Tilesets](maps-tilesets.md#tileset-revision-diff-276-part-2).
Seam QA is part 3, below.

- **Developed:** the CLI and the inspector run the same `runTilesetDiff` over the upstream
  `pmtiles` reader, the Map View's manifest validator and the Rust kernel
  `maps-core::tileset_diff` (runtime MVT decoder, via WASM). The synthetic revisions
  `fixture-revision-r1/r2` (a swapped road, a widened polygon hole, a lost tile and an
  identical tile) produce the committed diff. A revision compared with itself has no
  differences. The inspector shows either revision on the Map View and focuses a reported
  tile; no MapLibre instance is involved.
- **Correct:** nine Rust kernel tests, 21 diff cases against the built WASM module in
  `bun run verify:tileset-qa` (52 with part 1), and the browser smoke
  `e2e/maps-tileset-revision-qa.spec.ts`. Expected results come from how each archive was
  built: the fixture script states the r1/r2 differences, and the other cases use part 1's
  test-only PMTiles/MVT writer. They cover equal and reordered bytes, another tile
  compression, IDs present, absent and repeated, a split feature, reversed winding, schema
  and property drift, changed attribution, antimeridian coverage, cross-source pairs, a
  reused revision label, malformed archives, undecodable tiles, budgets and cancellation.
  Over real data, rewriting each Liechtenstein tile with its layers in reverse order changes
  the bytes of 168 tiles; all 168 decode as equal (`reencoded`), with no false difference. The
  smoke test shows the candidate r2 failing closed on the tile the diff reports as lost.
- **Fast:** measured with `bun scripts/tileset-qa/measure-diff.ts` (five runs per case) on
  Linux x64, Bun 1.4.4, WASM SHA-256
  `3269b3736a569820b9f04c8fdd52b4a827e6c113e42775003acfd1e06f9571cb`, against the
  2,730,127-byte Liechtenstein archive (203 tiles). "Re-encoded" is that archive rewritten
  uncompressed with each tile's layers reversed (3,972,766 bytes), so every tile with more
  than one layer differs in bytes but not in features and goes through the kernel:

  | Case | Tiles compared | Range reads | Bytes read | Checks, median (range) | Peak process RSS |
  | --- | --- | --- | --- | --- | --- |
  | identical bytes | 0 | 2 | 32,768 | 0.8 ms (0.7–4.7) | 101 MB |
  | re-encoded, `sampled` | 32 | 66 | 1,383,579 | 41 ms (40–62) | 149 MB |
  | re-encoded, `full` | 203 | 408 | 6,716,823 | 181 ms (178–182) | 162 MB |
  | cross-source (north variant) | 0 | 2 | 32,768 | 1.1 ms (0.7–2.2) | 167 MB |

  Hashing streams both archives once before the checks (3–5 ms here) and is not in the
  range-read columns. RSS is the whole Bun process across all cases in one run, so it
  only grows; it is an upper bound, not the cost of one case. An unchanged revision costs
  two directory reads; a changed one costs two tile reads per compared tile plus one
  kernel diff per tile whose bytes differ. Ordinary map preview never runs the diff. The
  inspector fetches both archives whole on an explicit **Compare revisions**; for the
  synthetic pair that is 2,067 bytes. No archive larger than the regional one has been
  measured.

### Tile seam QA (#276, part 3 of 3)

Part 3 checks that lines and polygons continue across the shared edges of adjacent tiles: the
`maps-tileset-seams-v1` artifact from `bun run qa:tileset -- seams`, and the Seam QA panel of
the Engine inspector. See [Versioned Maps Tilesets](maps-tilesets.md#tile-seam-qa-276-part-3).
With it all three parts of #276 are developed.

- **Developed:** the CLI and the inspector run the same `runTilesetSeams` over the upstream
  `pmtiles` reader, the Map View's manifest validator and the Rust kernel
  `maps-core::tileset_seam` (runtime MVT decoder, via WASM `checkMvtSeam`). One seeded
  synthetic world, cut into the committed `fixture-seams-clean` (64-unit buffer, a 1.5-unit
  drift) and `fixture-seams-defects` (clipped at the edge, four deliberate defects), produces
  the committed artifacts: the clean cut passes, the defects cut reports exactly the
  interrupted, duplicated and displaced roads and the two island seams the fixture script
  states. Part 1's integrity audit passes both archives. The inspector shows the archive on the
  Map View and focuses a defective pair; no MapLibre instance is involved.
- **Correct:** 11 Rust kernel tests, 13 seam cases against the built WASM module in
  `bun run verify:tileset-qa` (67 with parts 1 and 2), and the browser smoke
  `e2e/maps-tileset-seam-qa.spec.ts`. Expected results come from how each archive was built:
  clipped and buffered lines, mixed clipping, slope-scaled quantization, slack and offset
  window, touching and edge-parallel lines, attributes that change at the edge, holes crossing
  the edge, reversed winding, buffer corners, different extents, the antimeridian (z0 meets
  itself; unwrapped buffers), absent neighbours and absent geometry (inconclusive), budgets,
  undecodable, raster and truncated archives, invalid manifests and cancellation. Over real
  data, the full run over the Liechtenstein archive (336 adjacent pairs, 3,012 line
  crossings, 1,046 polygon groups) reports no defect. A first version compared only the strip
  inside each tile and reported 5 false polygon seams there: buildings whose wall lies exactly
  on a tile edge (14/8625/5751 ↓ 5752); comparing each strip as both buffered tiles see it
  removed them, and that case is now a kernel test. Removing the `streets` and `land` layers
  from the interior tile 14/8629/5757 is detected at exactly its four edges (16 interrupted
  lines, 36 one-sided polygon parts), with no finding elsewhere.
- **Fast:** measured with `bun scripts/tileset-qa/measure-seams.ts` (five runs per mode) on
  Linux x64, Bun 1.4.4, WASM SHA-256
  `9b11c5b236e8ae7c7688c4bf9117aa650e4527759b50413c18e93d08fbaa5143`, against the
  2,730,127-byte Liechtenstein archive (203 tiles, 336 adjacent pairs):

  | Mode | Pairs | Range reads | Bytes read | Checks, median (range) | Peak process RSS |
  | --- | --- | --- | --- | --- | --- |
  | `sampled` | 32 | 48 | 943,580 (34.6 %) | 84 ms (80–113) | 125 MB |
  | `full` | 336 | 204 | 2,729,669 (100 %) | 413 ms (382–449) | 125 MB |

  A tile is read once and reused by its neighbouring pairs (a 64 MiB decoded-tile cache), so a
  full run reads each tile once. Hashing streams the archive once before the checks (3–8 ms)
  and is not in the range-read columns. RSS is the whole Bun process across both modes. The
  map preview never runs seam QA; the inspector fetches the archive whole on an explicit
  **Check seams** (1,864 bytes for the defects fixture). Budgets bound the directory scan
  (250,000 addressed tiles sampled, 4,000,000 full) and the pairs (32 sampled, 20,000 full);
  beyond them a check is `inconclusive`. No archive larger than the regional one has been
  measured.

### Opt-in raw-tile persistence (#264)

Phase 1 of #264 (owner-approved split): `tilePersistence` keeps raw MVT bytes in
Cache Storage behind the first-party tileset reader. The contract is in
[Maps Tilesets](maps-tilesets.md#opt-in-tile-persistence-264).

- **Developed.** The public Map View opts in; the Maps engine page keeps Atlas
  tiles and shows status with a **Clear downloaded tiles** action
  ([control screenshot](evidence/tile-persistence-control.png), captured from a
  local Pages build on a revisit of the Liechtenstein Atlas). Rust remains the
  only scheduler and source-identity authority; no Rust code changed.
- **Correct.** `src/maps-tile-persistence.test.ts` (16 tests) covers the freshness
  policy, canonical keys, later-session reuse with byte identity, revisions,
  cancelled/rejected bytes, `no-store`, 304 revalidation, expiry without a
  reachable server, LRU eviction, unavailable/denied storage, refused quota,
  truncated and undecodable entries, concurrent reads, clearing and orphan
  removal. `e2e/maps-tile-persistence.spec.ts` (13 Chromium cases, both renderers
  for cold/reload/style) drives the real Map View against the committed MVT and
  PMTiles fixtures: opt-in default, cold then reload with zero tile requests and
  identical pixels and bytes, style change, unreachable host with stored versus
  uncached tiles, clear, source/revision/URL-refresh keys, ETag revalidation,
  `no-store`, expired-and-unreachable, malformed network bytes, corrupt stored
  bytes, a late response for an abandoned source, world copies/overzoom, denied
  storage, refused quota and eviction. `e2e-hosted/atlas-pages.spec.ts` adds an
  Atlas revisit and clear on the Pages build. Concurrent requests for one tile and
  truncated entries are covered by the unit tests only. Executed results are
  recorded in the owning PR.
- **Fast.** Not started. No HTTP-only versus persistent comparison has been
  measured, so no benefit over browser HTTP caching is claimed. The profiler
  scenarios and measured network/startup/storage evidence are phase 2 and keep
  #264 open.

### Mixed-layer Map View composition (#170)

`mixed-layer-journey-v1` profiles the public `flatRuntime="maps"` acceptance composition:
raster base, clusters, flow, polygon, points and anchored Map UI. See
[the evidence contract](engine-evidence.md#mixed-layer-journey-evidence-170).

**Fast verdict: passed** on the owner's gate for #170 (Q1a): the first comparable,
non-regressing parent-versus-candidate Moonlight comparison. See
[the comparison contract](engine-evidence.md#parent-comparison-the-170-and-172-fast-verdicts).

- **Revisions.** Candidate `27720cebcbf3951913b22ee30993d9888890690e`, the change that
  added the comparison. Parent `93cd9307a87455b098c75e06aafc5aab0a0d5b01`. Both WASM
  packages had SHA-256 `7c557cffdd065ff3b4b3ba5817d198ddca97656b8260695f07cacc9d9d1f0e03`.
- **Environment.** Chromium 156.0.8078.4, Playwright 1.64.1, Node 24.16.0, the pinned
  runtime-profiler `fd26af0` and Moonlight `b580327`, on Linux x64 (AMD Ryzen 7 5700X,
  WSL2). The backend was the Canvas fallback, because the pinned collector has no WebGPU flags.
- **Outcome.**
  - Browser evidence was `comparable`.
  - Round 1 (parent first) scored 100, and round 2 (candidate first) scored 91. Moonlight
    passed both against its minimum of 75, with 5 samples each.
  - The workload matched: same phases, viewport, backend and 9 observed picks.
- **Journey (median of 10 measured journeys per revision, parent → candidate).**

  | Phase | Duration | rAF interval p95 | Long tasks |
  | --- | ---: | ---: | ---: |
  | Camera | 1017 → 1018 ms | 16.8 → 16.7 ms | 0 → 0 |
  | Hover | 346 → 345 ms | 16.7 → 16.7 ms | 0 → 0 |
  | Select | 197 → 197 ms | 16.7 → 16.7 ms | 0 → 0 |
  | Unrelated commits | 114 → 114 ms | 16.7 → 16.7 ms | 0 → 0 |
  | Teardown | 373 → 389 ms | 16.8 → 33.3 ms | 0 → 0 |

  Pointer → interaction latency had a median of 10.4 ms on both. Whole-process journeys
  took 3.29–3.39 s on the parent and 3.35–3.61 s on the candidate. One further candidate
  sample in round 2 took 6.75 s. Moonlight's score absorbs that outlier, and it is why
  round 2 scored 91.
- **Limits.**
  - Timings from this one machine are advisory.
  - runtime-profiler stamps both bundles with the checkout it runs from (the candidate).
    The parent revision is recorded in `evaluation.json`.
  - A WebGPU trace and GPU, WASM-linear and total browser memory remain unavailable (#76).

The descriptive capture below predates the comparison.

Executed at `3aed78df2c2ab63625871798a73d000683779328` plus this change. WASM SHA-256 was
`9e742de90aeb7a5f859ede2fe500b3d726c61b070cbed708282aef31849421a8`. The run used Chromium
headless shell 158.0.8127.18, Playwright 1.65.0, Node 24.19.0 and the pinned
runtime-profiler at `6d2c92e`, on Linux x64 (AMD Ryzen 7 5700X, WSL2).

- **Invalidation counts.** The Chromium test passed 3/3 repeats on WebGPU and Canvas:
  - An idle page and five unrelated React commits did zero work.
  - Each hover change was exactly one overlay repaint: one WebGPU frame, or one Canvas
    clear. It made no frame plan, projection, aggregation, base redraw, retained write
    or upload.
  - A camera-only change made one projection batch (9 coordinates) and one aggregation
    query, with zero retained writes, evictions or released resources.

  Before the fixture's layer inputs were made identity-stable, each unrelated commit cost
  one overlay repaint and re-projected one to two coordinates. The inline `getFeatureId`
  callbacks and a fresh points array caused it. Map Layers re-prepare inputs whose
  identity changes, by design.
- **Journey profile (Canvas fallback; the pinned collector has no WebGPU flags).**

  | Phase | Work | rAF interval p95 | Long tasks |
  | --- | --- | ---: | ---: |
  | Camera | 94 frame plans, 35 projection batches (297 coordinates), 35 aggregation queries, 92 base and 35 overlay redraws | 16.8 ms | 0 |
  | Hover | 11 overlay redraws, nothing else | 16.7 ms | 0 |
  | Select | 9 overlay redraws, nothing else | 16.8 ms | 0 |
  | Unrelated commits (20) | none | 16.8 ms | 0 |
  | Teardown (3 cycles) | 3 runtimes and 3 aggregation indexes released, then rebuilt on remount | 50 ms | 0 |

  - **Pointer → interaction latency (9 picks):** median 16.1 ms, maximum 20.1 ms.
  - **Trace:** the profiler recorded 7 long tasks (949 ms total, longest 487 ms). They
    fall outside the journey phases: page load and the forced GCs for heap sampling.
  - **Measured crossings (≥ 100 µs):** frame plan 107 (25.7 ms total), aggregation query
    22 (4.5 ms) and projection batch 9 (0.9 ms).
  - **JS heap after GC:** 46.6 MB when ready and 47.5 MB after interaction. Across three
    unmounts it stayed at 47.4 to 47.5 MB, and it was 47.6 MB after remount.
  - **Unavailable:** GPU, WASM linear and total browser memory, and GPU completion time.

  Bundle manifest SHA-256:
  `8de3ff5b5312acf80a1a0835019ed06b82d45d818d9b7301c8adf0cd77367fa4`.

### Animated flyTo (#433)

`flyTo` on `flatRuntime="maps"` follows MapLibre's `flyTo` path. This is the owner's
"matching the MapLibre path" decision. The path is van Wijk & Nuij's zoom-out/zoom-back
curve with MapLibre's default curve (1.42), speed (1.2) and ease. The center takes the
short way across the antimeridian. The bearing takes the shortest arc. The pitch is
interpolated linearly.

`animate: false`, `durationMs: 0` and `prefers-reduced-motion` jump at once.
`maps-core::CameraFlight` owns the trajectory. `BoundedFlatRasterRuntime::fly_to` and
`advance_flight` own validation, constraints and supersession. The browser host only
schedules frames, one per animation frame.

Executed at `dc0611488ce03a405ba6480c8827fcc1ff38d5a2` plus this change. The machine was
Linux x64 (AMD Ryzen 7 5700X, WSL2), Playwright 1.62.1 Chromium, Node 24.16.0.

- **Rust (deterministic).** `camera_flight` tests reproduce five flights recorded from
  MapLibre GL JS 6.4.1's own `Camera.flyTo` with a frozen clock. Durations match within
  1e-6 ms, centers within 1e-7°, and zoom, bearing and pitch within 1e-9. The recorded flights
  cover:
  - an out-and-back flight;
  - a flight across the antimeridian with a bearing that crosses ±180°;
  - zoom in place;
  - rotation only (MapLibre's 500 ms `easeTo` fallback);
  - an explicit duration.

  Further tests check an independent transliteration at 19 midpoints, exact endpoints,
  nonfinite and invalid input and the zoom bounds. `bounded_runtime` tests cover the
  supersession of a flight by:
  - `set_camera_state`;
  - pan, zoom and rotate;
  - `fit_bounds`;
  - cancellation;
  - a successive flight.

  They also check that a flight survives a resize and that a rejected command leaves the
  running flight intact. Flights on `maxBounds` cameras stay inside the bounds and clamp to
  the maximum zoom. Rotated or pitched bounded flights fail closed. Pitched flights work on
  unbounded cameras.
- **Host integration** (`src/maps-camera-presentation.test.tsx`, real Map View with only the
  WASM and GPU boundary replaced). These tests check that:
  - each animation frame presents one Rust frame;
  - a layer paints against that frame and `onViewStateChange(…, "fly-to")` reports it;
  - the default duration passes through, while `animate: false` and `durationMs: 0` jump;
  - reduced motion jumps;
  - an invalid flight presents no motion and fires no callback;
  - a camera command, a successive `flyTo`, wheel or a pointer press stops the flight with
    no stale frame;
  - the flight survives a resize and a device-loss fallback to Canvas;
  - unmounting stops it;
  - a controlled Map View's echoes do not cancel it.
- **Real Rust/WASM browser** (`e2e/maps-flyto.spec.ts`, `@smoke`, WebGPU and Canvas,
  6/6 over three repeats run alone). For every presented frame, the test recovers the eased
  progress from the bearing. The center and zoom match the MapLibre oracle within 1e-6. The
  flight ends at the exact target at MapLibre's duration (2,551 ms) after the command, and
  frames follow the ease in time. After the flight, Berlin at the camera center is picked.
  `animate: false` presents one `fly-to` frame. A pointer press ends the flight with no later
  frame. After a resize and device-pixel-ratio change mid-flight, the flight still ends
  exactly on target, and the point there is picked. The dateline flight keeps
  |longitude| ≥ 171.76°.
- **Work counters (not a Fast verdict).** Over the 2,551 ms flight:

  | Backend | Presented flight frames | Base renders | Retained point preparations |
  | --- | ---: | ---: | ---: |
  | Canvas | 64–72 | 151–161 | 0 |
  | WebGPU (SwiftShader) | 8–11 | 45–101 | 0 |

  Map Layer data is not re-lowered per frame. Base renders exceed presented frames by about
  2.3× on Canvas and up to 9× on SwiftShader WebGPU. The extra renders come from raster
  fade-in renders and tile arrivals during the zoom-out. These are the counts at #443, before
  the Fast work below.

### Animated flyTo Fast evidence (#433)

`camera-transition-journey-v1` ([scenario](engine-scenarios.md#camera-transition-journey-v1),
[evidence contract](engine-evidence.md#camera-transition-journey-evidence-433),
[measurements](engine-performance.md#animated-camera-transitions-433-fast)) flies a controlled
public Map View over 2,000 points and 48 static polygons: out and back, across the
antimeridian, superseded by successive commands, interrupted by a pointer press, through a
resize, as instant jumps and unmounted mid-flight.

**Found and fixed.** Camera motion planned and rendered the base several times per animation
frame:

- each raster tile that arrived during a flight planned and rendered the whole base at once,
  so a zoom-out with many arrivals did up to 9 plans and renders in one frame;
- a fade-in re-render ran in the same frame as the flight's own render;
- a controlled Map View's echo of each camera frame submitted a second WebGPU frame although
  its retained Map Layer groups were unchanged.

During camera motion, tile arrivals are now planned by the camera's next frame, once for all
of them; a fade-in re-render skips a frame the camera renders; an unchanged retained redraw
renders nothing of its own (a camera at rest still presents an arrived tile at once)
(`src/maps-flight-frame-work.test.ts`, `src/maps-retained-points.test.tsx`,
`e2e/maps-camera-transition-journey.spec.ts` on WebGPU and Canvas).

**Measured** (runtime-profiler browser collector, Canvas fallback, same machine, the parent
`590566f` against this change; per completed flight, counted in the page from the command to
the flight's last frame):

| Flight | Parent: frames / plans / renders | This change (2 captures) |
| --- | --- | --- |
| Paris → Berlin (2.4 s) | 108 / 231 / 267 | 125–128 / same / same |
| Berlin → Paris (2.4 s) | 129 / 162 / 163 | 121–122 / same / same |
| Samoa → Paris (4.3 s) | 258 / 619 / 549 | 248–252 / same / same |
| Berlin, resized mid-flight | 120 / 170 / 197 | 124–138 / +1 / +1 |

The final captures ran on a host loaded by other work (load average about 9 on 8 cores), so
their frame timing (p95 16.8–33.4 ms, one long task) is not comparable with the parent's
(p95 33.4 ms in this capture, 100 ms with 24 long tasks in an earlier one). An earlier
capture of the same fix on a quieter host presented 142 frames per Paris ⇄ Berlin flight at
p95 16.8 ms with no long task. The work counts do not depend on load.
On SwiftShader WebGPU (the journey run directly, not through the collector) every completed
flight also planned and rendered once per frame: Paris ⇄ Berlin presented 65 and 64 frames,
where #443 recorded 8–11 frames per flight with 45–101 renders. Every interrupted flight
presented no frame after its interruption, every completed flight ended on its target, and
each `animate: false` jump presented one frame. JS heap after GC was 5.7 MB ready, 7.9 MB
after the journey and 5.2 MB after each of three mid-flight unmounts (growth under 0.1 MB
across them).

**Fast verdict: passed** on the owner's gate for #433 (2026-11-15): MapLibre's `flyTo` over the
same fixture, evaluated by Moonlight with the camera viability policy. See
[the comparison contract](engine-evidence.md#maplibre-comparison-the-433-fast-verdict).

- **Revision.** `eb69f798f3f98753170abb904dbfab3a379cc22d` against `maplibre-gl@6.21.0`. WASM
  SHA-256 `c6ebdcbeef3b0a6170e8551585d1e112415b9b359c9748c18426851bb1438288`.
- **Environment.** Playwright 1.64.1, Node 24.16.0, the pinned runtime-profiler `fd26af0` and
  Moonlight `b580327`, on Linux x64 with other builds running. Maps drew on the Canvas
  fallback and MapLibre on software WebGL2.
- **Outcome.** Browser evidence was `comparable` and the workload matched: every flight ended
  the same way on both sides. Round 1 (MapLibre first) scored 99 and round 2 (Maps first)
  scored 100, against a minimum of 75 with 5 samples each. Maps kept its work contract in
  every journey.
- **Flights (median of 10 measured journeys, MapLibre → Maps).** Flights from the same start
  take the same time, which independently checks the ported trajectory:

  | Flight | Duration | Presented frames | Longest gap |
  | --- | ---: | ---: | ---: |
  | Paris → Berlin | 2362 → 2368 ms | 73 → 123 | 67 → 50 ms |
  | Berlin → Paris | 2373 → 2372 ms | 51 → 120 | 100 → 50 ms |
  | Fiji → Samoa (1.2 s) | 1208 → 1214 ms | 43 → 73 | 67 → 17 ms |
  | Samoa → Paris | 4305 → 4285 ms | 132 → 250 | 100 → 33 ms |
  | Berlin, resized mid-flight | 2367 → 2363 ms | 69 → 133 | 100 → 50 ms |

  Flights resumed after an interruption are shorter on Maps, because a faster renderer
  reaches the 8-frame interruption earlier and has less distance to return. Whole-process
  journeys took 32.9–43.9 s on MapLibre and 23.4–27.0 s on Maps.
- **Limits.** This is a viability guard. Software WebGL against Canvas 2D says nothing about
  which is faster on a GPU; hardware timing stays with #343. GPU and WASM memory are
  unavailable. Screenshot and picking evidence while camera and features move together
  belongs to #432.

### Heat/scalar alignment evidence (#171 phase 3)

`e2e/maps-heat-alignment.spec.ts` (`@smoke`) renders `e2e/fixtures/heat-alignment.tsx` on
`flatRuntime="maps"` with the Rust/WASM runtime, once with the WebGPU base renderer and once
with the Canvas fallback. The fixture holds three Heat Layers with async rendering: a
stable-raster density (meter radius), a viewport-raster density (pixel radius) and a scalar
field with contours, masked by an L-shaped polygon with an off-center hole. A Point Layer marks
the density sources and a GeoJSON Layer draws the mask's exact polygon. Each layer draws in its
own color class, so the spec measures alignment from screenshots alone, not from the projection
code under test:

- each density peak (the centroid of surface pixels within 10% of the local maximum) must lie
  under 3 px from its marker's centroid;
- the masked field must cover the filled polygon's pixels with IoU above 0.9, hole included,
  and its centroid must lie under 3 px from the polygon's.

The journey measures the initial view, a pan with the pointer still held, after release, a
wheel zoom at an off-center anchor, bearing 35°, bearing −25° with pitch 40°, and a resize
from 960 × 540 to 760 × 640. Each step attaches the composite, vector-only and surfaces-only
screenshots and its measurements.

Measured on both backends (the values agree to 0.1 px): density peaks 0.06 to 1.7 px from their
markers, field IoU 0.971 to 0.975 and field centroid offsets 1.0 to 1.4 px. The remaining
offsets come from the rasters' own resolution: stable density samples are anchored grid
cells, and the mask clips the 96 × 96 field at grid-cell resolution.

**Found and fixed.** Under pitch, the stable density raster sat 9 and 14 px off its points.
Canvas maps an image affinely, and the fixed 8 × 8 triangle mesh was far too coarse for the
perspective across a stable raster's overscanned bounds.
`drawCanvasGeographicRaster` now splits each cell until the affine triangles agree with the
projection within 0.5 px, and it skips cells entirely off screen. Unpitched Mercator rasters
keep the 8 × 8 mesh (`src/canvas-geographic-raster.test.ts`).

**Observed, not changed here.** Faint seams follow the triangle edges, because each triangle's
clip is antialiased separately; pitched views have more triangles and so more seams. The
interpolated stable density shows its anchored sample cells as visible blocks. Neither moves
a surface relative to points or polygons.


### Heat/scalar Fast evidence (#171 phase 5)

`heat-scalar-journey-v1` mounts the canonical `heat-map-density-index-v1` density (10,000
weighted points) and `scalar-field-grid-v1` field (320 × 200 cells, masked with a hole,
with contours) in one `flatRuntime="maps"` Map View with a Point Layer and a GeoJSON polygon,
and measures every phase against a control lane without the Heat Layers
([evidence contract](engine-evidence.md#heatscalar-journey-evidence-171), [measurements](engine-performance.md#heatscalar-full-map-journey-171-phase-5)).
Two captures at `fa172da` on the Canvas fallback:

- **Within the frame budget, no long task:** pan (frame p95 16.7 ms, as the control lane),
  resize, six density seeks, six field refreshes, four ramp changes and superseded bursts.
  Wheel zoom re-rasterizes the stable density (p95 33 to 50 ms, no long task).
- **Input → presented surface:** p50 83 to 98 ms, p95 166 to 182 ms over 18 awaited commits.
- **Over budget:** bearing 35° with pitch 40°. Heat frames p50 133 ms and p95 217 ms against
  the control lane's 67 and 83 ms: about 2,100 clipped Canvas triangles per frame for two
  rasters. The control lane is over budget on this backend too.
- **Invalidation:** camera and resize phases rebuilt no index, grid, image or contours; data
  and style changes rebuilt only their dependents (asserted by the verifier and by
  `e2e/maps-heat-scalar-journey.spec.ts`).
- **Memory:** JS heap 9.2 MB ready, 13.1 MB after the journey, 6.4 to 6.5 MB across three
  unmounts; GPU and WASM memory are unavailable.

The per-axis raster mesh halved the triangles of unpitched frames. Rust authority was not
justified: no heat/scalar computation produced a long task, and the bottleneck is Canvas
pixel submission. No reference implementation runs the journey, so comparison is unavailable
and the Fast gate stays open.

### Heat/scalar GPU continuation (#171)

The owner-approved GPU presentation path uploads the existing density/field pixels and draws
one projected mesh per raster in the application painter-order pass. Canvas and GPU consume the
same adaptive mesh; heat/scalar calculations remain in TypeScript. Contours, optional points,
polygon masks and holes retain their existing semantics. The Canvas fallback remains active
when WebGPU is unavailable or the renderer fails.

`e2e/maps-heat-alignment.spec.ts` now explicitly requires the overlay itself to use the named
backend. Both GPU and Canvas pass the screenshot-derived alignment limits over pan, zoom,
bearing, pitch and resize. `e2e/maps-heat-scalar-journey.spec.ts` covers both backends and asserts
that the initial 10,000-point index is built once. Resolving the mount module before mounting
avoids the discarded initial preparation caused by the former shared lazy/Suspense boundary.
The WASM adapter test covers texture retention, replacement, removal and disposal.

The full GPU journey produced valid immutable evidence with all invalidation invariants
passing. It used **SwiftShader software WebGPU**, and ran alongside verification work, so the
frame times are descriptive, contended observations. They cannot establish hardware speed or
improvement over the earlier Canvas capture, which used another browser and collector.
Pitched p50/p95 were 66.7/233.3 ms (control 33.3/66.7 ms), with 100 long tasks; no Canvas
triangles were submitted. Initial texture uploads were two images / 2,303,920 RGBA bytes;
pan and resize uploaded no texture. See [the full measurements](engine-performance.md#heatscalar-gpu-presentation-171).

That capture did not close the Fast gate. The subsequent hardware investigation and fix below
supply the missing representative evidence.

### Heat/scalar hardware acceptance (#171)

The GPU presentation path still spent most pitched-frame CPU time making individual
Rust/WASM projection calls for the adaptive raster mesh. Batching the existing projector
by subdivision round removes those crossings while preserving the exact ordered mesh,
its 0.5 CSS-pixel error criterion, masks, holes, painter order and Canvas fallback.

On 2026-11-14, three interleaved baseline/candidate pairs ran the complete canonical journey
on the same RTX 3060 Ti / Ryzen 7 5700X host, after heavy workloads were paused. Order was
A1, B1, B2, A2, A3, B3. Runtime-profiler accepted all three pairs as comparable. Pitched
navigation p95 fell from 50.0–50.1 ms to 16.7–16.8 ms; all three candidate runs had zero
pitched long tasks, versus 14–16 in each baseline. Camera-independent artifact retention,
texture upload/release and source-change invariants passed in every candidate capture.

This completes the heat/scalar Developed → Correct → Fast feature acceptance on the named
hardware/workload, including the owner-approved GPU continuation. It does not promise
60 FPS for every operation: density raster replacement during wheel zoom still has a
49.9 ms p95, and superseded bursts/teardown have isolated longer intervals. JS heap is
measured; GPU memory, WASM linear memory and GPU completion time remain unavailable.
Moonlight browser performance policy remains unavailable; strict bundle comparability
and these measured feature results are not an automated Moonlight verdict.
See [interleaved measurements and provenance](engine-performance.md#batched-heat-raster-projection-171).


### Moving features Fast evidence (#172 phase E)

Work counters (`src/temporal-work.ts`, asserted in `src/temporal-work.test.tsx`) separate track
preparation, samples, emitted and changed features and Rust/WASM bridge bytes; the browser
runtime counters separate aggregation index rebuilds, frame plans, repaints, static-layer
writes and uploads. `temporal-playback-journey-v1` mounts the public `TemporalClusteredMap` on
`flatRuntime="maps"` with 2,000 moving tracks (24 keyframes each) over 48 static regions on one
shared Map-Scoped Timeline
([evidence contract](engine-evidence.md#temporal-playback-journey-evidence-172),
[measurements](engine-performance.md#moving-features-on-a-map-scoped-timeline-172-phase-e)).
Two captures at `11f30390` on the Canvas fallback:

- **Within the frame budget, no long task:** 180 frames of playback, 8 seeks, a 40-move
  slider scrub, panning while paused and while playing, 3 source replacements, 20 unrelated
  commits and 3 remounts (frame p95 16.7–16.8 ms throughout).
- **Work:** one sample per advanced time (0.34 ms of Rust per 2,000-track sample) and one
  aggregation index rebuild per sample; no preparation outside load, source replacement and
  remount; camera frames and unrelated commits neither prepare nor sample; no phase rewrote the
  static regions or re-uploaded tiles (asserted by the verifier and by
  `e2e/maps-temporal-playback-journey.spec.ts`).
- **Input → presented:** p50 30.0 ms, p95 30.3 ms over 11 awaited seeks and source
  replacements.
- **Memory:** JS heap 12.8 MB ready, 14.2 MB after the journey, 13.3 MB across three
  unmounts; GPU and WASM memory are unavailable.

**Found and fixed:** tracks re-prepared on every temporal runtime status change; a remount on a
shared clock sampled the clock's placeholder time before the kept time; and the Rust
aggregation index trapped on an empty point set, which any empty clustered Map Layer on the
Maps runtime could reach.

**Fast verdict: passed** on the owner's gate for #172 (Q2): a recorded Maps baseline, parent
versus candidate, evaluated by Moonlight. See
[the comparison contract](engine-evidence.md#parent-comparison-the-170-and-172-fast-verdicts).

- **Revisions.** Candidate `d04c464ca9ddbe5b8504ef4280ff7676d1f6a495`, the change that ran this
  journey through the comparison. Parent `ed7422f84dfd083d553da36ddde37d60bf31c7d7`. The candidate
  changes only evidence scripts, so both builds contain the same engine code: this records the
  regression baseline and is not evidence of a speed-up. Both WASM packages had SHA-256
  `c6ebdcbeef3b0a6170e8551585d1e112415b9b359c9748c18426851bb1438288`.
- **Environment.** Playwright 1.64.1, Node 24.16.0, the pinned runtime-profiler `fd26af0` and
  Moonlight `b580327`, on Linux x64. The backend was the Canvas fallback. Other builds ran on
  the machine at the same time.
- **Outcome.** Browser evidence was `comparable` and the workload matched. Round 1 (parent
  first) scored 96 and round 2 (candidate first) scored 100, against Moonlight's minimum of 75
  with 5 samples each. The candidate kept the work contract in every journey.
- **Journey (median of 10 measured journeys per revision, parent → candidate).**

  | Phase | Duration | rAF interval p95 | Long tasks |
  | --- | ---: | ---: | ---: |
  | Playback | 3894 → 3582 ms | 33.4 → 33.4 ms | 0.5 → 0 |
  | Seek | 894 → 894 ms | 16.7 → 16.8 ms | 0 → 0 |
  | Scrub | 1511 → 1504 ms | 16.8 → 16.8 ms | 0 → 0 |
  | Pan, paused | 715 → 716 ms | 16.8 → 16.8 ms | 0 → 0 |
  | Pan, playing | 1775 → 1661 ms | 33.3 → 25.1 ms | 0 → 0 |
  | Source replacement | 393 → 393 ms | 16.7 → 16.7 ms | 0 → 0 |
  | Unrelated commits | 763 → 763 ms | 16.8 → 16.8 ms | 0 → 0 |
  | Teardown | 545 → 557 ms | 16.7 → 16.8 ms | 0 → 0 |

  Input → presented had a median p50 of 29.5 ms on both. Whole-process journeys took
  11.0–20.7 s on the parent and 11.7–22.3 s on the candidate. Playback and panning while
  playing missed frames on both sides, unlike the two captures above on a quieter machine.
- **Not measured.** WebGPU timing, larger track counts, and temporal cluster/heat composition
  (phase D) as a workload of its own. Moving-camera screenshots and picking belong to #432 and
  #433.

### Content-pinned Atlas tileset on Pages (#270)

**Developed** and **Correct** were delivered earlier: #362 published the pinned
Liechtenstein archives with source selection, attribution and fail-closed coverage on
the first-party Pages Map View, #371 fixed the zoom-out overflow, and
`e2e-hosted/atlas-pages.spec.ts` covers them on the hosted build.

**Fast** now has its matched evidence path,
[`maps-atlas-tileset-v1`](engine-evidence.md#atlas-tileset-journey-evidence-270):
MapLibre GL 6.16 + `pmtiles` 4.5 against the first-party Map View over the same
archives, interleaved, evaluated by Moonlight with the owner-approved viability policy
(≥ 5 samples, complete candidate execution, runtime score ≥ 75). Every Pages deploy
build runs it and publishes the outcome at `/maps/evidence/atlas-tileset-runtime.json`.
The Fast gate counts as measured only from such a published deploy-build run.

**Fast: measured, passed under the approved viability policy.** The first published
deploy-build run is Pages run
[43664634489](https://github.com/moritzbrantner/maps/actions/runs/43664634489) at
`55b012a762c1e4feb956e286c6ca78db61931481` (clean tree), generated
2026-11-15T02:34:15Z. It ran on the GitHub-hosted runner with WASM SHA-256
`b0f80af15e950dd88322f73490efb44a66b6164919316212679cd9c2333f3e88`, Chromium headless
shell 156.0.8078.4, Playwright 1.64.1, Node 26.13.1 and environment fingerprint
`e5ba94d298ce782821911286f126d01dde191c60c0be410bc02f443ccf2e0147`. The reference was
`maplibre-gl@6.17.0 + pmtiles@4.5.0`, the candidate the first-party Map View on Canvas2D.
Both read the same archives (`sha256:a1741ca6…` and `sha256:286216ea…`), so
`sameWorkload` is true. Ten measured journeys per side over two rounds:

- **Moonlight:** `passed`. Both rounds (reference first, then candidate first) scored
  99 against the minimum of 75 with complete candidate execution. The browser bundles
  are `comparable`. This is the viability guard the owner approved on 2026-11-08, not
  a claim that Maps is faster than MapLibre.
- **Journey medians (reference → candidate), advisory shared-runner timings:** first
  useful map 830 → 468 ms; warm revisit 106 → 20 ms; source A → B ready 279 → 120 ms;
  source B → A ready 233 → **503 ms**.
- **Transfer:** the candidate made 89 range requests for 1,750,372 bytes and the reference
  made 57 for 1,517,785 bytes. Neither side re-read the archive on the warm revisit. The
  candidate's return to source A made no request.
- **Renderer main thread (one trace each):** candidate 1,568 ms of top-level tasks with
  three long tasks (longest 494 ms). Reference 359 ms with one long task (72 ms).
- **Memory:** driver-process RSS medians were 110,686 KiB (reference) and 113,932 KiB
  (candidate). This excludes Chromium. The candidate retained 85 tiles with
  91,640,111 RGBA + MVT lower-bound bytes. GPU-buffer bytes are unavailable because
  the backend was Canvas2D.
- **Unavailable:** browser heap and GPU memory (#76), Rust decode and bucket-rebuild
  timings (decodes are counted, not timed), frame time during camera motion, and the
  WebGPU backend.

The deploy run confirms what the local capture below showed. The candidate is slower
to return to source A, transfers more data and blocks the main thread longer. These
are observations to act on, not regressions against an earlier Maps revision.

The earlier local capture below is advisory and is not the deploy-build run. Executed at
`2ca24c67519b50247ff38b96905c0e03bb2c72aa` (clean tree), WASM SHA-256
`3ab3375046534cab14a2e5b4dc9c2875814a4e2287b3ec0aa539bcede83bb2c6`, Chromium headless
shell 158.0.8127.18, Playwright 1.65.0, Node 24.19.0, runtime-profiler `6d2c92e` and
Moonlight `b580327`, on Linux x64 (WSL2). Ten measured journeys per side over two
rounds:

- **Moonlight:** passed both rounds with runtime score 99 and 99; browser bundles
  `comparable`. The score rates driver-process wall time (median 2,653 ms reference,
  2,543 ms candidate in round 1) and driver RSS (median 106,956 KiB reference,
  109,752 KiB candidate). The wall time includes Chromium launch and the RSS excludes
  Chromium, so the score cannot rank the renderers.
- **Journey medians (reference → candidate):** first useful map 612 → 361 ms; warm
  revisit 136 → 24 ms; source A → B ready 234 → 101 ms; source B → A ready
  200 → **440 ms**.
- **Transfer:** the candidate made 89 range requests for 1,750,372 bytes, the reference
  57 for 1,517,785 bytes. Every response was HTTP 206. Neither side re-read the archive
  on the warm revisit; the candidate's return to source A made no request and reused
  76 retained resources.
- **Renderer main thread (one trace each):** candidate 1,214 ms of top-level tasks
  with one 371 ms long task; reference 318 ms and no long task. MapLibre decodes in
  workers, the candidate on the main thread.
- **Candidate work and memory:** 85 Rust decodes; 85 retained tiles, 91,640,111
  RGBA + MVT lower-bound bytes. The backend was Canvas2D, so there are no GPU buffers.
- **Unavailable:** browser heap and GPU memory (#76), Rust decode and bucket-build
  timings, frame time during camera motion, and the WebGPU backend.

The slower return to source A, the larger transfer and the main-thread long task are
observations to act on, not regressions against an earlier Maps revision. `evaluation.json`
SHA-256 of this capture:
`9120ee97c1a9995e0f421b59309fbfb647f760385a3aa74cb15e96969e776a9a`.

### WASM capability modules (#305)

Owner decision (2026-11-08, option A): split the WASM runtime by capability, with the
acceptance criterion re-baselined against current main instead of the obsolete #284 sizes.
The module contract and measurements are in [Performance](performance.md#wasm-capability-modules-305).

- **Developed.** `bun run build:wasm` builds the WebGPU-free `maps_wasm_core`
  (`@moritzbrantner/maps/wasm/core`) next to the unchanged full `maps_wasm`. Every runtime
  loader names its capability; only the WebGPU base renderer needs the full module, and it is
  not fetched without `navigator.gpu`. The `#343` release profile is unchanged, so no
  rendering speed is traded for size.
- **Correct.** The core module's exports equal the full module's minus
  `createWgpuBaseMapRenderer`/`MapsWgpuBaseMapRenderer`, from the same `maps-core` code; every
  Rust export added since the decision (`MapsTemporalPointIndex`, `diffMvtTiles`,
  `tileLngLatBounds`, `checkMvtSeam`) is core. `src/aggregation-wasm.test.ts` covers module
  resolution through the real dynamic-import boundary (core-only loading, renderer
  preference, sharing a loading renderer module, the single-module string configuration).
  `e2e/maps-wasm-loading.spec.ts` drives the engine page in Chromium: Canvas2D fetches only
  the core module, WebGPU only the full module. `verify:wasm-package` checks the same with the
  package self-references in a clean packed Vite consumer. Tileset QA runs on the core module.
- **Fast (transfer).** On `cbe2188` a Canvas2D or data-only first Map View fetches
  876,066 B / 329,229 B gzip of WASM instead of 1,657,910 B / 627,906 B gzip (−47.6% gzip).
  The WebGPU path is byte-identical (SHA-256 of the full module before and after:
  `9b11c5b236e8ae7c7688c4bf9117aa650e4527759b50413c18e93d08fbaa5143`). Instantiation and
  first-frame timings were not profiled; only transfer is claimed.

## First-party interaction modes and measurement (#174 phase A)

`BeeLineMeasurementLayer` now mounts through the public first-party Map View.
Maps owns interaction priority (editing before measurement before navigation),
primary-pointer ownership, capture release and Rust project/unproject; the Canvas
measurement adapter only draws and picks lines/labels. Existing bee-line distance,
midpoint and formatting contracts remain shared with the MapLibre reference path.
No transform implementation or unpublished #173 code is introduced.

The controlled mixed-layer example composes heat, points, a flow and a polygon
with a consumer-owned measurement array and save action. The focused browser
journey in `e2e/maps-measurement.spec.ts` covers 35° bearing on both WebGPU and
Canvas2D, live drafts, create/save/select, Escape, pointer cancellation, unexpected
capture loss, tilt cancellation and reset, and restored map panning. Focused public
integration tests cover mode priority and controlled callback behavior. This is
partial Correct evidence; full GeoJSON editing, exact inputs, wider real-client
coverage and representative Fast evidence remain phases B–E. No complete feature
or performance verdict is claimed.
