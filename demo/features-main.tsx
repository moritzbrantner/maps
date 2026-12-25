import { createRoot } from "react-dom/client";
import "@moritzbrantner/ui/atlas/styles.css";
import "@moritzbrantner/ui/component-sources.css";
import "../styles.css";
import "./engine.css";
import "./features/features.css";
import { EngineUnavailable } from "./EngineUnavailable";
import { FeaturesPage } from "./features/FeaturesPage";
import { loadHostedMapsWasm } from "./maps-wasm-bootstrap";

// `features/index.html` already shows the loading text; the first render replaces it.
const root = createRoot(document.getElementById("root")!);

loadHostedMapsWasm()
  .then(() => root.render(<FeaturesPage />))
  .catch((error: unknown) => {
    root.render(<EngineUnavailable error={error} />);
  });
