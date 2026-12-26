/**
 * Writes the report Pages publishes at /oracle/ from the shard reports a pull request's CI run
 * uploaded, instead of rendering every scenario again (.github/workflows/pages.yml).
 *
 * ```text
 * node oracle/publish-ci-report.ts --reports DIR --run-url URL --commit SHA --out DIR
 * ```
 *
 * `--reports` holds one directory per shard. Exits with an error, having written nothing, unless
 * the shards passed and together hold every scenario of this checkout.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { mergeShardReports, renderReport, type Report } from "./report.ts";
import { scenarios } from "./scenarios.ts";

const text = { type: "string" } as const;
const { values } = parseArgs({
  options: { commit: text, out: text, reports: text, "run-url": text },
});
const { commit, out, reports, "run-url": runUrl } = values;
if (!commit || !out || !reports || !runUrl) {
  throw new Error("--reports, --run-url, --commit and --out are required");
}

const shards = readdirSync(reports).map((name) => path.join(reports, name));
const report = mergeShardReports(
  shards.map((shard) => JSON.parse(readFileSync(path.join(shard, "report.json"), "utf8")) as Report),
  scenarios.map((scenario) => scenario.name),
);
report.source = { publishedCommit: commit, runUrl };

// The Canvas2D lane's report (DIR/canvas) stays in the CI artifact, as before.
const images = new Map(
  shards.flatMap((shard) =>
    readdirSync(shard)
      .filter((file) => file.endsWith(".png"))
      .map((file) => [file, path.join(shard, file)] as const),
  ),
);
for (const { files, name } of report.scenarios) {
  for (const file of [files.flip, files.maplibre, files.maps]) {
    if (file && !images.has(file)) throw new Error(`${name}: ${file} is missing`);
  }
}

mkdirSync(out, { recursive: true });
for (const [file, source] of images) copyFileSync(source, path.join(out, file));
writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(path.join(out, "index.html"), renderReport(report));
console.log(`report of ${runUrl}: ${path.join(out, "index.html")}`);
