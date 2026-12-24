import { createRoot } from "react-dom/client";
import "@moritzbrantner/ui/atlas/styles.css";
import "@moritzbrantner/ui/component-sources.css";
import "../styles.css";
import "./engine.css";
import { EnginePage } from "./EnginePage";
import { EngineUnavailable } from "./EngineUnavailable";
import { loadHostedMapsWasm } from "./maps-wasm-bootstrap";

// `?view=inspector` shows the renderer inspector (#167) on the same engine page entry.
const view = new URLSearchParams(location.search).get("view");
const inspector = view === "inspector";
if (
  (inspector || view === "geographic-transition") &&
  new URLSearchParams(location.search).get("gpu") === "off"
) {
  // Same capability probe the browser runtime uses: forces the Canvas2D backend.
  Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => undefined });
}

// `index.html` already shows the loading text; the first render replaces it.
const root = createRoot(document.getElementById("root")!);

async function bootstrap() {
  await loadHostedMapsWasm();
  if (inspector) {
    await import("./engine/engine-inspector.css");
    const { EngineInspector } = await import("./engine/EngineInspector");
    root.render(<EngineInspector />);
    return;
  }
  if (view === "benchmark") {
    const { EngineBenchmarkFixture } = await import("./engine/EngineBenchmarkFixture");
    root.render(<EngineBenchmarkFixture />);
    return;
  }
  if (view === "geographic-transition") {
    const { MapsGeometryTransitionAcceptance } = await import("./MapsGeometryTransitionAcceptance");
    root.render(<MapsGeometryTransitionAcceptance />);
    return;
  }
  root.render(<EnginePage />);
}

bootstrap().catch((error: unknown) => {
  root.render(<EngineUnavailable error={error} />);
});
