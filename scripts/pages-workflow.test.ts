import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(resolve(root, ".github/workflows/pages.yml"), "utf8");

test("PR preview and deployment builds cannot exchange Pages artifacts", () => {
  assert.match(workflow, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  assert.match(
    workflow,
    /artifact_key: \$\{\{ github\.event_name == 'pull_request' && 'maps-engine-pages-pr-v2' \|\| 'maps-engine-pages-publish-v2' \}\}/,
  );
  assert.match(workflow, /reuse_across_runs: true/);
  assert.match(workflow, /prebuilt_artifact_key: \$\{\{ needs\.build-example\.outputs\.artifact_key \}\}/);
});

test("PR previews preserve CI oracle authority and do not rerun publication measurements", () => {
  const setup = workflow.split("      setup_command: |\n")[1]?.split("      build_command: |\n")[0];
  const build = workflow.split("      build_command: |\n")[1]?.split("      artifact_paths: dist\n")[0];
  assert.ok(setup);
  assert.ok(build);

  assert.match(setup, /if \[ "\$GITHUB_EVENT_NAME" != "pull_request" \]; then\n\s+python3 -m venv/);
  assert.match(
    build,
    /if \[ "\$GITHUB_EVENT_NAME" != "pull_request" \]; then\n\s+oracle_run=[^\n]+\n\s+if \[ -n "\$oracle_run" \][^;]+; then\n[^\n]+\n\s+elif ! CI=1 ORACLE_PYTHON=/,
  );
  assert.match(build, /bun run oracle -- --out dist\/oracle/);
  assert.match(build, /if \[ "\$GITHUB_EVENT_NAME" != "pull_request" \] && CI=1 node scripts\/benchmark-interactions\.mjs/);
  assert.match(build, /node scripts\/build-benchmark-history\.mjs --run=/);
  assert.match(build, /PR preview: retaining published main benchmark history/);
  // The Atlas tileset evaluation (#270) is a publication measurement with its pinned evaluator.
  assert.match(setup, /pip" install[^\n]+\n(?:\s+#[^\n]*\n)*\s+cargo install [^\n]+moonlight-runtime-profile/);
  assert.match(
    build,
    /if \[ "\$GITHUB_EVENT_NAME" != "pull_request" \]; then\n\s+if ! RUNTIME_PROFILER_BIN=[^\n]+\n\s+MOONLIGHT_RUNTIME_PROFILE_BIN=[^\n]+\n[^\n]+\n\s+bun run verify:engine-atlas-tileset-evidence -- --report dist\/evidence\/atlas-tileset-runtime\.json/,
  );

  const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /name: MapLibre oracle/);
  assert.match(ci, /bun run oracle -- --no-timing --out oracle-report/);
});

test("a deployment reuses the oracle report of the run CI's skip on main trusts", () => {
  const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  // CI records each validated tree; `find` takes the run from that record, on the same runner image.
  const lookup = /passed-before@[0-9a-f]{40} # main\n\s+with:\n\s+mode: /.source;
  assert.match(ci, new RegExp(`${lookup}tree\\n`));
  assert.match(workflow, new RegExp(`${lookup}find\\n\\s+workflow: \\.github/workflows/ci\\.yml\\n`));
  const image = (source: string, job: string) =>
    source.split(`\n  ${job}:\n`)[1]?.match(/runs-on: (\S+)/)?.[1];
  assert.ok(image(ci, "changes"));
  assert.equal(image(workflow, "oracle-run"), image(ci, "changes"));
  // The names and the lifetime the Pages build and its docs rely on.
  assert.match(ci, /name: oracle-report-\$\{\{ matrix\.shard \}\}\n\s+path: oracle-report\n[^\n]+\n\s+retention-days: 7/);
  assert.match(workflow, /--pattern "oracle-report-\*"/);
  // A preview skips the lookup; the jobs after it must still run, and only after a good build.
  assert.match(workflow, /needs: oracle-run\n(?:\s+#[^\n]*\n)*\s+if: \$\{\{ !cancelled\(\) \}\}/);
  assert.equal(workflow.match(/needs\.build-example\.result == 'success'/g)?.length, 2);
  assert.match(workflow, /needs\.verify-hosted-example\.result == 'success'/);
});

test("the Chromium the setup installs is the one runtime-profiler journeys launch", () => {
  // `bunx playwright install` runs node_modules/.bin/playwright, which is @playwright/test's
  // CLI, while runtime-profiler's driver loads the consumer's `playwright` package. Different
  // versions pin different Chromium revisions, and the journey cannot launch at all (#270).
  const setup = workflow.split("      setup_command: |\n")[1]?.split("      build_command: |\n")[0];
  assert.match(setup ?? "", /bunx playwright install --with-deps chromium/);
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const versions = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.ok(versions.playwright, "runtime-profiler journeys need the `playwright` package");
  assert.equal(versions.playwright, versions["@playwright/test"]);
});

test("every same-origin evidence source names a file the Pages build produces", () => {
  const config = JSON.parse(readFileSync(resolve(root, "pages.config.json"), "utf8")) as {
    evidenceSources: Array<{ id: string; url: string }>;
    project: { basePath: string };
  };
  const build = workflow.split("      build_command: |\n")[1]?.split("      artifact_paths: dist\n")[0];
  assert.ok(build);

  const sameOrigin = config.evidenceSources.filter((source) => source.url.startsWith("/"));
  assert.ok(sameOrigin.length > 0);
  for (const source of sameOrigin) {
    assert.ok(
      source.url.startsWith(config.project.basePath),
      `${source.id} is outside the Pages base path`,
    );
    const file = source.url.slice(config.project.basePath.length);
    assert.ok(
      build.includes(`dist/${file}`) || build.includes(`public/${file}`),
      `${source.id} advertises ${source.url}, which the Pages build never produces`,
    );
  }
});
