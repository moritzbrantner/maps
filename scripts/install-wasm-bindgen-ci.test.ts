import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const installerPath = resolve(root, "scripts/install-wasm-bindgen-ci.sh");

test("verified CLI bootstrap is valid Bash", () => {
  execFileSync("bash", ["-n", installerPath], { stdio: "pipe" });
});

test("verified CLI pins one release and a SHA-256 digest per supported host", () => {
  const installer = read("scripts/install-wasm-bindgen-ci.sh");
  assert.match(installer, /^version=\d+\.\d+\.\d+$/m);
  const pinned = [...installer.matchAll(/^\s+target=(\S+)\n\s+digest=([a-f0-9]{64})$/gm)]
    .map((match) => match[1]);

  assert.deepEqual(
    pinned,
    ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"],
    "expected x86_64 and aarch64 pinned digests",
  );
  assert.match(installer, /sha256sum --check --status/);
  assert.match(installer, /export PATH="\$install_dir:\$PATH"/);
  assert.match(installer, /printf '%s\\n' "\$install_dir" >> "\$GITHUB_PATH"/);
});

test("all WASM producer workflows use verified precompiled tooling", () => {
  for (const path of [
    ".github/workflows/pages.yml",
    ".github/workflows/ci.yml",
  ]) {
    const workflow = read(path);
    assert.match(workflow, /(?:bash|source) scripts\/install-wasm-bindgen-ci\.sh/, path);
    assert.doesNotMatch(workflow, /cargo install wasm-bindgen-cli/, path);
  }

  // Browser suites consume the shared producer rather than setting up another compiler.
  const ci = read(".github/workflows/ci.yml");
  const producer = ci.split("  build-package:\n")[1]?.split("  wasm-package-validation:\n")[0];
  const browser = ci.split("  browser-validation:\n")[1]?.split("  dependency-audit:\n")[0];
  assert.ok(producer);
  assert.ok(browser);
  assert.match(producer, /bash scripts\/install-wasm-bindgen-ci\.sh/);
  assert.match(producer, /bun run build:package/);
  assert.match(browser, /- build-package/);
  assert.match(browser, /prebuilt_source_sha: \$\{\{ needs\.build-package\.outputs\.source_sha \}\}/);
  assert.match(browser, /prebuilt_artifact_digest:/);
  assert.match(browser, /prebuilt_identity_digest:/);
  assert.doesNotMatch(browser, /build:wasm|build:package|rustup|install-wasm-bindgen/);
});

test("parallel Git installation remains required and independent of prepared artifacts", () => {
  const ci = read(".github/workflows/ci.yml");
  const gitInstall = ci.split("  git-install-validation:\n")[1]?.split("  build-package:\n")[0];
  const summary = ci.split("  merge-ready:\n")[1];
  assert.ok(gitInstall);
  assert.ok(summary);
  assert.match(gitInstall, /bash scripts\/install-wasm-bindgen-ci\.sh/);
  assert.match(gitInstall, /bun run verify:git-install/);
  assert.doesNotMatch(gitInstall, /prebuilt_|consume-build-artifact|target\n/);
  assert.match(summary, /- git-install-validation/);
  assert.match(summary, /"git-install-validation"/);
});


test("browser consumers stage the source-built timeline and use frozen editor distributions", () => {
  const ci = read(".github/workflows/ci.yml");
  const producer = ci.split("  build-package:\n")[1]?.split("  wasm-package-validation:\n")[0];
  assert.ok(producer);
  assert.match(producer, /ci-browser-dependencies\/timeline-editor/);
  assert.doesNotMatch(ci, /ci-browser-dependencies\/(ui|editor-core)/);
  for (const [job, next] of [
    ["browser-smoke", "runtime-evidence"],
    ["browser-validation", "oracle"],
    ["oracle", "tileset-qa"],
  ]) {
    const consumer = ci.split(`  ${job}:\n`)[1]?.split(`  ${next}:\n`)[0];
    assert.ok(consumer);
    assert.match(consumer, /bun install --frozen-lockfile --ignore-scripts/);
    const prefix = job === "oracle" ? "" : "prebuilt_";
    for (const digest of ["artifact_digest", "identity_digest"]) {
      assert.ok(consumer.includes(`${prefix}${digest}: \${{ needs.build-package.outputs.${digest} }}`));
    }
    assert.match(consumer, /bun scripts\/verify-editor-distribution.ts/);
    assert.ok(consumer.includes(".artifacts/maps-browser-package/ci-browser-dependencies/timeline-editor"));
  }
});
