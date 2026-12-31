import { createRequire } from "node:module";

const installedMapLibre = createRequire(import.meta.url)("maplibre-gl/package.json") as {
  version: string;
};

/** The label the benchmark lab builds from MapLibre's own `getVersion()`. */
export const MAPLIBRE_LABEL = "MapLibre GL " + installedMapLibre.version;
