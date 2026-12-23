#!/usr/bin/env node
// Process target of the compared browser journeys: one Chromium launch and one run of the
// named journey module over the prebuilt MAPS_JOURNEY_SITE, so runtime-profiler's process
// collector samples the same work as its browser collector.
//
//   bun ./scripts/run-browser-journey.mjs ./scripts/profile-mixed-layer-journey.ts

import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const [modulePath] = process.argv.slice(2);
if (!modulePath) throw new Error("usage: run-browser-journey.mjs <journey module>");
if (!process.env.MAPS_JOURNEY_SITE) {
  throw new Error("MAPS_JOURNEY_SITE must name a prebuilt site; process samples never build");
}
const { run } = await import(pathToFileURL(path.resolve(modulePath)).href);
const browser = await chromium.launch({ timeout: 10_000 });
try {
  // The fixed viewport of runtime-profiler's browser collector.
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const { backend, implementation, scenarioId } = await run({ page });
  process.stdout.write(`${JSON.stringify({ scenarioId, implementation, backend })}\n`);
} finally {
  await browser.close();
}
