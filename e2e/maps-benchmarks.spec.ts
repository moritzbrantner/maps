import { expect, test } from "@playwright/test";

import { MAPLIBRE_LABEL } from "./helpers/maplibre-label";

test("benchmark lab compares explicit renderers without turning local timing into evidence @smoke", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("https://unpkg.com/**", (route) => route.abort());

  await page.goto("/benchmarks/?e2e=1");

  await expect(page.getByRole("heading", { name: "Renderer benchmark lab" })).toBeVisible();
  await expect(page.getByLabel("Benchmark point count")).toHaveValue("400");
  await expect(page.getByLabel("Benchmark camera steps")).toHaveValue("4");
  await expect(page.getByTestId("benchmark-result-maps")).toContainText("Maps engine");
  await expect(page.getByTestId("benchmark-result-canvas2d")).toContainText(
    "Canvas2D reference",
  );
  await expect(page.getByTestId("benchmark-result-leaflet")).toContainText("Leaflet 1.9.4");
  await expect(page.getByTestId("benchmark-result-maplibre")).toContainText(MAPLIBRE_LABEL);
  await expect(
    page.getByText("These timings are local-session diagnostics only.", { exact: false }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Run Canvas2D reference" }).click();
  const canvasResult = page.getByTestId("benchmark-result-canvas2d");
  await expect(canvasResult).toContainText("Complete · pixel-only Canvas2D");
  await expect(canvasResult).toContainText("ms");
  await expect(page.getByLabel("Canvas2D benchmark preview")).toBeVisible();

  const maplibreResult = page.getByTestId("benchmark-result-maplibre");
  await expect(maplibreResult).toContainText("Ready · " + MAPLIBRE_LABEL);
  await page.getByRole("button", { name: "Run " + MAPLIBRE_LABEL }).click();
  await expect(maplibreResult).toContainText("Complete · " + MAPLIBRE_LABEL);
  await expect(maplibreResult).toContainText("ms");

  await expect(page.getByTestId("benchmark-result-leaflet")).toContainText("Unavailable", {
    timeout: 10_000,
  });
  expect(pageErrors).toEqual([]);
});

test("benchmark lab reports no MapLibre times when MapLibre cannot draw the points", async ({
  page,
}) => {
  await page.route("https://unpkg.com/**", (route) => route.abort());
  // Vite serves two things under this name: the module that exports the worker's URL (`&url`),
  // which the page needs, and the worker script itself, which MapLibre must not get here.
  await page.route(/maplibre-gl-worker/, (route) =>
    new URL(route.request().url()).searchParams.has("url") ? route.continue() : route.abort(),
  );

  await page.goto("/benchmarks/?e2e=1");

  const maplibreResult = page.getByTestId("benchmark-result-maplibre");
  await expect(maplibreResult).toContainText("Unavailable · Worker failed to load");

  await page.getByRole("button", { name: "Run " + MAPLIBRE_LABEL }).click();
  await expect(maplibreResult).toContainText("Unavailable · Worker failed to load");
  await expect(maplibreResult).not.toContainText("Complete");
  // p50 stays empty: no times for a map without points.
  await expect(maplibreResult.locator("td").nth(2)).toHaveText("—");
  await expect(page.getByLabel("MapLibre benchmark preview")).toBeVisible();
});
