# Contributing

## Prerequisites

- The latest stable Bun. `package.json` declares no `packageManager` (owner decision 2026-11-23); the committed `bun.lock` with `bun install --frozen-lockfile` keeps installs reproducible.
- Node/npm available for `npm pack`.
- Stable Rust with `clippy`, `rustfmt`, and the `wasm32-unknown-unknown`
  target when changing Maps-owned Rust computation. `rust-toolchain.toml`
  selects the `stable` channel.
- `wasm-bindgen-cli` `0.2.130` when building or verifying the distributable
  Maps WASM artifact. On Linux, `bash scripts/install-wasm-bindgen-ci.sh`
  installs the checksum-verified precompiled CLI that CI uses; elsewhere use
  `cargo install wasm-bindgen-cli --version 0.2.130 --locked`.
- Node 24, matching CI.
- Playwright Chromium installed with
  `bunx playwright install --with-deps chromium` when running browser or packed
  WASM package tests locally.

## Local Setup

```sh
bun install
bun run dev
```

## Fast Validation

```sh
bun run verify:fast
```

`verify:fast` deliberately remains TypeScript/package focused and does not
silently install Rust tooling.

Pull requests expose one required `merge-ready` check. It waits for fast and
Rust validation, plus full browser and dependency checks when their existing
path scopes apply. Documentation-only changes keep fast and Rust validation;
browser and dependency jobs may skip. Package and runtime-evidence jobs remain
manual. Failed, cancelled, missing or unexpectedly skipped required jobs block
merging.

## Rust Validation

Changes under `crates/`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, or
the direct Maps WASM boundary must also run:

```sh
bun run verify:rust
```

The committed `Cargo.lock` is part of the deterministic repository contract.
Rust validation uses `--locked` and must fail rather than silently changing the
dependency graph. Maps may reuse lower-level geo/Moenarch crates when they
remove duplicate primitive correctness logic, but map-domain behavior remains
owned by this repository and must not be routed through `2d-lab` or a new
generic visualization layer.

## Distributable WASM Validation

The installed npm package owns its browser WASM artifact. Build and test the
actual packed artifact with:

```sh
bun run verify:wasm-package
```

This runs the normal package build, compiles `maps-wasm` from the locked Rust
graph, generates version-matched browser glue with the pinned wasm-bindgen CLI,
then installs the tarball into a temporary Vite consumer and initializes the
persistent Rust point index in Chromium. Normal `bun run build` stays JS-only;
`bun run build:package` is the package/release build that also emits
`dist/wasm/`. The WASM build also refreshes the ignored `public/wasm/`
assets consumed by the demo and browser evidence, so rebuilding Rust cannot
leave those consumers on an older local artifact.

## Agent TDD Harness

Agents should follow `AGENTS.md`: one behavior test, one minimal implementation,
then the same test back to green before continuing.

Useful red/green commands:

```sh
bun run test:tdd:run -- src/example.test.ts
bun run test:tdd:related -- src/example.ts
bun run test:tdd -- src/example.test.ts
bun run verify:agent
```

Run browser smoke tests for Map View, Map UI, MapLibre, interaction, or demo
changes:

```sh
bun run test:browser:smoke
```

## Release Validation

```sh
bun run verify:release
```

## API Changes

Public export changes must be intentional. Update the API snapshot with:

```sh
node scripts/verify-api-surface.mjs --update
```

Document stable API removals or replacements in `CHANGELOG.md` and the
relevant docs.

## Browser Snapshots

Run:

```sh
bun run test:browser
```

Update snapshots only when visual changes are intentional:

```sh
bun run test:browser:update
```

Review screenshot diffs before committing.

Every browser suite starts its own server and never reuses a running one:
`bun run test:browser` on port 5181, the hosted Pages suite on 5182 and
`bun run oracle` on 5191. Set `MAPS_TEST_PORT` to another port from 1 to 65535
when a default is taken, for example by a second checkout.

## Model-Based Map View Journeys

`e2e-hosted/engine-state-model.ts` is the single expected-state model for the
first-party Map View on Pages. Paths generated from it run against a real Pages
build, so build the artifact first, the way `pages.yml` does, then run the
targeted command:

```sh
bun run build:wasm
rm -rf public/wasm && mkdir -p public/wasm
cp dist/wasm/maps_wasm.js dist/wasm/maps_wasm_bg.wasm public/wasm/
VITE_MAPS_WASM_SHOWCASE=1 bunx --bun vite build --base /maps/
bun run test:browser:state-paths
```

The run lists per-state and per-edge pass, fail and untested results for desktop
and touch input plus the unmodeled branches, and writes the same report to
`test-results-hosted/engine-state-coverage.json`. Failures retain screenshots and
traces. Set `MAPS_STATE_PATH_TIER=full` to add the generator's simple paths. The
mandatory Pages check runs only the small `PULL_REQUEST_PATHS` subset.

## Benchmark Baselines

Run:

```sh
bun run verify:benchmarks
```

Update baselines only when the regression or improvement is understood:

```sh
bun run ./scripts/verify-engine-kernel-budgets.mjs --update-baseline
```

Benchmark verification has warning thresholds and hard failure budgets. Warnings
do not fail by default; set `MAPS_BENCHMARK_WARN_AS_ERROR=1` when you want a
stricter local or scheduled run.

## Bundle And Package Budgets

Run:

```sh
bun run verify:package-size
bun run analyze:bundles
```

Update `bundle-baseline.json` only for intentional changes. Explain size
increases in PR descriptions. Bundle analysis keys hashed chunks by entrypoint
owner group and rank, so deltas should remain useful when emitted chunk
filenames change.

## Stylesheets

`bun run build:styles` generates both `styles.css` and `styles.full.css`.
`styles.css` is the slim default without Tailwind preflight/global reset;
`styles.full.css` is the compatibility export that preserves the legacy reset.

## Release Flow

Update `CHANGELOG.md`, ensure `bun run verify:release` passes, and publish via
the existing tag or workflow process.
