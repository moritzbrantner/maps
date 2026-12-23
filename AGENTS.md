# Agent guide

Maps is a React map library with its own Rust/WASM map engine. Use the vocabulary in
[`CONTEXT.md`](CONTEXT.md) for tests and public names.

## Read before you change

| Change | Owner of the rules |
| --- | --- |
| Product or viewer behavior with consequences for users | [Maps Decision Atlas](docs/DECISION-ATLAS.md) |
| Camera, projection, tiles, sources, rendering, vector tiles, styles, cartography, evidence infrastructure | [Engine roadmap](docs/engine-roadmap.md) and [ADR 0006](docs/adr/0006-build-first-party-rust-wasm-map-engine.md) |
| A new subsystem or helper layer, 3D math, assets, anything another repository may already own | The seam check in [ADR 0007](docs/adr/0007-compose-shared-lower-level-foundations.md) |
| Scenarios, profiling, benchmark claims | [Scenarios](docs/engine-scenarios.md) and [evidence](docs/engine-evidence.md) |
| A first-party engine feature | [Completion protocol](docs/feature-completion.md): `Developed → Correct → Fast`, in that order |
| Browser runtime, React lifecycle, native layer invalidation | [Browser runtime ownership](docs/browser-runtime-ownership.md) |

## Where things go

- `crates/maps-core`: map semantics in Rust. Camera, projection, tile scheduling and cache policy,
  vector tiles, style evaluation, label placement. Geographic state stays `f64`.
- `crates/maps-wasm`: transport to JavaScript and the wgpu pixel backend. It holds no map semantics.
- `src/`: browser host, React components and data helpers. React owns composition and lifecycle,
  never per-frame geographic computation. `src/entries/` holds the public entry points;
  `@moritzbrantner/maps/core` stays data-only and server-safe.
- `demo/`, `demo-reference/`: Pages showcase and acceptance pages. Not part of the package.
- `e2e/`: browser suite against the dev server. `e2e-hosted/`: suite against a Pages build.
  `oracle/`: pixel and input comparison with MapLibre.
- `scripts/`: builds, budgets and evidence capture.

## Boundaries

- One semantic authority per concern. Rust decides map-domain results; Canvas and WebGPU only turn
  them into pixels and picks. The wgpu backend may own its device, pipelines, textures, picking and
  recovery, but must not become a general renderer, a scene engine or a second camera.
- MapLibre and Leaflet are reference and fallback implementations at explicit edges. Authority moves
  only with representative parity evidence, and the replaced path is removed with it.
- Classify new shared work with ADR 0007's seam check first. Do not add a Maps-local general `Vec3`,
  `Mat4`, perspective camera, scene graph or transform hierarchy; extend `3d-lab` for math that is
  really 3D, and keep flat-map camera and render planning here. Shared `f32` primitives are allowed
  only after Maps has rebased into a local frame.
- `geo-analysis` owns generic geometry, `asset-tooling` generated assets and their provenance.
  `2d-lab` is a source of findings, never a runtime contract or an owner of map semantics.
- `runtime-profiler` captures evidence and Moonlight judges it. Missing or incomparable evidence is
  inconclusive, never green.
- Historical datasets, scholarly claims, narration and translations belong to consuming applications
  such as `interactive-videos`. Demo history data stays illustrative and post-1816, as
  [ADR 0005](docs/adr/0005-use-illustrative-history-demo-data.md) decides.
- In the Decision Atlas, only Decisions and Questions carry meaning, and they express intent, not
  completed work. Keep IDs, answers and supersessions. Record a new owner-approved `/steer` answer in
  a reviewable Atlas PR, reconcile its implementation issues, and never merge intent silently.

## How to work

- Start each behavior or invariant with the narrowest failing test or evidence, make it pass within
  the ownership boundaries, and refactor only while green.
- Finish a subsystem outcome that is useful by itself; one green helper is not a stopping point. Small
  PRs are fine for review, chains of unused scaffolding are not. Do not write a batch of unrelated
  failing tests first.
- Test through public exports, rendered components, documented helpers or stable engine contracts. Do
  not mock internal collaborators to observe implementation details.
- Snapshot changes are intentional: review the visual diff, then run `bun run test:browser:update`.
- Public exports, types, CSS and WASM exports are consumed by other repositories at pinned commits.
  Change them deliberately, together with `api-surface.json` and `CHANGELOG.md`.

## Commands

| When | Command |
| --- | --- |
| One test file, or tests related to a source file | `bun run test:tdd:run -- src/x.test.ts`, `bun run test:tdd:related -- src/x.ts` |
| Before handing work back | `bun run verify:agent` |
| Rust or WASM changes | `bun run verify:rust` |
| Map View rendering, Map UI, MapLibre, pointer input, demo | `bun run build:wasm`, then `bun run test:browser:smoke` |
| Release-facing changes | `bun run verify:fast` |

Browser suites start their own server on a fixed port; `MAPS_TEST_PORT` moves it. Setup, budgets,
baselines and the release flow are in [`CONTRIBUTING.md`](CONTRIBUTING.md).
