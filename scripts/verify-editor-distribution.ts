import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

// Run from the installing project. Timeline Editor can still be unbuilt here.
const root = process.cwd();
const timeline = realpathSync(join(root, "node_modules/@moritzbrantner/timeline-editor"));

for (const entry of ["@moenarch/editor-core/history", "@moritzbrantner/ui"]) {
  const file = Bun.resolveSync(entry, root);
  assert.equal(Bun.resolveSync(entry, timeline), file, `Nested copy of ${entry}`);
  const manifest = await Bun.file(join(dirname(file), "..", "package.json")).json();
  assert.equal(manifest.scripts?.prepare, undefined, `${entry} requires a source build`);
  await import(file);
}
