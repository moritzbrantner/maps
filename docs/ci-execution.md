# Maps CI execution

The CI caller preserves the repository's validation commands and required
`merge-ready` check. It changes where work executes:

- Rust format, Clippy, native tests and the WASM-target check run in the Rust
  Validation job, provisioned conventionally: the Rust toolchain action
  (matching `rust-toolchain.toml`), `setup-bun` with the latest stable Bun,
  `setup-node` 24 and the checksum-verified wasm-bindgen installer.
- Clean Git-source acceptance runs independently with the same provisioning.
  Its real install, frozen reinstall, stale-stylesheet rebuild and installed-WASM
  runtime proof remain unchanged. This job never consumes a prepared Maps
  artifact. Its only Actions cache contains downloaded Cargo registry/Git inputs,
  keyed by the lockfile and toolchain/environment declarations, not `target` or
  a prepared Maps dependency. The outer checkout acquires dependencies without
  redundant Git lifecycle builds: the verifier only needs source MapLibre CSS
  there. The separate clean consumer still runs every real prepare lifecycle.
- Source-related PR/main changes and manual dispatches invoke the existing
  verified build-artifact producer. The producer builds WASM and prepares the locked
  Timeline Editor source once. Manual dispatch also builds the full Maps package
  for its package/evidence tiers. Each artifact shape has a distinct semantic key.
- The artifact includes `public/wasm` and Timeline Editor's `dist` tree.
  Browser consumers install frozen dependencies with `--ignore-scripts`, verify
  the producer receipt, source, artifact digest and identity digest, then stage
  those outputs. UI and Editor Core ship built files in their locked commits.
  The smoke, full browser and oracle jobs import those files and check that
  Timeline Editor and Maps resolve the same copy of each package.
  There is no persistent prepared Maps cache, and this reuse never enters the
  independent Git-install acceptance job.
- Full Chromium validation uses two native complementary `--grep` /
  `--grep-invert` selections. The `demo` group lists its spec files in
  `.github/workflows/ci.yml`; new and unrecognized files automatically enter the
  complement, `engine`, so the two together are the whole suite. Balanced on
  2026-12-25 from CI's test times: 538s listed, 539s in the complement (before,
  341s and 736s). These are explicit workload groups, not a duration scheduler;
  equal future runtime is not guaranteed. Each runner keeps one software-GPU
  worker. No test selection/expectation is removed.
- The MapLibre oracle runs as two shards of every second scenario
  (`bun run oracle -- --with-canvas --shard K/2`). Each scenario's MapLibre
  reference and noise floor are rendered once and gate both the wgpu and the
  Canvas2D lane, which do not affect them; two runs, one per lane, rendered them
  twice.
- Browser groups and smoke use distinct concurrency groups and failure-artifact
  names. One cannot cancel another or overwrite its evidence. A failed group
  does not prevent the other from running, and the matrix result remains
  required by `merge-ready`.
- A push to `main` runs nothing again when a pull request already validated the
  same tree. `passed-before` from `reusable-workflows` does this: `merge-ready`
  stores a marker for the tree once every required job of the pull request
  succeeded, and the push looks for it and checks that this run ended green. A
  branch behind `main` tests another tree and stores none; the ruleset requires
  up-to-date branches, so every ordinary merge has one. Without a marker (they
  are kept for 7 days), on a re-run, and when GitHub's API does not answer, the
  push is validated in full.
- A Pages deployment uses the same lookup and publishes that run's oracle report
  (`oracle/publish-ci-report.ts` joins the two shards) instead of rendering it
  again, which took about 20 of its 33 to 45 minutes. The page names the run and
  says that it has no frame times: CI checks images and interaction only. The
  report artifacts are kept for 7 days. A deployment after that, one whose pull
  request did not run the oracle, or one that cannot fetch or join the reports
  renders the report as before, with the software renderer's advisory frame
  times.
- New commits cancel superseded runs of the same PR. Main/manual runs are not
  cancelled by this policy. No unrelated PR's run is cancelled.

The ordinary event policy remains intact: full browser validation is
path-conditional; smoke, packed-package, WASM-package and runtime-evidence jobs
remain manual-dispatch tiers. Git installation and Rust checks remain required
on every CI run. The ruleset requires `merge-ready`, so matrix display names do
not retire a required check.

Bun package-cache restores are disabled in these CI roles. In the first hosted
candidate they took 10–20s per job, followed by 49–54s of Git lifecycle builds
that the cache did not avoid. A clean dependency-only acquisition with an empty
cache and `--ignore-scripts` took 2.99s locally. That local observation is not a
hosted speedup claim; the candidate's actual cold hosted jobs remain the test.
Exact validated producer artifact reuse remains enabled.

## Measurement boundary

Same-product parent [main CI run 40378190126](https://github.com/moritzbrantner/maps/actions/runs/40378190126)
at `4fd0ebf` ran the unchanged 98-case Chromium suite. Its combined Rust/Git
job took 8m59s, full browser validation 14m50s (11m57s in tests), and Fast
Validation 2m25s. CI completed 15m08s after creation; summed executing-job time
was 26m24s.

A nearby baseline [CI run 40395272400](https://github.com/moritzbrantner/maps/actions/runs/40395272400)
at source `d782c8e` spent 9m01s in the combined Rust/Git-install job and 9m33s in
full browser validation (7m19s in its test command). Fast validation took 2m02s.
This source has additional source-switch tests and is not the same product head.
The Rust log attributes approximately 115s + 112s to two real consumer installs,
then a further prepare rebuild; its first release WASM compile itself took 38s.
These are shared-runner observations, not stable benchmark thresholds.

The first candidate [run 40400192854](https://github.com/moritzbrantner/maps/actions/runs/40400192854)
at `78bdc10` passed all 98 browser cases, Rust, Git installation, Fast and audit
checks, but was not accepted as the optimization result. It took 13m03s after
creation and 30m58s summed executing-job time, versus 15m08s / 26m24s on the
parent. Its extra workflow-change audit accounts for 1m20s; even excluding that,
29m38s remained higher than the parent's runner time. Equal 49-case contiguous
shards took 8.2m and 4.1m of testing, exposing workload skew. The second iteration
addresses that observed skew and redundant dependency builds; the first green
run does not justify a cost-reduction claim.

Hosted job/step timestamps establish execution time and runner-minutes; workflow
creation-to-start and dependency-ready-to-job-start record queue delay
separately. Runner-minutes are not interchangeable with critical-path latency.
The PR records the final executed comparison, including raw and audit-normalized
cost. This CI timing comparison is not a Maps runtime-profiler/Moonlight verdict.

## Provisioning

Conventional Ubuntu provisioning and a prebuilt agent image are compared by the
manual `Maps Provisioning Comparison` workflow. The locked Nix shell was retired
on 2026-11-11; see
[provisioning-comparison.md](provisioning-comparison.md) for method, results,
rollback and the current recommendation.
