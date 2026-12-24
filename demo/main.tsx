import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The UI component utilities share the `utilities` layer with the workbench's own, so they load
// first; Maps' stylesheet declares the layer order before both.
import "../styles.css";
import "@moritzbrantner/ui/component-sources.css";
import "@moritzbrantner/ui/atlas/styles.css";
import "./styles.css";
import "./showcase.css";
import "./showcase-stage.css";
import "./project-links.css";

import {
  configureMapsAggregationRuntime,
  initializeMapsAggregationWasm,
} from "../src/aggregation-runtime";
import { configureMapsWasmPackage } from "../src/aggregation-wasm";
import { App } from "./App";
import { MapsClusterRaceAcceptance } from "./MapsClusterRaceAcceptance";
import { MapsMeasurementRuntimeAcceptance } from "./MapsMeasurementRuntimeAcceptance";
import { MapsOrientedRuntimeAcceptance } from "./MapsOrientedRuntimeAcceptance";
import { MapsFlyToAcceptance } from "./MapsFlyToAcceptance";
import { MapsRuntimeAcceptance } from "./MapsRuntimeAcceptance";
import { MapsTemporalCompositionAcceptance } from "./MapsTemporalCompositionAcceptance";
import { MapsTemporalRuntimeAcceptance } from "./MapsTemporalRuntimeAcceptance";
import { MapsHistoricalRuntimeAcceptance } from "./MapsHistoricalRuntimeAcceptance";
import {
  markRustRuntimeLoaded,
  markRustRuntimeLoading,
  markRustRuntimeUnavailable,
  recordRustAggregationDiagnostic,
} from "./rust-runtime-status";
import { MapsHistoryRuntimeAcceptance } from "./MapsHistoryRuntimeAcceptance";
import { ShowcaseShell } from "./ShowcaseShell";

const queryClient = new QueryClient();

void bootstrap();

async function bootstrap() {
  if (new URLSearchParams(window.location.search).get("acceptance") === "maps-cluster-race") {
    // #212: mount before the aggregation runtime is ready; the Map View starts loading it.
    configureHostedRustRuntimePackage();
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <MapsClusterRaceAcceptance />
      </StrictMode>,
    );
    return;
  }

  await initializeHostedRustRuntime();

  if (isBenchmarksPath(window.location.pathname)) {
    const { BenchmarksPage } = await import("./BenchmarksPage");
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <BenchmarksPage />
        </QueryClientProvider>
      </StrictMode>,
    );
    return;
  }

  const acceptanceMode = new URLSearchParams(window.location.search).get("acceptance");
  let content = <App />;

  if (acceptanceMode === "maps-runtime") {
    content = <MapsRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-runtime-constrained") {
    content = <MapsRuntimeAcceptance maxZoom={8} />;
  } else if (acceptanceMode === "maps-runtime-sequences") {
    content = <MapsRuntimeAcceptance sequences />;
  } else if (acceptanceMode === "maps-runtime-sequences-uncontrolled") {
    content = <MapsRuntimeAcceptance cameraOwner="uncontrolled" sequences />;
  } else if (acceptanceMode === "maps-runtime-background") {
    content = <MapsRuntimeAcceptance background="opaque" />;
  } else if (acceptanceMode === "maps-runtime-background-translucent") {
    content = <MapsRuntimeAcceptance background="translucent" />;
  } else if (acceptanceMode === "maps-runtime-wgpu-strokes") {
    content = <MapsRuntimeAcceptance includePolygon={false} />;
  } else if (acceptanceMode === "maps-runtime-raster-fetch") {
    content = (
      <MapsRuntimeAcceptance
        includePolygon={false}
        rasterTileUrl="https://tiles.example.test/{z}/{x}/{y}.png"
      />
    );
  } else if (acceptanceMode === "maps-runtime-temporal") {
    content = <MapsTemporalRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-runtime-temporal-composition") {
    content = <MapsTemporalCompositionAcceptance />;
  } else if (acceptanceMode === "maps-runtime-historical") {
    content = <MapsHistoricalRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-measurement") {
    content = <MapsMeasurementRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-runtime-history") {
    content = <MapsHistoryRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-runtime-oriented") {
    content = <MapsOrientedRuntimeAcceptance />;
  } else if (acceptanceMode === "maps-runtime-flyto") {
    content = <MapsFlyToAcceptance />;
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ShowcaseShell>{content}</ShowcaseShell>
      </QueryClientProvider>
    </StrictMode>,
  );
}

async function initializeHostedRustRuntime() {
  if (import.meta.env.VITE_MAPS_WASM_SHOWCASE !== "1") {
    return;
  }

  markRustRuntimeLoading();

  const moduleUrl = new URL(`${import.meta.env.BASE_URL}wasm/maps_wasm.js`, window.location.origin)
    .href;
  configureMapsWasmPackage(moduleUrl);

  const initialized = await initializeMapsAggregationWasm({
    onDiagnostic: recordRustAggregationDiagnostic,
    wasmPackage: moduleUrl,
  });

  if (initialized) {
    markRustRuntimeLoaded();
    return;
  }

  markRustRuntimeUnavailable(
    "Rust/WASM could not initialize; the deterministic control path remains active.",
  );
}

function configureHostedRustRuntimePackage() {
  if (import.meta.env.VITE_MAPS_WASM_SHOWCASE !== "1") {
    return;
  }
  const moduleUrl = new URL(`${import.meta.env.BASE_URL}wasm/maps_wasm.js`, window.location.origin)
    .href;
  configureMapsWasmPackage(moduleUrl);
  // #214: `aggregationWasm=missing` makes only the aggregation runtime fail to load, so the
  // explicit unclustered fallback is exercised while the rest of the hosted runtime works.
  const aggregationPackage =
    new URLSearchParams(window.location.search).get("aggregationWasm") === "missing"
      ? new URL(`${import.meta.env.BASE_URL}wasm/missing-aggregation.js`, window.location.origin)
          .href
      : moduleUrl;
  configureMapsAggregationRuntime({ wasmPackage: aggregationPackage });
}

function isBenchmarksPath(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  return segments.at(-1) === "benchmarks";
}
