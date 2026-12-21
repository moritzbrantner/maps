#!/usr/bin/env node
// Process target of `maps-mixed-layer-journey-v1`: one Chromium launch and one mixed-layer
// journey over the prebuilt MAPS_MIXED_LAYER_SITE, so runtime-profiler's process collector
// samples the same work as its browser collector.

import { chromium } from "@playwright/test";
import { MIXED_LAYER_VIEWPORT, run } from "./profile-mixed-layer-journey.ts";

if (!process.env.MAPS_MIXED_LAYER_SITE) {
  throw new Error("MAPS_MIXED_LAYER_SITE must name a prebuilt site; process samples never build");
}
const browser = await chromium.launch({ timeout: 10_000 });
try {
  const page = await browser.newPage({ viewport: MIXED_LAYER_VIEWPORT });
  const observation = await run({ page });
  process.stdout.write(
    `${JSON.stringify({
      scenarioId: observation.scenarioId,
      implementation: observation.implementation,
      backend: observation.backend,
    })}\n`,
  );
} finally {
  await browser.close();
}
