/**
 * Oracle fixture page: `oracle/index.html?scenario=<name>&runtime=maplibre|maps`.
 * Renders one named scenario through the public `MapView` seam and exposes `window.__oracle`
 * for the runner (readiness, picked ids, camera, frame timing). Both runtimes receive the
 * same style, tiles, camera and data; nothing here is runtime-specific except readiness.
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import {
  ClusterLayer,
  FlowLayer,
  GeoJsonLayer,
  type GeoJsonLayerStyle,
  MapView,
  PointLayer,
  type AggregatedMapFeature,
  type MapPoint,
  type MapsTileset,
  type MapsTilesetLayers,
  type MapSurfaceController,
  type MapViewState,
  type RasterMapStyle,
} from "../src";
import { configureMapsWasmPackage } from "../src/aggregation-wasm";
import { getShortbreadClassStyle } from "../src/maps-tileset-style";
import type { MapsVectorBasemapStyleClass } from "../src/vector-basemap";
import "../styles.css";
import alpineForeland from "./data/alpine-foreland.json";
import {
  DEAD_SEA_SCROLLS,
  findScenario,
  TILE_ORIGIN,
  type FrameTiming,
  type LngLat,
  type Scenario,
} from "./scenarios.ts";
import type { FrameAttribution } from "./timing-evidence.ts";
import { LAND_BOUNDS, VECTOR_MAX_ZOOM } from "./vector-constants.ts";

configureMapsWasmPackage("/wasm/maps_wasm.js");

type Runtime = "maplibre" | "maps";
type PickEvent = { kind: "hover" | "select"; layer: string; id: string | null; source: string };
type InputEvent = {
  kind: string;
  x: number;
  y: number;
  timeMs: number;
  deltaY: number | null;
};

type OracleApi = {
  controller: MapSurfaceController | null;
  events: PickEvent[];
  /** Captured DOM inputs, ordered independently of asynchronous pick callbacks. */
  inputs: InputEvent[];
  maplibre: {
    loaded(): boolean;
    areTilesLoaded(): boolean;
    isMoving(): boolean;
    project(at: LngLat): { x: number; y: number };
  } | null;
  runtime: Runtime;
  scenario: Scenario;
  frameTimes(timing: FrameTiming): Promise<{
    batchMeansMs: number[];
    attribution: FrameAttribution | null;
  }>;
  viewState(): MapViewState | null;
};

declare global {
  interface Window {
    __oracle: OracleApi;
  }
}

const params = new URLSearchParams(location.search);
const scenario = findScenario(params.get("scenario") ?? "");
const runtime: Runtime = params.get("runtime") === "maps" ? "maps" : "maplibre";

const oracle: OracleApi = {
  controller: null,
  events: [],
  inputs: [],
  maplibre: null,
  runtime,
  scenario,
  frameTimes,
  viewState: () => oracle.controller?.getViewState() ?? null,
};
window.__oracle = oracle;

// Capture-phase observation does not alter the events delivered to either map runtime.
// Failed parity reports can then distinguish an input/timing race from an actual pick error.
for (const kind of ["pointermove", "pointerdown", "pointerup", "click", "wheel"]) {
  document.addEventListener(
    kind,
    (event) => {
      if (!(event.target instanceof Element) || !event.target.closest("#map")) return;
      const pointer = event as PointerEvent | WheelEvent;
      oracle.inputs.push({
        deltaY: event instanceof WheelEvent ? event.deltaY : null,
        kind,
        timeMs: performance.now(),
        x: pointer.clientX,
        y: pointer.clientY,
      });
    },
    true,
  );
}

/** The alpine line collection, built once on first use. */
const alpineLineCache: { collection: ReturnType<typeof buildAlpineLines> | null } = { collection: null };

const rasterSource = (pattern: string) => ({
  maxzoom: 19,
  tileSize: 256,
  tiles: [`${TILE_ORIGIN}/${pattern}/{z}/{x}/{y}.png`],
  type: "raster",
});

/** Exactly one raster source/layer: the one style form both runtimes accept. */
const rasterStyle = (pattern: string) => ({
  layers: [{ id: "oracle-raster", source: "oracle", type: "raster" }],
  sources: { oracle: rasterSource(pattern) },
  version: 8,
});

/** The Maps Tileset for `vector` scenarios (tiles from `oracle/vector-tiles.ts`). */
const tileset = {
  attribution: "Natural Earth",
  bounds: [...LAND_BOUNDS],
  dataRevision: "natural-earth-10m-alpine-foreland-v1",
  format: "mvt",
  license: "Public domain (Natural Earth)",
  maxZoom: VECTOR_MAX_ZOOM,
  minZoom: 0,
  projection: "web-mercator",
  provenance: "oracle/clip-natural-earth.mjs extract, cut by geojson-vt and encoded by vt-pbf",
  scheme: "xyz",
  schema: {
    id: "shortbread",
    sourceLayers: ["land", "water_polygons", "water_lines", "streets", "boundaries"],
    version: "1.0",
  },
  sourceId: "oracle-alpine-foreland",
  tileSize: 512,
  transport: { kind: "xyz", urlTemplate: `${TILE_ORIGIN}/vector/{z}/{x}/{y}.mvt` },
  version: 1,
} satisfies MapsTileset;

/**
 * The Maps Shortbread class palette (`getShortbreadClassStyle`, the same table `tileset`
 * renders with) as a data-driven MapLibre style: fills by `kind`, outlines and lines by
 * source layer, in the Maps paint order.
 */
function vectorStyle() {
  const fill = (styleClass: MapsVectorBasemapStyleClass) => getShortbreadClassStyle(styleClass);
  const line = (id: string, sourceLayer: string, styleClass: MapsVectorBasemapStyleClass) => {
    const style = getShortbreadClassStyle(styleClass) as { color: string; opacity: number; width: number };
    return {
      id,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": style.color, "line-opacity": style.opacity, "line-width": style.width },
      source: "oracle-vector",
      "source-layer": sourceLayer,
      type: "line",
    };
  };
  const byKind = (property: "color" | "opacity", kind: string, special: MapsVectorBasemapStyleClass, base: MapsVectorBasemapStyleClass) => [
    "match",
    ["get", "kind"],
    kind,
    fill(special)[property],
    fill(base)[property],
  ];
  return {
    glyphs: GLYPHS_URL,
    layers: [
      { id: "background", paint: { "background-color": "#f9f4ee" }, type: "background" },
      {
        id: "land",
        paint: { "fill-color": byKind("color", "forest", "land-forest", "land"), "fill-opacity": byKind("opacity", "forest", "land-forest", "land") },
        source: "oracle-vector",
        "source-layer": "land",
        type: "fill",
      },
      {
        id: "water",
        paint: { "fill-color": byKind("color", "glacier", "water-glacier", "water"), "fill-opacity": byKind("opacity", "glacier", "water-glacier", "water") },
        source: "oracle-vector",
        "source-layer": "water_polygons",
        type: "fill",
      },
      line("water-outline", "water_polygons", "water-line"),
      line("water-lines", "water_lines", "water-line"),
      line("streets", "streets", "street"),
      line("boundaries", "boundaries", "boundary"),
    ] as Array<Record<string, unknown>>,
    sources: {
      "oracle-vector": {
        maxzoom: VECTOR_MAX_ZOOM,
        minzoom: 0,
        tileSize: 512,
        tiles: [tileset.transport.urlTemplate],
        type: "vector",
      },
    } as Record<string, unknown>,
    version: 8,
  };
}

/**
 * The `symbols` style layers (#321): MapLibre draws them in its style, Maps over its Tileset
 * (`tilesetLayers`). The very same layer objects reach both runtimes.
 */
const SYMBOL_LAYERS: Array<Record<string, unknown>> = [
  {
    id: "place-dots",
    paint: { "circle-color": "#1f2937", "circle-radius": ["interpolate", ["linear"], ["get", "rank"], 2, 5, 8, 3] },
    source: "oracle-vector",
    "source-layer": "places",
    type: "circle",
  },
  {
    id: "place-labels",
    layout: {
      "text-anchor": "left",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0.6, 0],
      "text-size": ["interpolate", ["linear"], ["get", "rank"], 2, 20, 8, 13],
    },
    paint: { "text-color": "#111827", "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    id: "lake-labels",
    filter: ["==", ["get", "kind"], "lake"],
    layout: { "text-field": ["get", "name"], "text-font": ["NotoSans-Regular"], "text-size": 14 },
    paint: { "text-color": "#1e3a8a", "text-halo-color": "#e0f2fe", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
];
const GLYPHS_URL = `${TILE_ORIGIN}/glyphs/{fontstack}/{range}.pbf`;
/**
 * The `tileset-lines` style layers (#322): MapLibre `line` layers with caps, joins and dashes
 * over the Tileset's Shortbread source layers, the same objects on both runtimes.
 */
const LINE_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "motorway"],
    id: "motorway-casing",
    layout: { "line-cap": "square", "line-join": "bevel" },
    paint: { "line-color": "#c2410c", "line-width": 5 },
    source: "oracle-vector",
    "source-layer": "streets",
    type: "line",
  },
  {
    filter: ["==", ["get", "kind"], "primary"],
    id: "primary-dashes",
    layout: { "line-cap": "butt", "line-join": "miter" },
    paint: { "line-color": "#ea580c", "line-dasharray": [3, 1.5], "line-width": 3 },
    source: "oracle-vector",
    "source-layer": "streets",
    type: "line",
  },
  {
    id: "river-dots",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#1d4ed8", "line-dasharray": [0.5, 2], "line-opacity": 0.9, "line-width": 4 },
    source: "oracle-vector",
    "source-layer": "water_lines",
    type: "line",
  },
  {
    filter: ["==", ["get", "admin_level"], 2],
    id: "border-dash-dot",
    paint: { "line-color": "#7e22ce", "line-dasharray": [4, 2, 1, 2], "line-width": 2.5 },
    source: "oracle-vector",
    "source-layer": "boundaries",
    type: "line",
  },
];
/**
 * The `fill-pattern` style layer (#323): the sprite's hatch over glacier polygons, the same
 * object on both runtimes; both read the sprite from the style's `sprite`.
 */
const FILL_PATTERN_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "glacier"],
    id: "glacier-hatch",
    paint: { "fill-pattern": "hatch" },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "fill",
  },
];
/**
 * The `line-pattern` style layers (#349): the sprite's `track` along primary roads, and borders
 * whose data-driven pattern picks the `hatch` for national borders and the `track` otherwise,
 * the same objects on both runtimes; both read the sprite from the style's `sprite`.
 */
const LINE_PATTERN_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "primary"],
    id: "primary-track",
    layout: { "line-cap": "butt", "line-join": "miter" },
    paint: { "line-pattern": "track", "line-width": 6 },
    source: "oracle-vector",
    "source-layer": "streets",
    type: "line",
  },
  {
    id: "border-patterns",
    layout: { "line-join": "round" },
    paint: {
      "line-opacity": 0.8,
      "line-pattern": ["match", ["get", "admin_level"], 2, "hatch", "track"],
      "line-width": 5,
    },
    source: "oracle-vector",
    "source-layer": "boundaries",
    type: "line",
  },
];
/**
 * The `symbol-icons` style layers (#346): sprite icons with and without text. Towns pair a
 * crisp `NEAREST`-sampled square with an optional label below it; capitals an SDF star
 * (`icon-color`, halo, data-driven `icon-size`) with a label to its right; lakes a pixel
 * ratio 2 disc above their label, with asymmetric `icon-padding`.
 */
const ICON_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-icons",
    layout: {
      "icon-anchor": "bottom",
      "icon-image": "lake",
      "icon-offset": [0, -1],
      "icon-padding": [1, 4],
      "text-anchor": "top",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-size": 12,
    },
    paint: { "text-color": "#1e3a8a", "text-halo-color": "#e0f2fe", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "city"],
    id: "town-icons",
    layout: {
      "icon-image": "town",
      "text-anchor": "top",
      "text-field": "{name}",
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0, 0.6],
      "text-optional": true,
      "text-size": 14,
    },
    paint: { "text-color": "#111827", "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "capital"],
    id: "capital-icons",
    layout: {
      "icon-image": "capital",
      "icon-size": ["interpolate", ["linear"], ["get", "rank"], 4, 1.25, 7, 0.9],
      "text-anchor": "left",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0.9, 0],
      "text-size": 16,
    },
    paint: {
      "icon-color": "#b91c1c",
      "icon-halo-color": "#fef3c7",
      "icon-halo-width": 2,
      "text-color": "#7f1d1d",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1,
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
];
/**
 * The `symbol-zoom` style layers (#346): sizes and paint that follow the camera zoom. Place
 * labels take a composite `text-size` and composite `text-opacity`, a camera `text-color`
 * and `text-halo-width` (over 1 here: halos in their own pass); capitals an SDF star with a
 * composite `icon-size` and `icon-halo-width` and a camera `icon-color`; lakes a stepped
 * camera `text-size`.
 */
const ZOOM_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "capital"],
    id: "capital-stars",
    layout: {
      "icon-allow-overlap": true,
      "icon-image": "capital",
      "icon-size": ["interpolate", ["linear"], ["zoom"], 6, ["/", ["get", "rank"], 8], 9, ["/", ["get", "rank"], 3]],
    },
    paint: {
      "icon-color": ["interpolate", ["linear"], ["zoom"], 6, "#1d4ed8", 9, "#b91c1c"],
      "icon-halo-color": "#fef3c7",
      "icon-halo-width": ["interpolate", ["linear"], ["zoom"], 6, ["/", ["get", "rank"], 4], 9, 0.5],
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    id: "place-zoom-labels",
    layout: {
      "text-anchor": "top",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0, 0.8],
      "text-size": ["interpolate", ["linear"], ["zoom"], 6, ["-", 18, ["get", "rank"]], 10, ["-", 30, ["get", "rank"]]],
    },
    paint: {
      "text-color": ["interpolate", ["linear"], ["zoom"], 6, "#0f766e", 9, "#7c2d12"],
      "text-halo-color": "#ffffff",
      "text-halo-width": ["interpolate", ["linear"], ["zoom"], 6, 0.5, 9, 2.5],
      "text-opacity": ["interpolate", ["linear"], ["zoom"], 6, ["match", ["get", "kind"], "capital", 1, 0.4], 9, 1],
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-zoom-labels",
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-size": ["step", ["zoom"], 11, 7, 15, 8, 20],
    },
    paint: { "text-color": "#1e3a8a", "text-halo-color": "#e0f2fe", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
];
/**
 * The `symbol-lines` style layers (#346): labels along lines. River names repeat along
 * their lines (`symbol-placement: line`) with letter spacing and keep-upright flips; road
 * classes sit once at the middle of each road (`line-center`), offset off the line, with
 * a tighter `text-max-angle`; both collide with circles along their lines.
 */
const LINE_LABEL_LAYERS: Array<Record<string, unknown>> = [
  {
    id: "river-names",
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 180,
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-letter-spacing": 0.1,
      "text-size": 14,
    },
    paint: { "text-color": "#1d4ed8", "text-halo-color": "#eff6ff", "text-halo-width": 1.5 },
    source: "oracle-vector",
    "source-layer": "water_lines",
    type: "symbol",
  },
  {
    filter: ["in", ["get", "kind"], ["literal", ["motorway", "primary"]]],
    id: "road-classes",
    layout: {
      "symbol-placement": "line-center",
      "text-field": ["get", "kind"],
      "text-font": ["NotoSans-Regular"],
      "text-max-angle": 30,
      "text-offset": [0, -0.7],
      "text-size": ["interpolate", ["linear"], ["zoom"], 7, 9, 10, 13],
      "text-transform": "uppercase",
    },
    paint: { "text-color": "#7c2d12", "text-halo-color": "#ffffff", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "streets",
    type: "symbol",
  },
];
/**
 * The `symbol-icon-lines` style layers (#346): icons along lines and icon extras. Arrows
 * follow the rivers on the map plane (icons along lines, their boxes turning with the map,
 * `icon-offset` off the line); road shields stretch over their text, viewport-aligned on
 * the roads (`icon-text-fit` with `stretchX` / `stretchY` / `content`); lakes sit on a badge
 * fitted to their width (`content` with `textFitWidth` / `textFitHeight`); places turn
 * their star and name (`icon-rotate`, `text-rotate`) and move them (`icon-translate` on the
 * map, `text-translate` on the viewport).
 */
const ICON_LINE_LAYERS: Array<Record<string, unknown>> = [
  {
    id: "river-arrows",
    layout: {
      "icon-image": "arrow",
      "icon-offset": [0, -4],
      "symbol-placement": "line",
      "symbol-spacing": 140,
    },
    source: "oracle-vector",
    "source-layer": "water_lines",
    type: "symbol",
  },
  {
    filter: ["in", ["get", "kind"], ["literal", ["motorway", "primary"]]],
    id: "road-shields",
    layout: {
      "icon-image": "shield",
      "icon-rotation-alignment": "viewport",
      "icon-text-fit": "both",
      "icon-text-fit-padding": [1, 3, 1, 3],
      "symbol-placement": "line",
      "symbol-spacing": 220,
      "text-field": ["concat", ["match", ["get", "kind"], "motorway", "A", "B"], ["to-string", ["get", "rank"]]],
      "text-font": ["NotoSans-Regular"],
      "text-rotation-alignment": "viewport",
      "text-size": 11,
    },
    paint: { "text-color": "#1f2937" },
    source: "oracle-vector",
    "source-layer": "streets",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-badges",
    layout: {
      "icon-image": "badge",
      "icon-text-fit": "width",
      "icon-text-fit-padding": [0, 4, 0, 4],
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-size": 12,
    },
    paint: { "text-color": "#1e3a8a" },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
  {
    id: "rotated-places",
    layout: {
      "icon-image": "capital",
      "icon-rotate": ["*", ["get", "rank"], 9],
      "text-anchor": "top",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0, 0.9],
      "text-rotate": -12,
      "text-size": 14,
    },
    paint: {
      "icon-color": "#b91c1c",
      "icon-halo-color": "#fef3c7",
      "icon-halo-width": 1,
      "icon-translate": [0, -4],
      "text-color": "#111827",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1,
      "text-translate": [6, 0],
      "text-translate-anchor": "viewport",
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
];
/**
 * The `symbol-variable-anchors` style layers (#346): anchors chosen at placement. Capitals
 * take a radial offset, wrap and justify towards their anchor; towns take explicit offsets
 * per anchor, and lakes keep a badge fitted to their name, which moves with the chosen
 * anchor and must fit there too. Blockers, placed first, take each label's first anchors
 * so the later ones are chosen and multi-line capitals justify towards theirs.
 */
const VARIABLE_ANCHOR_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-badges",
    layout: {
      "icon-image": "shield",
      "icon-text-fit": "both",
      "icon-text-fit-padding": [1, 3, 1, 3],
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-size": 12,
      "text-variable-anchor": ["top", "bottom", "left", "right"],
    },
    paint: { "text-color": "#1e3a8a" },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "city"],
    id: "town-offsets",
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-padding": 1,
      "text-size": 12,
      "text-variable-anchor-offset": [
        "bottom-left",
        [0.3, -0.3],
        "top-right",
        [-0.3, 0.3],
        "bottom",
        [0, -0.6],
        "left",
        [0.6, 0],
      ],
    },
    paint: { "text-color": "#111827", "text-halo-color": "#ffffff", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "capital"],
    id: "capital-radial",
    layout: {
      "text-field": ["concat", ["get", "name"], " ", ["get", "name"]],
      "text-font": ["NotoSans-Regular"],
      "text-justify": "auto",
      "text-max-width": 4,
      "text-radial-offset": 0.7,
      "text-size": 16,
      "text-variable-anchor": ["left", "right", "top", "bottom", "top-left", "bottom-right"],
    },
    paint: { "text-color": "#7f1d1d", "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    id: "place-blockers",
    layout: {
      "text-allow-overlap": true,
      "text-anchor": "bottom-left",
      "text-field": "Xxxx",
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0.2, -0.2],
      "text-padding": 0,
      "text-size": 13,
    },
    paint: { "text-color": "#dc2626" },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-blockers",
    layout: {
      "text-allow-overlap": true,
      "text-anchor": "top",
      "text-field": "Xx",
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0, 0.6],
      "text-padding": 0,
      "text-size": 13,
    },
    paint: { "text-color": "#dc2626" },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
];
/**
 * The `symbol-alignment` style layers (#346): point symbols meeting the map. Capitals lie on
 * the map plane and turn with it (`rotation-alignment: map`, pitch following); cities turn
 * with the map but stay on the viewport plane (`pitch-alignment: viewport`), and take
 * variable anchors there; lakes lie on the map plane without turning (rotation viewport,
 * pitch map, the skewed axes) on a badge fitted to their name; river names keep each glyph
 * level along their line (`viewport-glyph`).
 */
const ALIGNMENT_LAYERS: Array<Record<string, unknown>> = [
  {
    id: "river-names",
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 220,
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-rotation-alignment": "viewport-glyph",
      "text-size": 12,
    },
    paint: { "text-color": "#1d4ed8", "text-halo-color": "#eff6ff", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "water_lines",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-badges",
    layout: {
      "icon-image": "shield",
      "icon-pitch-alignment": "map",
      "icon-text-fit": "both",
      "icon-text-fit-padding": [1, 3, 1, 3],
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-pitch-alignment": "map",
      "text-size": 12,
    },
    paint: { "text-color": "#1e3a8a" },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "city"],
    id: "city-turned",
    layout: {
      "icon-image": "town",
      "icon-pitch-alignment": "viewport",
      "icon-rotation-alignment": "map",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-padding": 1,
      "text-pitch-alignment": "viewport",
      "text-radial-offset": 0.8,
      "text-rotation-alignment": "map",
      "text-size": 12,
      "text-variable-anchor": ["top", "left", "right", "bottom"],
    },
    paint: { "text-color": "#111827", "text-halo-color": "#ffffff", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "capital"],
    id: "capital-on-map",
    layout: {
      "icon-image": "capital",
      "icon-rotation-alignment": "map",
      "text-anchor": "top",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0, 0.9],
      "text-rotation-alignment": "map",
      "text-size": 15,
    },
    paint: {
      "icon-color": "#b91c1c",
      "icon-halo-color": "#fef3c7",
      "icon-halo-width": 1,
      "text-color": "#7f1d1d",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1.5,
      "text-translate": [0, 2],
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
];
/** Overlapping SDF stars along every road, coloured by road `rank` and outlined dark. */
const roadStars = (layout: Record<string, unknown>, id: string): Record<string, unknown> => ({
  id,
  layout: {
    "icon-allow-overlap": true,
    "icon-ignore-placement": true,
    "icon-image": "capital",
    "icon-size": 2,
    "symbol-placement": "line",
    "symbol-spacing": 30,
    ...layout,
  },
  paint: {
    "icon-color": ["match", ["get", "rank"], 3, "#b91c1c", 6, "#15803d", 7, "#7c3aed", 8, "#ea580c", "#1d4ed8"],
    "icon-halo-color": "#111827",
    "icon-halo-width": 1.5,
  },
  source: "oracle-vector",
  "source-layer": "streets",
  type: "symbol",
});
/** Large SDF place stars that collide with each other: which ones place shows the order. */
const placeStars = (layout: Record<string, unknown>, id: string): Record<string, unknown> => ({
  id,
  layout: { "icon-image": "capital", "icon-size": 5, ...layout },
  paint: {
    "icon-color": ["interpolate", ["linear"], ["get", "rank"], 2, "#0f766e", 8, "#be123c"],
    "icon-halo-color": "#fef3c7",
    "icon-halo-width": 2,
  },
  source: "oracle-vector",
  "source-layer": "places",
  type: "symbol",
});
/**
 * The `symbol-sort-key` style layers (#346). Road stars overlap and draw by road `rank`, the
 * highest rank on top, across tiles; large place stars collide and place by population, the
 * largest first: Zürich over Luzern and Chur over Vaduz, each pair split across z7 tiles that
 * tile order alone would place the other way round.
 */
const SORT_KEY_LAYERS: Array<Record<string, unknown>> = [
  roadStars({ "symbol-sort-key": ["get", "rank"] }, "road-stars-by-rank"),
  placeStars({ "symbol-sort-key": ["-", 0, ["get", "population"]] }, "place-stars-by-population"),
];
/**
 * The `symbol-z-order` style layers (#346), under a camera facing south-south-east. Road stars
 * overlap and draw from the top of the screen down (`auto`); river stars, outlined so their
 * order shows, draw in source order; large place stars place from the bottom of the screen up
 * (`viewport-y`, ignoring their sort key): Freiburg, now below Basel in the same tile, wins.
 */
const Z_ORDER_LAYERS: Array<Record<string, unknown>> = [
  roadStars({}, "road-stars-top-down"),
  {
    ...roadStars({ "symbol-spacing": 25, "symbol-z-order": "source" }, "river-stars-in-source-order"),
    paint: { "icon-color": "#38bdf8", "icon-halo-color": "#0c4a6e", "icon-halo-width": 2 },
    "source-layer": "water_lines",
  },
  placeStars(
    { "symbol-sort-key": ["get", "population"], "symbol-z-order": "viewport-y" },
    "place-stars-bottom-up",
  ),
];
/**
 * The `symbol-zoom-anchors` style layers (#346): anchor lists and translations that follow the
 * zoom or the feature. Lakes switch anchor lists at zoom 7 (the tile zoom); towns take anchor
 * offsets by population and a text translation interpolated at the camera zoom, anchored to
 * the viewport from zoom 7 under a turned camera; capitals take anchor offsets interpolated
 * over the zoom and an exponentially growing icon translation (icons overlap freely). Blockers,
 * placed first, take each place's first anchor.
 */
/**
 * The `symbol-overscaled` style layers (#346): symbols past the tileset's maxzoom (12), which
 * MapLibre lays out again at the overscaled tile zoom (13 at the camera's 13.45). River names
 * repeat at a `symbol-spacing` of the overscaled tile and grow with a camera `text-size`;
 * the place name switches to upper case from zoom 13 and takes a composite `text-size`.
 */
const OVERSCALED_LAYERS: Array<Record<string, unknown>> = [
  {
    id: "overscaled-river-names",
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 90,
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-letter-spacing": 0.05,
      "text-size": ["interpolate", ["linear"], ["zoom"], 12, 10, 15, 22],
    },
    paint: { "text-color": "#1d4ed8", "text-halo-color": "#eff6ff", "text-halo-width": 1.5 },
    source: "oracle-vector",
    "source-layer": "water_lines",
    type: "symbol",
  },
  {
    id: "overscaled-place-names",
    layout: {
      "text-field": ["step", ["zoom"], ["get", "name"], 13, ["upcase", ["get", "name"]]],
      "text-font": ["NotoSans-Regular"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 12, ["-", 18, ["get", "rank"]], 15, ["-", 34, ["get", "rank"]]],
    },
    paint: { "text-color": "#7c2d12", "text-halo-color": "#ffffff", "text-halo-width": 2 },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
];
const ZOOM_ANCHOR_LAYERS: Array<Record<string, unknown>> = [
  {
    filter: ["==", ["get", "kind"], "lake"],
    id: "lake-stepped-anchors",
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-radial-offset": 0.6,
      "text-size": 13,
      "text-variable-anchor": ["step", ["zoom"], ["literal", ["bottom", "top"]], 7, ["literal", ["left", "right"]]],
    },
    paint: { "text-color": "#1e3a8a", "text-halo-color": "#eff6ff", "text-halo-width": 1 },
    source: "oracle-vector",
    "source-layer": "water_polygons",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "city"],
    id: "town-offsets-by-population",
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-padding": 1,
      "text-size": 13,
      "text-variable-anchor-offset": [
        "case",
        [">=", ["get", "population"], 500000],
        ["literal", ["bottom-left", [0.4, -0.4], "right", [-0.8, 0], "left", [0.8, 0]]],
        ["literal", ["bottom-left", [0.4, -0.4], "top", [0, 0.8], "bottom", [0, -0.8]]],
      ],
    },
    paint: {
      "text-color": "#111827",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1,
      "text-translate": ["interpolate", ["linear"], ["zoom"], 6, ["literal", [0, 0]], 9, ["literal", [9, -6]]],
      "text-translate-anchor": ["step", ["zoom"], "map", 7, "viewport"],
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    filter: ["==", ["get", "kind"], "capital"],
    id: "capital-zoomed-offsets",
    layout: {
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-image": "capital",
      "text-field": ["get", "name"],
      "text-font": ["NotoSans-Regular"],
      "text-size": 15,
      "text-variable-anchor-offset": [
        "interpolate",
        ["linear"],
        ["zoom"],
        6,
        ["literal", ["bottom-left", [0.2, -0.2], "top", [0, 0.5], "right", [-0.5, 0]]],
        9,
        ["literal", ["bottom-left", [0.2, -0.2], "top", [0, 2.5], "right", [-2.5, 0]]],
      ],
    },
    paint: {
      "icon-color": "#b91c1c",
      "icon-halo-color": "#fef3c7",
      "icon-halo-width": 1,
      "icon-translate": ["interpolate", ["exponential", 1.5], ["zoom"], 6, ["literal", [0, 0]], 9, ["literal", [0, -16]]],
      "text-color": "#7f1d1d",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1.5,
    },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
  {
    id: "place-blockers",
    layout: {
      "text-allow-overlap": true,
      "text-anchor": "bottom-left",
      "text-field": "Xxxx",
      "text-font": ["NotoSans-Regular"],
      "text-offset": [0.2, -0.2],
      "text-padding": 0,
      "text-size": 13,
    },
    paint: { "text-color": "#dc2626" },
    source: "oracle-vector",
    "source-layer": "places",
    type: "symbol",
  },
];
const SPRITE_URL = `${TILE_ORIGIN}/sprite/oracle`;
const tilesetLayers = (name: string): MapsTilesetLayers | null =>
  name === "symbols"
    ? { glyphs: GLYPHS_URL, layers: SYMBOL_LAYERS }
    : name === "symbol-icons"
      ? { glyphs: GLYPHS_URL, layers: ICON_LAYERS }
      : name === "symbol-zoom"
        ? { glyphs: GLYPHS_URL, layers: ZOOM_LAYERS }
        : name === "symbol-lines" || name === "symbol-lines-pitch"
          ? { glyphs: GLYPHS_URL, layers: LINE_LABEL_LAYERS }
          : name === "symbol-icon-lines" || name === "symbol-icon-lines-pitch"
            ? { glyphs: GLYPHS_URL, layers: ICON_LINE_LAYERS }
            : name === "symbol-variable-anchors" || name === "symbol-variable-anchors-pitch"
              ? { glyphs: GLYPHS_URL, layers: VARIABLE_ANCHOR_LAYERS }
              : name === "symbol-alignment" || name === "symbol-alignment-pitch"
                ? { glyphs: GLYPHS_URL, layers: ALIGNMENT_LAYERS }
              : name === "symbol-sort-key"
                ? { glyphs: GLYPHS_URL, layers: SORT_KEY_LAYERS }
              : name === "symbol-z-order"
                ? { glyphs: GLYPHS_URL, layers: Z_ORDER_LAYERS }
              : name === "symbol-zoom-anchors"
                ? { glyphs: GLYPHS_URL, layers: ZOOM_ANCHOR_LAYERS }
              : name === "symbol-overscaled" || name === "symbol-overscaled-deep"
                ? { glyphs: GLYPHS_URL, layers: OVERSCALED_LAYERS }
              : name === "tileset-lines"
              ? { layers: LINE_LAYERS }
              : name === "terrain-symbols"
              ? { glyphs: GLYPHS_URL, layers: [...LINE_LABEL_LAYERS, ...SYMBOL_LAYERS] }
              : name === "terrain-drape"
              ? { layers: [...FILL_PATTERN_LAYERS, ...LINE_LAYERS] }
              : name === "fill-pattern" || name === "fill-pattern-pitch"
                ? { layers: FILL_PATTERN_LAYERS }
                : name === "line-pattern" || name === "line-pattern-pitch"
                  ? { layers: LINE_PATTERN_LAYERS }
                  : null;

/**
 * The relief style (#324): the raster basemap, a hillshade layer on one Terrarium
 * `raster-dem` source and, with `terrain`, 3D terrain on a second one.
 */
const DEM_SOURCE = {
  encoding: "terrarium",
  maxzoom: 12,
  tileSize: 256,
  tiles: [`${TILE_ORIGIN}/dem/{z}/{x}/{y}.png`],
  type: "raster-dem",
};
const TERRAIN = { exaggeration: 1.2, source: "dem-terrain" };

function reliefStyle(terrain: boolean) {
  const dem = DEM_SOURCE;
  return {
    layers: [
      { id: "oracle-raster", source: "oracle", type: "raster" },
      {
        id: "hillshade",
        paint: { "hillshade-exaggeration": 0.6, "hillshade-shadow-color": "#3b3b3b" },
        source: "dem-hillshade",
        type: "hillshade",
      },
    ],
    sources: {
      "dem-hillshade": dem,
      ...(terrain ? { "dem-terrain": dem } : {}),
      oracle: rasterSource("geographic"),
    },
    ...(terrain ? { terrain: TERRAIN } : {}),
    version: 8,
  };
}

/** The tile-free base (#170): one constant background layer and no sources. */
const backgroundOnlyStyle = (color: string) => ({
  layers: [{ id: "background", paint: { "background-color": color }, type: "background" }],
  sources: {},
  version: 8,
});

/** MapLibre styles beyond the plain vector basemap: `symbols`, `tileset-lines`, `fill-pattern`, `line-pattern`, relief (#324). */
function referenceStyle(name: string) {
  switch (name) {
    case "background-only":
      return backgroundOnlyStyle("#2f7d6b");
    case "background-only-translucent":
      // Even channels: premultiplying at 0.5 is exact, so 8-bit rounding is not what is compared.
      return backgroundOnlyStyle("rgba(48, 128, 108, 0.5)");
    case "hillshade":
      return reliefStyle(false);
    case "hillshade-terrain":
      return reliefStyle(true);
    case "terrain-fog":
      return {
        ...reliefStyle(true),
        sky: {
          "fog-color": "#c9b8d8",
          "fog-ground-blend": 0.2,
          "horizon-color": "#f6e7c1",
          "horizon-fog-blend": 0.6,
          "sky-color": "#3a7bd5",
          "sky-horizon-blend": 0.6,
        },
      };
    case "symbols": {
      const style = vectorStyle();
      style.layers.push(...SYMBOL_LAYERS);
      return style;
    }
    case "tileset-lines": {
      const style = vectorStyle();
      style.layers.push(...LINE_LAYERS);
      return style;
    }
    case "terrain-gestures":
    case "terrain-picking": {
      const style = { ...vectorStyle(), glyphs: GLYPHS_URL, terrain: TERRAIN };
      style.sources["dem-terrain"] = DEM_SOURCE;
      return style;
    }
    case "terrain-symbols": {
      const style = { ...vectorStyle(), terrain: TERRAIN };
      style.layers.push(...LINE_LABEL_LAYERS, ...SYMBOL_LAYERS);
      style.sources["dem-terrain"] = DEM_SOURCE;
      return style;
    }
    case "terrain-drape": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL, terrain: TERRAIN };
      style.layers.push(...FILL_PATTERN_LAYERS, ...LINE_LAYERS);
      style.sources["dem-terrain"] = DEM_SOURCE;
      return style;
    }
    case "fill-pattern":
    case "fill-pattern-pitch": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...FILL_PATTERN_LAYERS);
      return style;
    }
    case "line-pattern":
    case "line-pattern-pitch": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...LINE_PATTERN_LAYERS);
      return style;
    }
    case "symbol-icons": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...ICON_LAYERS);
      return style;
    }
    case "symbol-zoom": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...ZOOM_LAYERS);
      return style;
    }
    case "symbol-lines":
    case "symbol-lines-pitch": {
      const style = vectorStyle();
      style.layers.push(...LINE_LABEL_LAYERS);
      return style;
    }
    case "symbol-icon-lines":
    case "symbol-icon-lines-pitch": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...ICON_LINE_LAYERS);
      return style;
    }
    case "symbol-variable-anchors":
    case "symbol-variable-anchors-pitch": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...VARIABLE_ANCHOR_LAYERS);
      return style;
    }
    case "symbol-alignment":
    case "symbol-alignment-pitch": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...ALIGNMENT_LAYERS);
      return style;
    }
    case "symbol-sort-key": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...SORT_KEY_LAYERS);
      return style;
    }
    case "symbol-z-order": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...Z_ORDER_LAYERS);
      return style;
    }
    case "symbol-zoom-anchors": {
      const style = { ...vectorStyle(), sprite: SPRITE_URL };
      style.layers.push(...ZOOM_ANCHOR_LAYERS);
      return style;
    }
    case "symbol-overscaled":
    case "symbol-overscaled-deep": {
      const style = vectorStyle();
      style.layers.push(...OVERSCALED_LAYERS);
      return style;
    }
    default:
      throw new Error(`no reference style for scenario ${name}`);
  }
}

function styleFor(): RasterMapStyle {
  if (scenario.basemap === "style") return referenceStyle(scenario.name) as unknown as RasterMapStyle;
  if (scenario.basemap === "vector") {
    // Maps draws the basemap from `tileset`; MapLibre from the equivalent style.
    const style =
      scenario.unsupported ||
      ["terrain-gestures", "terrain-picking"].includes(scenario.name) ||
      tilesetLayers(scenario.name)
        ? referenceStyle(scenario.name)
        : vectorStyle();
    return style as unknown as RasterMapStyle;
  }
  return { ...rasterStyle(scenario.basemap), ...(scenario.sky ? { sky: scenario.sky } : {}) } as unknown as RasterMapStyle;
}
const style = styleFor();
/**
 * Style layers picked through the Map View (#346): Maps through `tilesetLayers`
 * `interactiveLayerIds`, MapLibre through `queryRenderedFeatures` on its own pointer events.
 * Both report the topmost feature as `<layer id>:<name or kind>` under the `style` key.
 */
const STYLE_PICK_LAYERS: Record<string, string[]> = {
  symbols: ["place-dots", "place-labels", "lake-labels"],
  "symbol-icons": ["lake-icons", "town-icons", "capital-icons"],
  "symbol-lines": ["river-names", "road-classes"],
  "symbol-alignment-pitch": ["river-names", "lake-badges", "city-turned", "capital-on-map"],
  "symbol-overscaled": ["overscaled-river-names", "overscaled-place-names"],
};
const stylePickLayers = STYLE_PICK_LAYERS[scenario.name] ?? null;
type StyleFeature = { layer: { id: string }; properties: Record<string, unknown> };
const styleFeatureKey = (feature: StyleFeature) =>
  `${feature.layer.id}:${String(feature.properties.name ?? feature.properties.kind)}`;
const baseStyleLayers = tilesetLayers(scenario.name);
const styleLayers: MapsTilesetLayers | null =
  baseStyleLayers && stylePickLayers
    ? {
        ...baseStyleLayers,
        getFeatureId: styleFeatureKey,
        interactiveLayerIds: stylePickLayers,
        onHoveredFeatureIdChange: record("style", "hover"),
        onSelectedFeatureIdChange: record("style", "select"),
      }
    : baseStyleLayers;

type MapLibrePointerMap = {
  on(type: "mousemove" | "click", listener: (event: { point: { x: number; y: number } }) => void): void;
  queryRenderedFeatures(point: { x: number; y: number }, options: { layers: string[] }): StyleFeature[];
};

/** The MapLibre reference of the style picks: what its layer-scoped events would report. */
function recordMapLibreStylePicks(map: MapLibrePointerMap, layers: string[]) {
  let hovered: string | null = null;
  const topmost = (point: { x: number; y: number }) => {
    const feature = map.queryRenderedFeatures(point, { layers })[0];
    return feature ? styleFeatureKey(feature) : null;
  };
  map.on("mousemove", (event) => {
    const id = topmost(event.point);
    if (id || hovered) {
      oracle.events.push({ id, kind: "hover", layer: "style", source: id ? "hover" : "clear" });
    }
    hovered = id;
  });
  map.on("click", (event) => {
    const id = topmost(event.point);
    if (id) oracle.events.push({ id, kind: "select", layer: "style", source: "click" });
  });
}

function record(layer: string, kind: PickEvent["kind"]) {
  return (id: string | null, context: { source: string }) => {
    oracle.events.push({ id, kind, layer, source: context.source });
  };
}

function pickProps(layer: string) {
  return {
    onHoveredFeatureIdChange: record(layer, "hover"),
    onSelectedFeatureIdChange: record(layer, "select"),
  };
}

function App() {
  const [selected, setSelected] = useState<Record<string, string | null>>({});
  const select = useCallback(
    (layer: string) => (id: string | null, context: { source: string }) => {
      oracle.events.push({ id, kind: "select", layer, source: context.source });
      setSelected((current) => ({ ...current, [layer]: id }));
    },
    [],
  );
  const layers = useMemo(() => renderScenario(scenario.name), []);

  return (
    <div id="map" style={{ height: scenario.size.height, width: scenario.size.width }}>
      <MapView
        defaultViewState={scenario.camera}
        fitToData={false}
        flatRuntime={runtime}
        mapLabel={`Oracle ${scenario.name}`}
        mapStyle={style}
        {...(runtime === "maps" && scenario.basemap === "vector" ? { tileset } : {})}
        {...(runtime === "maps" && styleLayers ? { tilesetLayers: styleLayers } : {})}
        onMapControllerReady={(controller) => {
          oracle.controller = controller;
        }}
        {...(runtime === "maplibre"
          ? {
              onMapReady: (map: OracleApi["maplibre"]) => {
                oracle.maplibre = map;
                if (map && stylePickLayers) {
                  recordMapLibreStylePicks(map as unknown as MapLibrePointerMap, stylePickLayers);
                }
              },
            }
          : {})}
        showAttributionControl={false}
        style={{ height: "100%", width: "100%" }}
      >
        {layers({ select, selected })}
      </MapView>
    </div>
  );
}

type LayerContext = {
  select: (layer: string) => (id: string | null, context: { source: string }) => void;
  selected: Record<string, string | null>;
};

function interactive(layer: string, context: LayerContext) {
  return {
    ...pickProps(layer),
    onSelectedFeatureIdChange: context.select(layer),
    selectedFeatureId: context.selected[layer] ?? null,
  };
}

function renderScenario(name: string): (context: LayerContext) => ReactNode {
  switch (name) {
    case "background-only":
    case "source-location":
      return (context) => (
        <PointLayer
          {...interactive("source", context)}
          layerId="source-location"
          pointColor="#b45309"
          pointRadius={9}
          points={[
            {
              id: "dead-sea-scrolls",
              label: "Dead Sea Scrolls",
              latitude: DEAD_SEA_SCROLLS[1],
              longitude: DEAD_SEA_SCROLLS[0],
              properties: { found: "1947-1956" },
            },
          ]}
          renderFeaturePopup={(feature) => <span>Found: {String(feature.point.properties?.found)}</span>}
        />
      );
    case "church-site-discovery":
    case "bearing":
    case "pitch":
      return (context) => (
        <>
          <GeoJsonLayer
            featureCollection={germanyBoundary}
            layerId="germany-boundary"
            polygonFillColor="#e7dfcf"
            polygonFillOpacity={0.82}
            polygonStrokeColor="#53634e"
            polygonStrokeWidth={2}
          />
          <GeoJsonLayer
            {...interactive("territory", context)}
            featureCollection={provinceTerritories}
            getFeatureStyle={(feature) => ({
              polygonFillColor: String(feature.properties.color),
              polygonFillOpacity: context.selected.territory === feature.id ? 0.42 : 0.24,
              polygonStrokeColor: context.selected.territory === feature.id ? "#172018" : "#7a6a58",
              polygonStrokeWidth: context.selected.territory === feature.id ? 2.4 : 1.15,
            })}
            layerId="diocese-territories"
          />
          <ClusterLayer
            {...interactive("site", context)}
            clusterRadius={54}
            getFeatureId={clusterFeatureId}
            layerId="church-sites"
            points={churchSites}
          />
          <GeoJsonLayer
            {...interactive("seat", context)}
            featureCollection={dioceseSeats}
            getFeatureStyle={(feature) => ({
              pointColor: feature.properties.kind === "archdiocese" ? "#8f2f24" : "#315f4f",
              pointRadius: feature.properties.kind === "archdiocese" ? 8 : 6,
            })}
            layerId="diocese-seats"
          />
        </>
      );
    case "zoom-crossfade":
    case "steep-pitch":
    case "steep-pitch-sky":
    case "steep-pitch-horizon":
    case "steep-pitch-horizon-85":
      return () => null;
    case "labels":
      return (context) => (
        <PointLayer
          {...interactive("city", context)}
          getPointLabel={(feature) => feature.point.label ?? null}
          layerId="city-labels"
          pointColor="#1d4ed8"
          pointRadius={14}
          points={cityPoints}
        />
      );
    case "clusters":
      return (context) => (
        <ClusterLayer
          {...interactive("cluster", context)}
          getFeatureId={clusterFeatureId}
          layerId="comparison-clusters"
          points={comparisonPoints}
        />
      );
    case "terrain-picking":
      return (context) => (
        <>
          <GeoJsonLayer
            {...interactive("area", context)}
            featureCollection={HATCHED_AREAS}
            layerId="terrain-areas"
            polygonFillColor="#7c3aed"
            polygonFillOpacity={0.3}
            polygonStrokeColor="#1e3a8a"
            polygonStrokeWidth={1.5}
          />
          <PointLayer
            {...interactive("town", context)}
            getPointLabel={(feature) => feature.point.label ?? null}
            layerId="terrain-towns"
            pointColor="#b45309"
            pointRadius={6}
            points={TERRAIN_TOWNS}
          />
        </>
      );
    case "terrain-drape":
      return () => (
        <GeoJsonLayer
          featureCollection={HATCHED_AREAS}
          layerId="draped-areas"
          polygonFillColor="#7c3aed"
          polygonFillOpacity={0.3}
          polygonStrokeColor="#1e3a8a"
          polygonStrokeWidth={1.5}
        />
      );
    case "fill-pattern":
    case "fill-pattern-pitch":
      // GeoJSON fills with the sprite's hatch over the patterned tileset glaciers (#323).
      return (context) => (
        <GeoJsonLayer
          {...interactive("hatched", context)}
          featureCollection={HATCHED_AREAS}
          getFeatureStyle={(feature) => ({
            polygonFillOpacity: Number(feature.properties.opacity),
            polygonFillPattern: "hatch",
            polygonStrokeColor: "#1e3a8a",
            polygonStrokeWidth: context.selected.hatched === feature.id ? 3 : 1.5,
          })}
          layerId="hatched-areas"
        />
      );
    case "vector-tiles":
    case "symbols":
    case "symbol-icons":
    case "symbol-zoom":
    case "symbol-lines":
    case "symbol-lines-pitch":
    case "symbol-icon-lines":
    case "symbol-icon-lines-pitch":
    case "symbol-variable-anchors":
    case "symbol-variable-anchors-pitch":
    case "symbol-alignment":
    case "symbol-alignment-pitch":
    case "symbol-sort-key":
    case "symbol-z-order":
    case "symbol-zoom-anchors":
    case "symbol-overscaled":
    case "symbol-overscaled-deep":
    case "tileset-lines":
    case "terrain-symbols":
    case "terrain-gestures":
    case "terrain-fog":
    case "hillshade":
    case "hillshade-terrain":
    case "background-only-translucent":
      return () => null;
    case "line-styles":
      return (context) => (
        <GeoJsonLayer
          {...interactive("line", context)}
          featureCollection={alpineLines()}
          getFeatureStyle={(feature) => {
            const style = LINE_STYLES[String(feature.properties.kind)] ?? LINE_STYLES.secondary!;
            const rank = Number(feature.properties.rank ?? 6);
            const selected = context.selected.line === feature.id;
            const width = feature.properties.kind === "river" ? 1 + (10 - rank) * 0.35 : style.lineWidth!;
            return { ...style, lineWidth: selected ? width + 2 : width };
          }}
          layerId="alpine-lines"
        />
      );
    case "line-pattern":
    case "line-pattern-pitch":
      // GeoJSON lines with the sprite's patterns over the patterned tileset lines (#349):
      // `track` motorways and `hatch` rivers, widened by hover and selection.
      return (context) => (
        <>
          {PATTERNED_LINE_CLASSES.map(({ filter, layer, style }) => (
            <GeoJsonLayer
              {...interactive(layer, context)}
              featureCollection={dashedLines(layer, filter)}
              key={layer}
              layerId={`patterned-${layer}`}
              {...style}
            />
          ))}
        </>
      );
    case "line-dash-caps-joins":
      // One layer per class, in MapLibre paint order: square-capped bevelled motorways, then
      // dashed primary roads (butt, miter), rivers (round dashes) and borders (dash-dot).
      return (context) => (
        <>
          {DASHED_LINE_CLASSES.map(({ filter, layer, style }) => (
            <GeoJsonLayer
              {...interactive(layer, context)}
              featureCollection={dashedLines(layer, filter)}
              key={layer}
              layerId={`dashed-${layer}`}
              {...style}
            />
          ))}
        </>
      );
    case "atlas-flows":
      return (context) => (
        <>
          <GeoJsonLayer
            featureCollection={romanProvinces}
            getFeatureStyle={(feature) => ({
              polygonFillColor: String(feature.properties.color),
              polygonFillOpacity: 0.28,
              polygonStrokeColor: "#5b4636",
              polygonStrokeWidth: 1.2,
            })}
            layerId="country-overlay"
          />
          <FlowLayer
            {...interactive("flow", context)}
            flowColor="#0f766e"
            flows={atlasFlows}
            getFeatureId={(feature) => feature.flow.id}
            maxWidth={9}
            minWidth={2}
            showDirection
            showEndpoints
          />
          <ClusterLayer
            {...interactive("entity", context)}
            clusterRadius={40}
            getFeatureId={clusterFeatureId}
            layerId="atlas-entities"
            points={atlasEntities}
          />
        </>
      );
    default:
      throw new Error(`no layers for scenario ${name}`);
  }
}

function clusterFeatureId(feature: AggregatedMapFeature<unknown>) {
  return feature.kind === "cluster"
    ? `cluster:${feature.clusterId}:${feature.pointCount}`
    : `point:${feature.point.id}`;
}

/**
 * Mean frame time (ms) of each batch of back-to-back frames while the camera moves every
 * frame, after an untimed warm-up of at least `warmupMs` and `warmupFrames`. Frames never
 * wait on anything but the next rAF, so the GPU stays busy and in its high power state; a
 * batch's mean also resolves far below the 0.1 ms granularity of a single rAF interval.
 */
async function frameTimes(timing: FrameTiming) {
  const controller = oracle.controller;
  if (!controller) throw new Error("no map controller");
  const start = controller.getViewState();
  const [lon, lat] = start.center;
  // Installed by the runner's timing pages only (advisory #343 attribution).
  const totals = (window as { __frameAttribution?: { activeMs: number; presentWaitMs: number } })
    .__frameAttribution;
  let frame = 0;
  const moveCamera = () => {
    const begin = performance.now();
    const angle = (frame++ / timing.orbitFrames) * Math.PI * 2;
    controller.setViewState({
      ...start,
      center: [lon + Math.cos(angle) * 0.4, lat + Math.sin(angle) * 0.25],
      zoom: start.zoom + Math.sin(angle * 2) * 0.2,
    });
    // A synchronous camera update (MapLibre's jumpTo) is frame work too.
    if (totals) totals.activeMs += performance.now() - begin;
  };

  const warmupStart = await nextFrame();
  let now = warmupStart;
  while (frame < timing.warmupFrames || now - warmupStart < timing.warmupMs) {
    moveCamera();
    now = await nextFrame();
  }

  const means: number[] = [];
  const attribution: FrameAttribution = { activeMs: [], presentWaitMs: [] };
  let batchStart = now;
  let active = totals?.activeMs ?? 0;
  let presentWait = totals?.presentWaitMs ?? 0;
  for (let batch = 0; batch < timing.batches; batch++) {
    for (let index = 0; index < timing.batchFrames; index++) {
      moveCamera();
      now = await nextFrame();
    }
    means.push((now - batchStart) / timing.batchFrames);
    batchStart = now;
    if (totals) {
      attribution.activeMs.push((totals.activeMs - active) / timing.batchFrames);
      attribution.presentWaitMs.push((totals.presentWaitMs - presentWait) / timing.batchFrames);
      active = totals.activeMs;
      presentWait = totals.presentWaitMs;
    }
  }
  controller.setViewState(start);
  return { attribution: totals ? attribution : null, batchMeansMs: means };
}

function nextFrame() {
  return new Promise<number>((resolve) => requestAnimationFrame(resolve));
}

// ---- Scenario data (Maps-owned copies of the consumer seeds, see oracle/scenarios.ts) ----

const ring = (points: LngLat[]) => [...points, points[0]!];

/** A simplified Germany outline (church-atlas renders world-atlas countries-50m). */
const germanyBoundary = {
  features: [
    {
      geometry: {
        coordinates: [
          ring([
            [5.87, 51.05], [6.1, 50.75], [6.4, 50.3], [6.13, 49.5], [6.65, 49.2], [7.6, 49.1],
            [8.2, 48.97], [7.6, 48.1], [7.55, 47.6], [8.6, 47.65], [9.6, 47.53], [10.4, 47.3],
            [10.9, 47.5], [12.2, 47.6], [13.0, 47.5], [12.75, 48.1], [13.8, 48.6], [12.6, 49.4],
            [12.1, 50.3], [13.0, 50.5], [14.3, 50.9], [14.8, 51.0], [15.0, 51.5], [14.6, 52.6],
            [14.2, 53.25], [14.4, 53.9], [13.0, 54.45], [11.0, 54.0], [10.9, 54.4], [9.9, 54.8],
            [8.6, 54.9], [8.6, 54.3], [8.9, 53.9], [7.0, 53.6], [7.2, 53.2], [7.0, 52.6],
            [6.7, 52.5], [6.9, 52.0], [6.0, 51.85],
          ]),
        ],
        type: "Polygon" as const,
      },
      id: "DE",
      properties: { name: "Germany" },
      type: "Feature" as const,
    },
  ],
  type: "FeatureCollection" as const,
};

const province = (id: string, color: string, points: LngLat[]) => ({
  geometry: { coordinates: [ring(points)], type: "Polygon" as const },
  id,
  properties: { color, id },
  type: "Feature" as const,
});

/**
 * `fill-pattern` GeoJSON fills (#323): a hatched hexagon over Central Switzerland and a
 * half-transparent hatched frame with a hole over the Bernese Oberland.
 */
const TERRAIN_TOWNS: MapPoint[] = [
  { id: "andermatt", label: "Andermatt", latitude: 46.64, longitude: 8.59 },
  { id: "luzern", label: "Luzern", latitude: 47.05, longitude: 8.31 },
  { id: "zuerich", label: "Zürich", latitude: 47.37, longitude: 8.55 },
];

const HATCHED_AREAS = {
  features: [
    {
      geometry: {
        coordinates: [ring([[8.7, 46.86], [8.86, 46.82], [9.0, 46.88], [9.0, 47.0], [8.84, 47.05], [8.7, 46.99]])],
        type: "Polygon" as const,
      },
      id: "central-hatch",
      properties: { opacity: 0.9 },
      type: "Feature" as const,
    },
    {
      geometry: {
        coordinates: [
          ring([[7.8, 46.62], [8.25, 46.62], [8.25, 46.9], [7.8, 46.9]]),
          ring([[7.95, 46.7], [7.95, 46.82], [8.1, 46.82], [8.1, 46.7]]),
        ],
        type: "Polygon" as const,
      },
      id: "oberland-frame",
      properties: { opacity: 0.55 },
      type: "Feature" as const,
    },
  ],
  type: "FeatureCollection" as const,
};

/** Ecclesiastical provinces as coarse territories (church-atlas derives finer ones). */
const provinceTerritories = {
  features: [
    province("hamburg", "#4f7cac", [[7.0, 52.4], [11.3, 52.4], [11.3, 54.0], [9.9, 54.8], [8.6, 54.9], [8.6, 53.9], [7.0, 53.6]]),
    province("berlin", "#8f6bb0", [[11.3, 51.2], [15.0, 51.2], [14.6, 52.6], [14.4, 53.9], [13.0, 54.45], [11.3, 54.0]]),
    province("paderborn", "#b7844f", [[8.2, 50.4], [11.3, 50.4], [11.3, 52.4], [8.2, 52.4]]),
    province("cologne", "#c25b56", [[5.9, 49.4], [8.2, 49.4], [8.2, 52.4], [7.0, 52.4], [6.0, 51.85], [5.87, 51.05]]),
    province("freiburg", "#5d9b74", [[7.55, 47.6], [9.6, 47.53], [10.2, 48.6], [9.4, 49.4], [8.2, 49.4], [7.6, 48.1]]),
    province("bamberg", "#d1a646", [[8.2, 49.4], [9.4, 49.4], [10.2, 48.6], [12.6, 49.4], [12.1, 50.4], [8.2, 50.4]]),
    province("munich", "#5c8fa3", [[9.6, 47.53], [13.0, 47.5], [12.75, 48.1], [13.8, 48.6], [12.6, 49.4], [10.2, 48.6]]),
  ],
  type: "FeatureCollection" as const,
};

const churchSites: Array<MapPoint<{ kind: string }>> = (
  [
    ["cologne-cathedral", "Cologne Cathedral", "cathedral", 50.9413, 6.9583],
    ["aachen-cathedral", "Aachen Cathedral", "cathedral", 50.7748, 6.0839],
    ["speyer-cathedral", "Speyer Cathedral", "cathedral", 49.3172, 8.4412],
    ["freiburg-minster", "Freiburg Minster", "cathedral", 47.9959, 7.8522],
    ["mainz-cathedral", "Mainz Cathedral", "cathedral", 49.999, 8.2742],
    ["trier-cathedral", "Trier Cathedral", "cathedral", 49.7567, 6.6439],
    ["munich-frauenkirche", "Munich Frauenkirche", "cathedral", 48.1386, 11.5738],
    ["berlin-st-hedwig", "St. Hedwig's Cathedral", "cathedral", 52.5163, 13.3949],
    ["hamburg-st-marien", "St. Mary's Cathedral Hamburg", "cathedral", 53.5553, 10.0094],
    ["paderborn-cathedral", "Paderborn Cathedral", "cathedral", 51.7191, 8.7575],
    ["ettenheim-wallfahrtskapelle", "Wallfahrtskapelle Ettenheimmunster", "chapel", 48.2533, 7.8456],
    ["altotting-grace-chapel", "Chapel of Grace Altotting", "chapel", 48.2254, 12.6767],
    ["kevelaer-gnadenkapelle", "Gnadenkapelle Kevelaer", "chapel", 51.5823, 6.2474],
    ["wieskirche", "Pilgrimage Church of Wies", "church", 47.6814, 10.9006],
    ["andernach-maria-himmelfahrt", "Maria Himmelfahrt Andernach", "church", 50.4398, 7.4012],
    ["bamberg-cathedral", "Bamberg Cathedral", "cathedral", 49.8914, 10.8827],
  ] as const
).map(([id, label, kind, latitude, longitude]) => ({
  id,
  label,
  latitude,
  longitude,
  properties: { kind },
}));

const dioceseSeats = {
  features: (
    [
      ["bamberg", "archdiocese", 49.8987, 10.9028],
      ["eichstaett", "diocese", 48.891, 11.1839],
      ["speyer", "diocese", 49.3172, 8.4412],
      ["wuerzburg", "diocese", 49.7913, 9.9534],
      ["berlin", "archdiocese", 52.5163, 13.3949],
      ["dresden-meissen", "diocese", 51.051, 13.7416],
      ["goerlitz", "diocese", 51.1526, 14.9885],
      ["cologne", "archdiocese", 50.9413, 6.9583],
      ["aachen", "diocese", 50.7748, 6.0839],
      ["essen", "diocese", 51.4556, 7.0116],
      ["limburg", "diocese", 50.3879, 8.0677],
      ["muenster", "diocese", 51.9626, 7.6257],
      ["trier", "diocese", 49.7567, 6.6439],
      ["freiburg", "archdiocese", 47.9959, 7.8522],
      ["mainz", "diocese", 49.999, 8.2742],
      ["rottenburg-stuttgart", "diocese", 48.4764, 8.9359],
      ["hamburg", "archdiocese", 53.5553, 10.0094],
      ["hildesheim", "diocese", 52.1506, 9.9474],
      ["osnabrueck", "diocese", 52.2763, 8.0434],
      ["munich-freising", "archdiocese", 48.1386, 11.5738],
      ["augsburg", "diocese", 48.3655, 10.8945],
      ["passau", "diocese", 48.5744, 13.4654],
      ["regensburg", "diocese", 49.0194, 12.0975],
      ["paderborn", "archdiocese", 51.7191, 8.7575],
      ["erfurt", "diocese", 50.9756, 11.0231],
      ["fulda", "diocese", 50.5547, 9.6728],
      ["magdeburg", "diocese", 52.1256, 11.6356],
    ] as const
  ).map(([id, kind, latitude, longitude]) => ({
    geometry: { coordinates: [longitude, latitude] as LngLat, type: "Point" as const },
    id,
    properties: { id, kind },
    type: "Feature" as const,
  })),
  type: "FeatureCollection" as const,
};

const cityPoints: MapPoint[] = (
  [
    ["berlin", "Berlin", 52.52, 13.405],
    ["hamburg", "Hamburg", 53.5511, 9.9937],
    ["munich", "Munich", 48.1351, 11.582],
    ["cologne", "Cologne", 50.9375, 6.9603],
    ["frankfurt", "Frankfurt", 50.1109, 8.6821],
    ["leipzig", "Leipzig", 51.3397, 12.3731],
    ["nuremberg", "Nuremberg", 49.4521, 11.0767],
    ["hanover", "Hanover", 52.3759, 9.732],
  ] as const
).map(([id, label, latitude, longitude]) => ({ id, label, latitude, longitude }));

/** The demo/RendererComparison point set: 8 hubs × 44 points. */
const comparisonPoints: MapPoint[] = (() => {
  const hubs = [
    [13.405, 52.52, "berlin"],
    [9.1829, 48.7758, "stuttgart"],
    [11.582, 48.1351, "munich"],
    [9.9937, 53.5511, "hamburg"],
    [6.9603, 50.9375, "cologne"],
    [16.3738, 48.2082, "vienna"],
    [8.5417, 47.3769, "zurich"],
    [14.4378, 50.0755, "prague"],
  ] as const;
  return hubs.flatMap(([longitude, latitude, hub]) =>
    Array.from({ length: 44 }, (_, index) => {
      const angle = index * 2.399963229728653;
      const distance = 0.05 + (index % 11) * 0.035;
      return {
        id: `${hub}-${index}`,
        label: `${hub} ${index + 1}`,
        latitude: latitude + Math.sin(angle) * distance,
        longitude: longitude + Math.cos(angle) * distance * 1.35,
      };
    }),
  );
})();

type AlpineFeature = {
  geometry: { coordinates: unknown; type: string };
  properties: Record<string, string | number | undefined>;
  type: "Feature";
};

/** One stable collection: a new object per render would make layers rebuild their data. */
function alpineLines() {
  return (alpineLineCache.collection ??= buildAlpineLines());
}

/** Rivers, roads and borders of the Natural Earth extract, with stable ids for picking. */
function buildAlpineLines() {
  return {
    features: (alpineForeland.features as AlpineFeature[]).flatMap((feature, index) => {
      const { layer, ...properties } = feature.properties;
      if (layer !== "water_lines" && layer !== "streets" && layer !== "boundaries") return [];
      return [{ ...feature, id: `${layer}-${index}`, properties: { kind: "boundary", ...properties } }];
    }),
    type: "FeatureCollection" as const,
  } as unknown as Parameters<typeof GeoJsonLayer>[0]["featureCollection"];
}

const LINE_STYLES: Record<string, { lineColor: string; lineOpacity: number; lineWidth: number }> = {
  motorway: { lineColor: "#c2410c", lineOpacity: 0.9, lineWidth: 4 },
  primary: { lineColor: "#ea580c", lineOpacity: 0.85, lineWidth: 2.5 },
  river: { lineColor: "#1d4ed8", lineOpacity: 0.9, lineWidth: 2 },
  secondary: { lineColor: "#a16207", lineOpacity: 0.75, lineWidth: 1.5 },
  boundary: { lineColor: "#7e22ce", lineOpacity: 0.7, lineWidth: 1.2 },
};

const PLACES = {
  alexandria: [29.92, 31.2],
  antioch: [36.16, 36.2],
  carthage: [10.32, 36.85],
  constantinople: [28.97, 41.01],
  milan: [9.19, 45.46],
  ravenna: [12.2, 44.42],
  rome: [12.4964, 41.9028],
} satisfies Record<string, LngLat>;

/** Source-transfer flows of a late-antique corpus (historical-source-atlas#64 shape). */
const atlasFlows = (
  [
    ["alexandria-rome", "alexandria", "rome", 14],
    ["constantinople-ravenna", "constantinople", "ravenna", 9],
    ["antioch-constantinople", "antioch", "constantinople", 6],
    ["carthage-rome", "carthage", "rome", 4],
    ["rome-milan", "rome", "milan", 3],
  ] as const
).map(([id, from, to, weight]) => ({
  from: PLACES[from] as LngLat,
  id,
  metrics: { weight },
  to: PLACES[to] as LngLat,
}));

/** Manuscript witnesses around each place; they cluster at the Atlas zoom. */
const atlasEntities: MapPoint[] = Object.entries(PLACES).flatMap(([place, [longitude, latitude]], hub) =>
  Array.from({ length: 4 + hub * 2 }, (_, index) => {
    const angle = index * 2.399963229728653;
    const distance = 0.08 + (index % 5) * 0.06;
    return {
      id: `${place}-witness-${index}`,
      label: `${place} witness ${index + 1}`,
      latitude: latitude + Math.sin(angle) * distance,
      longitude: longitude + Math.cos(angle) * distance * 1.3,
    };
  }),
);

/** Coarse late-antique dioceses as the Atlas country overlay. */
const romanProvinces = {
  features: [
    province("italia", "#c2410c", [[7.6, 44.1], [9.5, 44.2], [12.3, 44.9], [13.7, 45.7], [12.4, 44.2], [14.2, 42.4], [16.0, 41.4], [18.5, 40.1], [16.6, 38.4], [15.6, 38.0], [15.7, 40.0], [12.6, 41.4], [10.5, 42.9], [8.7, 44.4]]),
    province("macedonia", "#7c3aed", [[19.4, 41.9], [22.5, 42.3], [24.1, 41.0], [22.9, 40.4], [23.3, 39.2], [22.0, 37.0], [21.1, 37.8], [20.2, 39.6]]),
    province("thracia", "#0369a1", [[24.1, 41.0], [26.3, 42.0], [28.0, 42.0], [29.1, 41.2], [26.2, 40.4]]),
    province("africa", "#a16207", [[8.6, 36.9], [10.2, 37.3], [11.1, 36.9], [10.4, 35.6], [11.1, 34.2], [8.2, 34.0]]),
  ],
  type: "FeatureCollection" as const,
};

createRoot(document.getElementById("root")!).render(<App />);

type AlpineLineProperties = Record<string, string | number | undefined>;

/** `line-dash-caps-joins` (#322): MapLibre `line-cap`, `line-join` and `line-dasharray`. */
const DASHED_LINE_CLASSES: Array<{
  filter: (properties: AlpineLineProperties) => boolean;
  layer: string;
  style: GeoJsonLayerStyle;
}> = [
  {
    filter: (properties) => properties.kind === "motorway",
    layer: "motorway",
    style: { lineCap: "square", lineColor: "#c2410c", lineJoin: "bevel", lineOpacity: 1, lineWidth: 6 },
  },
  {
    filter: (properties) => properties.kind === "primary",
    layer: "primary",
    style: { lineCap: "butt", lineColor: "#ea580c", lineDasharray: [3, 1.5], lineJoin: "miter", lineOpacity: 1, lineWidth: 3 },
  },
  {
    filter: (properties) => properties.kind === "river",
    layer: "river",
    style: { lineCap: "round", lineColor: "#1d4ed8", lineDasharray: [0.5, 2], lineJoin: "round", lineOpacity: 1, lineWidth: 4 },
  },
  {
    filter: (properties) => properties.admin_level === 2,
    layer: "boundary",
    style: { lineCap: "butt", lineColor: "#7e22ce", lineDasharray: [4, 2, 1, 2], lineJoin: "miter", lineOpacity: 1, lineWidth: 2.5 },
  },
];

/** `line-pattern` GeoJSON lines (#349): the sprite's `track` and `hatch` along them. */
const PATTERNED_LINE_CLASSES: typeof DASHED_LINE_CLASSES = [
  {
    filter: (properties) => properties.kind === "motorway",
    layer: "motorway",
    style: { lineCap: "butt", lineJoin: "miter", lineOpacity: 1, linePattern: "track", lineWidth: 8 },
  },
  {
    filter: (properties) => properties.kind === "river",
    layer: "river",
    style: { lineCap: "round", lineJoin: "round", lineOpacity: 0.9, linePattern: "hatch", lineWidth: 5 },
  },
];

const dashedLineCache = new Map<string, ReturnType<typeof buildAlpineLines>>();

/** One stable collection per class, so layers do not rebuild their data per render. */
function dashedLines(layer: string, filter: (properties: AlpineLineProperties) => boolean) {
  let collection = dashedLineCache.get(layer);
  if (!collection) {
    const all = alpineLines() as unknown as { features: Array<{ properties: AlpineLineProperties }> };
    collection = {
      features: all.features.filter((feature) => filter(feature.properties)),
      type: "FeatureCollection",
    } as unknown as ReturnType<typeof buildAlpineLines>;
    dashedLineCache.set(layer, collection);
  }
  return collection;
}
