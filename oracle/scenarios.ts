/**
 * Named MapLibre-oracle parity scenarios (#306). Data-only, so both the browser fixture
 * (`oracle/fixture.tsx`, which renders the layers) and the Node runner (`oracle/run.ts`,
 * which drives and judges them) import it.
 *
 * Every scenario renders through the public `MapView flatRuntime="maplibre" | "maps"` seam
 * with the same style, tiles, camera and data. The runner then checks three gates:
 * a FLIP image diff, identical picked feature ids for the scripted pointer steps (and the
 * same bounds after pan/zoom), and frame time against MapLibre.
 */

export type Gate = "image" | "interaction" | "time";

export type LngLat = [longitude: number, latitude: number];

/** One scripted pointer step. Points are geographic and projected with the initial camera. */
export type Step =
  | { kind: "hover"; at: LngLat; label: string }
  | { kind: "click"; at: LngLat; label: string }
  /** Drag the map by a screen offset, starting at the center or `from` offset of it. */
  | { kind: "pan"; by: [dx: number, dy: number]; from?: [dx: number, dy: number]; label: string }
  /** Wheel at a screen offset from the center; negative deltaY zooms in. */
  | { kind: "wheel"; at: [dx: number, dy: number]; deltaY: number; ticks: number; label: string }
  /** Right-button drag from the center: horizontal rotates the bearing, vertical the pitch. */
  | { kind: "rotate"; by: [dx: number, dy: number]; label: string };

/**
 * A failing gate that is known and owned by a follow-up issue. The runner reports it as a
 * known gap instead of failing CI. If the gate starts passing, CI fails until the entry is
 * removed, so this list can only shrink. The gate thresholds themselves never move.
 */
export type KnownGap = { gate: Gate; issue: number; reason: string };

/**
 * A capability MapLibre renders and Maps does not implement at all. The runner renders only
 * the MapLibre reference, so the report shows the target, and reports the scenario as
 * unsupported with its issue. It claims no Maps gate.
 */
export type Unsupported = { issue: number; reason: string };

/**
 * What draws under the application layers:
 * - `geographic` / `zoom-tinted`: generated raster tiles (`oracle/tiles.ts`);
 * - `vector`: Shortbread MVT built from `oracle/data/alpine-foreland.json`
 *   (`oracle/vector-tiles.ts`), styled by the Maps class palette: `tileset` on Maps and the
 *   equivalent data-driven MapLibre style on MapLibre;
 * - `style`: a style built by the fixture: MapLibre-only when unsupported, otherwise both
 *   runtimes read the same object (relief, background-only).
 */
export type Basemap = "geographic" | "zoom-tinted" | "vector" | "style";

export type Camera = { center: LngLat; zoom: number; bearing?: number; pitch?: number };

export type Scenario = {
  name: string;
  /** What the scenario proves, in one line. */
  capability: string;
  /** The real consumer journey or merged change it mirrors. */
  origin: string;
  camera: Camera;
  size: { width: number; height: number };
  basemap: Basemap;
  steps: Step[];
  knownGaps: KnownGap[];
  unsupported?: Unsupported;
  /** The basemap has no tiles at all, so readiness cannot wait for any (background-only). */
  tileFree?: boolean;
  /** The MapLibre style's `sky`, for raster basemaps. */
  sky?: Record<string, unknown>;
  /** The Canvas2D lane (`bun run oracle -- --canvas`, #346); absent: the shared limits. */
  canvas?: CanvasLane;
};

/**
 * A scenario on the Canvas2D lane. Canvas antialiasing (Canvas2D raster edges, one CPU
 * rasterization pass, 8-bit rounding once) is not the GPU's, so a scenario may record a
 * measured FLIP tolerance above the shared limits; known gaps work as on the WebGPU lane.
 */
export type CanvasLane = {
  flipMeanMax?: number;
  flipP99Max?: number;
  knownGaps?: KnownGap[];
};

/**
 * North-up, unpitched cameras project steps with Web Mercator math and compare bounds.
 * Rotated or pitched ones pick at MapLibre's projected pixel and compare view states.
 */
export function isNorthUp(camera: Camera) {
  return !camera.bearing && !camera.pitch;
}

/** FLIP limits, as in render-engine: mean and 99th-percentile per-pixel error. */
export const FLIP_MEAN_MAX = 0.005;
export const FLIP_P99_MAX = 0.05;
/**
 * The frame-time target: at most this many times MapLibre's. Reported on a hardware GPU, not
 * blocking until the owner restores the gate (#343, 2026-11-17).
 */
export const FRAME_TIME_MARGIN = 1.1;

/** One timed round in the fixture: untimed warm-up, then back-to-back frame batches. */
export type FrameTiming = {
  batchFrames: number;
  batches: number;
  /** Frames per camera orbit (the path both runtimes follow). */
  orbitFrames: number;
  warmupFrames: number;
  warmupMs: number;
};
/** Bounds after pan/zoom agree when every edge is within this many screen pixels. */
export const BOUNDS_TOLERANCE_PX = 1;

/** Tiles are served by the runner (`oracle/tiles.ts`) through request interception. */
export const TILE_ORIGIN = "https://oracle-tiles.invalid";

export const DEAD_SEA_SCROLLS: LngLat = [35.458, 31.741];
export const KEVELAER_CHAPEL: LngLat = [6.2474, 51.5823];
/** On Natural Earth lines in `oracle/data/alpine-foreland.json`, ≥ 12 px from other lines at z8. */
export const MOTORWAY_VERTEX: LngLat = [9.0467, 47.6013];
export const RHINE_POINT: LngLat = [8.51405, 47.58135];

const MAP_SIZE = { height: 480, width: 720 };

/**
 * Scenes that leave Maps at Chromium's WebGPU canvas floor (#343). On the RTX 3060 Ti
 * (Chrome 156, Vulkan; docs/evidence/oracle-frame-time-rtx3060ti-2026-11-16.md) Maps takes
 * 0.8–1.0 ms per uncapped frame in every one of them, the same as `background-only`, which
 * draws nothing but a background (0.81 ms). MapLibre's WebGL frames take 0.3–0.7 ms there.
 * A documented exception, not a claim of frame-time parity.
 */
const FRAME_TIME_GAP: KnownGap = {
  gate: "time",
  issue: 343,
  reason: "WebGPU canvas presentation floor (about 1.0 ms per frame) above MapLibre's WebGL frame",
};

/** A drag on the ground, a drag and a wheel over the sky, with the horizon in view. */
const SKY_POINTER_STEPS: Step[] = [
  { by: [-100, 40], kind: "pan", label: "drag pan on the ground" },
  { by: [-100, 40], from: [0, -230], kind: "pan", label: "drag pan over the sky" },
  { at: [0, -230], deltaY: -120, kind: "wheel", label: "wheel zoom over the sky", ticks: 2 },
];

export const scenarios: Scenario[] = [
  {
    camera: { center: DEAD_SEA_SCROLLS, zoom: 5 },
    capability: "single source point: hover, select, clear, pan, wheel zoom",
    knownGaps: [FRAME_TIME_GAP],
    name: "source-location",
    origin: "historical-source-atlas#63 source-location map (#232)",
    size: MAP_SIZE,
    steps: [
      { at: DEAD_SEA_SCROLLS, kind: "hover", label: "hover the source point" },
      { at: DEAD_SEA_SCROLLS, kind: "click", label: "select the source point" },
      { at: [37.2, 30.4], kind: "click", label: "click empty map (clears selection)" },
      { by: [-140, 90], kind: "pan", label: "drag pan" },
      { at: [60, -40], deltaY: -120, kind: "wheel", label: "wheel zoom in", ticks: 3 },
    ],
    basemap: "geographic",
  },
  {
    camera: { center: [10.4, 51.2], zoom: 5.55 },
    capability: "territory polygons, clustered sites and seat points: select and hover",
    knownGaps: [],
    name: "church-site-discovery",
    origin: "church-atlas#8 site discovery (#232)",
    size: MAP_SIZE,
    steps: [
      { at: KEVELAER_CHAPEL, kind: "hover", label: "hover the Kevelaer chapel" },
      { at: KEVELAER_CHAPEL, kind: "click", label: "select the Kevelaer chapel" },
      { at: [12.4, 49.2], kind: "click", label: "select a diocese territory" },
      { at: [7.6257, 51.9626], kind: "hover", label: "hover the Münster seat" },
      { by: [120, -60], kind: "pan", label: "drag pan" },
      { at: [-80, 30], deltaY: 120, kind: "wheel", label: "wheel zoom out", ticks: 2 },
    ],
    basemap: "geographic",
  },
  {
    camera: { center: [10.3, 50.4], zoom: 4.6 },
    capability: "raster tile zoom level and parent/child crossfade end state (#303)",
    knownGaps: [FRAME_TIME_GAP],
    name: "zoom-crossfade",
    origin: "maps#303 zoom-gap crossfade",
    size: MAP_SIZE,
    steps: [
      {
        at: [0, 0],
        deltaY: -120,
        kind: "wheel",
        label: "wheel zoom in across a tile level",
        ticks: 4,
      },
      { by: [-200, 0], kind: "pan", label: "drag pan" },
    ],
    basemap: "zoom-tinted",
  },
  {
    camera: { center: [11.2, 50.6], zoom: 5.2 },
    capability: "point labels placed on their points",
    knownGaps: [FRAME_TIME_GAP],
    name: "labels",
    origin: "PointLayer getPointLabel",
    size: MAP_SIZE,
    steps: [
      { at: [13.405, 52.52], kind: "hover", label: "hover Berlin" },
      { at: [11.582, 48.1351], kind: "click", label: "select Munich" },
    ],
    basemap: "geographic",
  },
  {
    camera: { center: [10.3, 50.4], zoom: 4.4 },
    capability: "density clusters: placement, counts, cluster and point picking",
    knownGaps: [],
    name: "clusters",
    origin: "demo/RendererComparison cluster journey",
    size: MAP_SIZE,
    steps: [
      { at: [13.405, 52.52], kind: "hover", label: "hover the Berlin cluster" },
      { at: [9.1829, 48.7758], kind: "click", label: "select the Stuttgart cluster" },
      { at: [-70, 20], deltaY: -120, kind: "wheel", label: "wheel zoom in", ticks: 3 },
    ],
    basemap: "geographic",
  },
  // ---- #320: vector tiles, lines, rotation, Atlas flows, and what Maps lacks ----
  {
    basemap: "vector",
    camera: { center: [9.0, 47.3], zoom: 7.6 },
    capability: "Shortbread MVT fills and lines, class palette by feature kind (lake/glacier)",
    knownGaps: [FRAME_TIME_GAP],
    name: "vector-tiles",
    origin: "Maps Tileset (#268); osmshrink#10 OSM preview (#232)",
    size: MAP_SIZE,
    steps: [
      { by: [160, -80], kind: "pan", label: "drag pan" },
      { at: [-60, 40], deltaY: -120, kind: "wheel", label: "wheel zoom in", ticks: 3 },
    ],
  },
  {
    basemap: "geographic",
    camera: { center: [9.0, 47.4], zoom: 8 },
    capability: "GeoJSON lines: width, colour and opacity per feature, round caps and joins",
    knownGaps: [FRAME_TIME_GAP],
    name: "line-styles",
    origin: "GeoJsonLayer getFeatureStyle lines; tlm-deutschland#235 venue routes (#232)",
    size: MAP_SIZE,
    steps: [
      { at: MOTORWAY_VERTEX, kind: "hover", label: "hover a motorway" },
      { at: RHINE_POINT, kind: "click", label: "select the Rhine" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
    ],
  },
  {
    basemap: "geographic",
    camera: { bearing: 35, center: [10.4, 51.2], zoom: 5.55 },
    capability: "rotated camera: raster, polygons and points; pick and rotate/pan/zoom",
    knownGaps: [],
    name: "bearing",
    origin: "church-atlas#8 site discovery with a rotated map (#232)",
    size: MAP_SIZE,
    steps: [
      { at: KEVELAER_CHAPEL, kind: "hover", label: "hover the Kevelaer chapel" },
      { at: [12.4, 49.2], kind: "click", label: "select a diocese territory" },
      { by: [80, 0], kind: "rotate", label: "right-drag rotate" },
      { by: [120, -60], kind: "pan", label: "drag pan" },
      { at: [-80, 30], deltaY: 120, kind: "wheel", label: "wheel zoom out", ticks: 2 },
    ],
  },
  {
    basemap: "geographic",
    camera: { bearing: -20, center: [10.4, 51.2], pitch: 50, zoom: 5.55 },
    capability: "pitched camera: minified far tiles, polygons and points; pick and pan",
    knownGaps: [],
    name: "pitch",
    origin:
      "church-atlas#8 site discovery with a pitched map (#232); camera #328; mipmaps #314; fill outlines #331",
    size: MAP_SIZE,
    steps: [
      { at: [7.6257, 51.9626], kind: "hover", label: "hover the Münster seat" },
      { at: [12.4, 49.2], kind: "click", label: "select a diocese territory" },
      { by: [-100, 40], kind: "pan", label: "drag pan" },
    ],
  },
  // No hover or click steps: MapLibre's `queryRenderedFeatures` returns nothing for a point
  // with the horizon in view (`maxPitchScaleFactor` goes negative), so its hover is empty on
  // the whole map there while Maps hit-tests the ground correctly (#379).
  {
    basemap: "zoom-tinted",
    camera: { bearing: -20, center: [10.4, 51.2], pitch: 75, zoom: 5.55 },
    capability:
      "horizon in view: the band above it shows the page; pan and wheel starting over the sky hold no ground point",
    knownGaps: [FRAME_TIME_GAP],
    name: "steep-pitch-horizon",
    origin: "sky above the horizon and pointer input over it (#379)",
    size: MAP_SIZE,
    steps: SKY_POINTER_STEPS,
  },
  {
    basemap: "zoom-tinted",
    camera: { bearing: -20, center: [10.4, 51.2], pitch: 85, zoom: 5.55 },
    capability: "the steepest pitch: a wide band above the horizon; pointer input over the sky",
    knownGaps: [FRAME_TIME_GAP],
    name: "steep-pitch-horizon-85",
    origin: "sky above the horizon and pointer input over it (#379)",
    size: MAP_SIZE,
    steps: SKY_POINTER_STEPS,
  },
  {
    basemap: "zoom-tinted",
    camera: { bearing: -20, center: [10.4, 51.2], pitch: 78, zoom: 5.55 },
    capability: "the style's sky above the horizon: sky-color, horizon-color and their blend",
    knownGaps: [FRAME_TIME_GAP],
    name: "steep-pitch-sky",
    origin: "sky above the horizon and pointer input over it (#379)",
    size: MAP_SIZE,
    sky: { "horizon-color": "#f6e7c1", "sky-color": "#3a7bd5", "sky-horizon-blend": 0.6 },
    steps: [],
  },
  {
    basemap: "zoom-tinted",
    camera: { bearing: -20, center: [10.4, 51.2], pitch: 65, zoom: 5.55 },
    capability:
      "pitch above maxConstantZoomPitch: frustum-culled raster cover with far tiles from lower zooms; pan",
    knownGaps: [FRAME_TIME_GAP],
    name: "steep-pitch",
    origin: "pitched tile covering (#332), follow-up to the pitched camera (#328)",
    size: MAP_SIZE,
    steps: [{ by: [-100, 40], kind: "pan", label: "drag pan" }],
  },
  {
    basemap: "geographic",
    camera: { center: [19, 39.5], zoom: 3.9 },
    capability: "weighted flows with direction and endpoints, clustered entities, country overlay",
    knownGaps: [],
    name: "atlas-flows",
    origin: "historical-source-atlas#64 full Atlas map (#232)",
    size: MAP_SIZE,
    steps: [
      // Points on the straight (Mercator) flow segments.
      { at: [20.337, 37.2712], kind: "hover", label: "hover the Alexandria-Rome flow" },
      { at: [22.262, 42.3965], kind: "click", label: "select the Constantinople-Ravenna flow" },
      { at: [12.4964, 41.9028], kind: "hover", label: "hover the Rome cluster" },
      { at: [-60, 30], deltaY: -120, kind: "wheel", label: "wheel zoom in", ticks: 2 },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [8.6, 47.3], zoom: 7.8 },
    capability: "symbol layer: SDF glyph labels, data-driven size, halo, collision",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbols",
    origin: "Milestone E cartography (#80); place labels on any vector basemap; Tileset style layers #321",
    size: MAP_SIZE,
    steps: [
      { at: [8.674, 47.3819], kind: "hover", label: "hover the Zürich label" },
      { at: [7.467, 46.9167], kind: "hover", label: "hover the Bern dot" },
      { at: [9.4676, 47.5732], kind: "hover", label: "hover the Bodensee label on its pole" },
      { at: [8.0, 46.75], kind: "hover", label: "hover nothing" },
      { at: [8.5481, 47.3819], kind: "click", label: "select the Zürich dot" },
      { at: [7.67, 47.5804], kind: "click", label: "select the Basel label" },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [8.6, 47.3], zoom: 7.8 },
    capability:
      "symbol icons from the sprite: plain (NEAREST, pixel ratio 2), SDF with color and halo, joint text/icon collision",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-icons",
    origin: "Milestone E cartography (#80): POI and capital icons on any vector basemap; symbol icons (#346)",
    size: MAP_SIZE,
    steps: [
      { at: [9.5149, 47.135], kind: "hover", label: "hover the Vaduz star" },
      { at: [8.5464, 47.3471], kind: "hover", label: "hover the Zürich name under its icon" },
      { at: [9.4645, 47.5859], kind: "click", label: "select the Bodensee icon" },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [8.6, 47.3], zoom: 7.4 },
    capability:
      "zoom-dependent symbols: camera and composite text-size and icon-size, camera and composite text/icon paint, stepped sizes",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-zoom",
    origin: "Milestone E cartography (#80): labels that grow with the zoom on any vector basemap; symbol sizes and paint (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -25, center: [8.9, 47.55], zoom: 8.3 },
    capability:
      "line labels: symbol-placement line and line-center, glyphs along rotated lines, keep-upright, offsets, collision circles",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-lines",
    origin: "Milestone E cartography (#80): river and road names along their lines; line placement (#346)",
    size: MAP_SIZE,
    steps: [
      { at: [9.2484, 47.6513], kind: "hover", label: "hover the Rhein along the lake" },
      { at: [8.4822, 47.5846], kind: "hover", label: "hover the Rhin label" },
      { at: [8.962, 47.6027], kind: "click", label: "select a motorway label" },
    ],
  },
  {
    basemap: "vector",
    camera: { bearing: -40, center: [8.9, 47.55], pitch: 45, zoom: 8.3 },
    capability: "line labels on the pitched map plane (text-pitch-alignment map): perspective sizes and gamma",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-lines-pitch",
    origin: "Milestone E cartography (#80): river and road names along their lines under a pitched camera (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -25, center: [8.9, 47.55], zoom: 8.3 },
    capability:
      "icons along lines (map-aligned boxes, icon-offset), icon-text-fit over stretchX/stretchY/content, icon-rotate, text-rotate, icon/text-translate",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-icon-lines",
    origin: "Milestone E cartography (#80): river arrows, road shields and turned place markers; icon extras (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -40, center: [8.9, 47.55], pitch: 45, zoom: 8.3 },
    capability: "icons along lines on the pitched map plane: projected collision boxes, perspective sizes",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-icon-lines-pitch",
    origin: "Milestone E cartography (#80): river arrows and road shields under a pitched camera (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { center: [8.6, 47.3], zoom: 7.8 },
    capability:
      "variable text anchors: text-variable-anchor, text-variable-anchor-offset, text-radial-offset, auto justification, icon-text-fit moving with the chosen anchor",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-variable-anchors",
    origin: "Milestone E cartography (#80): place labels that shift around their point; variable anchors (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -30, center: [8.6, 47.3], pitch: 40, zoom: 7.8 },
    capability: "variable text anchors under a pitched and turned camera: shifts scaled by the perspective ratio",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-variable-anchors-pitch",
    origin: "Milestone E cartography (#80): place labels that shift around their point under pitch (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -35, center: [8.75, 47.05], zoom: 7.8 },
    capability:
      "point symbols aligned with the map: text-rotation-alignment and icon-rotation-alignment map on point placement, viewport-glyph, variable anchors turning with the map",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-alignment",
    origin: "Milestone E cartography (#80): names and markers that turn with the map (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -35, center: [8.75, 47.05], pitch: 50, zoom: 8 },
    capability:
      "point symbols pitched with the map: text-pitch-alignment and icon-pitch-alignment map, projected collision boxes, map-plane perspective sizes",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-alignment-pitch",
    origin: "Milestone E cartography (#80): names and markers that lie on the pitched map (#346)",
    size: MAP_SIZE,
    steps: [
      { at: [8.28, 47.0504], kind: "hover", label: "hover the Luzern icon turned with the map" },
      { at: [7.467, 46.9167], kind: "hover", label: "hover the Bern star on the map" },
      { at: [8.5481, 47.3819], kind: "click", label: "select the Zürich icon" },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [8.6, 47.4], zoom: 7.2 },
    capability:
      "symbol-sort-key: placement priority across tiles, overlapping symbols drawn by key across tiles",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-sort-key",
    origin: "Milestone E cartography (#80): major roads and large places win the label space (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: 160, center: [8.6, 47.4], zoom: 7.2 },
    capability:
      "symbol-z-order under a turned camera: overlapping symbols drawn top-down (auto), viewport-y placement bottom-up, source order",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-z-order",
    origin: "Milestone E cartography (#80): stacked markers that overlap in screen order (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -25, center: [8.6, 47.3], zoom: 7.6 },
    capability:
      "zoom-dependent and data-driven variable anchors (text-variable-anchor step, text-variable-anchor-offset per feature and interpolated), text/icon-translate and translate anchors at the camera zoom",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-zoom-anchors",
    origin: "Milestone E cartography (#80): place labels whose anchors and offsets follow the zoom and the place (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: -20, center: [7.598, 47.573], zoom: 13.45 },
    capability:
      "symbols past the source maxzoom (12): laid out again at the overscaled tile zoom, with symbol-spacing, line anchors, zoom-dependent sizes and zoom-dependent text-field",
    knownGaps: [FRAME_TIME_GAP],
    name: "symbol-overscaled",
    origin: "Milestone E cartography (#80): street-level labels over a tileset whose tiles stop at a lower zoom (#346)",
    size: MAP_SIZE,
    steps: [{ at: [7.59, 47.5804], kind: "hover", label: "hover the Basel label" }],
  },
  {
    basemap: "vector",
    camera: { bearing: 30, center: [7.599, 47.5665], zoom: 19.4 },
    capability:
      "symbols four zooms below the map's maxzoom (22): source tiles sliced to zoom 18, then laid out again at the overscaled tile zoom 19",
    knownGaps: [],
    name: "symbol-overscaled-deep",
    origin: "Milestone E cartography (#80): a river name at building zoom over a tileset that stops at zoom 12 (#346)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { center: [9.0, 47.3], zoom: 7.6 },
    capability: "line layer: line-dasharray, caps, joins over Tileset vector tiles",
    knownGaps: [FRAME_TIME_GAP],
    name: "tileset-lines",
    origin: "Milestone D vector style (#79): boundary and track styling; Tileset style layers (#322)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "geographic",
    camera: { center: [9.0, 47.4], zoom: 8 },
    capability: "GeoJSON lines: line-dasharray, butt/round/square caps, miter/bevel/round joins",
    knownGaps: [FRAME_TIME_GAP],
    name: "line-dash-caps-joins",
    origin: "Milestone D vector style (#79): boundary and track styling (#322)",
    size: MAP_SIZE,
    steps: [
      { at: MOTORWAY_VERTEX, kind: "hover", label: "hover a square-capped motorway" },
      { at: RHINE_POINT, kind: "click", label: "select the dashed Rhine" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [8.4, 46.75], zoom: 8.4 },
    capability: "fill-pattern from a sprite: tileset fill layer and GeoJSON fills, with outlines",
    knownGaps: [FRAME_TIME_GAP],
    name: "fill-pattern",
    origin: "Milestone D vector style (#79): glacier/wetland hatching; sprites and patterns (#323)",
    size: MAP_SIZE,
    steps: [
      { at: [8.85, 46.94], kind: "hover", label: "hover the hatched hexagon" },
      { at: [7.87, 46.76], kind: "click", label: "select the hatched frame" },
      { at: [8.02, 46.76], kind: "click", label: "click the frame's hole (clears selection)" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
      { at: [40, -30], deltaY: -120, kind: "wheel", label: "wheel zoom in across zoom 9", ticks: 3 },
    ],
  },
  {
    basemap: "vector",
    camera: { center: [9.0, 47.4], zoom: 8 },
    capability:
      "line-pattern from a sprite: tileset line layers (constant and data-driven) and GeoJSON lines",
    knownGaps: [FRAME_TIME_GAP],
    name: "line-pattern",
    origin: "Milestone D vector style (#79): rail and border styling; line patterns (#349)",
    size: MAP_SIZE,
    steps: [
      { at: MOTORWAY_VERTEX, kind: "hover", label: "hover a track-patterned motorway" },
      { at: RHINE_POINT, kind: "click", label: "select the hatched Rhine" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
      { at: [40, -30], deltaY: -120, kind: "wheel", label: "wheel zoom in", ticks: 3 },
    ],
  },
  {
    basemap: "vector",
    camera: { bearing: -25, center: [8.4, 46.75], pitch: 50, zoom: 8.4 },
    capability:
      "fill-pattern under a pitched camera: tileset fill layer and GeoJSON fills on the projected path, perspective-correct",
    knownGaps: [FRAME_TIME_GAP],
    name: "fill-pattern-pitch",
    origin: "Patterned fills under a pitched camera (#350), follow-up of sprites and patterns (#323)",
    size: MAP_SIZE,
    steps: [
      { at: [8.85, 46.94], kind: "hover", label: "hover the hatched hexagon" },
      { at: [7.87, 46.76], kind: "click", label: "select the hatched frame" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
    ],
  },
  {
    basemap: "vector",
    camera: { bearing: -25, center: [9.0, 47.4], pitch: 50, zoom: 8 },
    capability:
      "line-pattern under a pitched camera: tileset line layers and GeoJSON lines on the projected path, on the map plane",
    knownGaps: [FRAME_TIME_GAP],
    name: "line-pattern-pitch",
    origin: "Patterned lines under a pitched camera (#350), follow-up of line patterns (#349)",
    size: MAP_SIZE,
    steps: [
      { at: MOTORWAY_VERTEX, kind: "hover", label: "hover a track-patterned motorway" },
      { at: RHINE_POINT, kind: "click", label: "select the hatched Rhine" },
      { by: [-120, 60], kind: "pan", label: "drag pan" },
    ],
  },
  {
    basemap: "style",
    camera: { center: DEAD_SEA_SCROLLS, zoom: 5 },
    capability: "a constant background-only style as a tile-free base: pointer input over it",
    knownGaps: [FRAME_TIME_GAP],
    name: "background-only",
    origin: "church-atlas#8 background-only base (#170, #232)",
    tileFree: true,
    size: MAP_SIZE,
    steps: [
      { at: DEAD_SEA_SCROLLS, kind: "hover", label: "hover the source point" },
      { at: DEAD_SEA_SCROLLS, kind: "click", label: "select the source point" },
      { at: [37.2, 30.4], kind: "click", label: "click empty base (clears selection)" },
      { by: [-140, 90], kind: "pan", label: "drag pan" },
    ],
  },
  {
    basemap: "style",
    camera: { center: DEAD_SEA_SCROLLS, zoom: 5 },
    capability: "a translucent constant background over the page behind the map",
    knownGaps: [FRAME_TIME_GAP],
    name: "background-only-translucent",
    origin: "church-atlas#8 background-only base (#170, #232)",
    tileFree: true,
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "style",
    camera: { bearing: 20, center: [9.0, 47.2], zoom: 8 },
    capability: "raster-dem hillshade over a raster basemap, light anchored to the rotated viewport",
    knownGaps: [FRAME_TIME_GAP],
    name: "hillshade",
    origin: "derived hillshade tilesets (#282); raster-dem and hillshade (#324)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "style",
    camera: { bearing: 20, center: [9.0, 47.2], pitch: 55, zoom: 8 },
    capability: "raster-dem hillshade with 3D terrain under a pitched camera",
    knownGaps: [],
    name: "hillshade-terrain",
    origin: "Milestone F terrain (#81); derived hillshade tilesets (#282); raster-dem, hillshade and terrain (#324)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "style",
    camera: { bearing: 20, center: [9.0, 47.2], pitch: 72, zoom: 9 },
    capability: "the style's fog and sky over 3D terrain at a steep pitch",
    knownGaps: [FRAME_TIME_GAP],
    name: "terrain-fog",
    origin: "Terrain fog (#352), after fog over flat ground (#533)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: 20, center: [8.4, 46.75], pitch: 55, zoom: 8.4 },
    capability:
      "layers draped on 3D terrain: vector basemap, tileset lines with dashes, patterned tileset fills and GeoJSON polygons",
    knownGaps: [FRAME_TIME_GAP],
    name: "terrain-drape",
    origin: "Draped layers on terrain (#352), after raster and hillshade on terrain (#324)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: 20, center: [8.4, 46.75], pitch: 55, zoom: 8.4 },
    capability:
      "tileset circles, place labels and labels along lines standing on 3D terrain, collisions included",
    knownGaps: [FRAME_TIME_GAP],
    name: "terrain-symbols",
    origin: "Symbols and circles lifted onto terrain (#352)",
    size: MAP_SIZE,
    steps: [],
  },
  {
    basemap: "vector",
    camera: { bearing: 20, center: [8.4, 46.75], pitch: 55, zoom: 10.4 },
    capability:
      "pan and scroll zoom over 3D terrain hold the ground they grabbed and end with the center on it",
    knownGaps: [FRAME_TIME_GAP],
    name: "terrain-gestures",
    origin: "Pan and zoom anchors on terrain (#352)",
    size: MAP_SIZE,
    steps: [
      { by: [-160, 90], from: [180, 40], kind: "pan", label: "drag sloping ground right of the center" },
      { at: [-170, 60], deltaY: -120, kind: "wheel", label: "zoom in on a slope", ticks: 3 },
      { at: [140, -50], deltaY: 120, kind: "wheel", label: "zoom out from another", ticks: 2 },
      { by: [90, -120], from: [-150, 100], kind: "pan", label: "drag back up the map" },
    ],
  },
  {
    basemap: "vector",
    camera: { bearing: 20, center: [8.4, 46.75], pitch: 55, zoom: 8.4 },
    capability:
      "labelled application points standing on 3D terrain, picked with the draped polygons where they are drawn",
    knownGaps: [FRAME_TIME_GAP],
    name: "terrain-picking",
    origin: "Pointer picking on terrain (#352)",
    size: MAP_SIZE,
    // Close to an edge or a small circle: a pick on the flat plane is several pixels off.
    steps: [
      { at: [8.86, 46.83], kind: "hover", label: "hover the hexagon just inside its southern corner" },
      { at: [8.86, 46.81], kind: "hover", label: "leave it just outside" },
      { at: [8.31, 47.05], kind: "click", label: "select Luzern" },
      { at: [8.55, 47.37], kind: "hover", label: "hover Zürich" },
      { at: [7.94, 46.76], kind: "click", label: "select the frame just outside its hole" },
      { at: [7.96, 46.76], kind: "hover", label: "hover just inside the hole" },
    ],
  },
];

// The Canvas2D lane (#346) records each scenario's Canvas gaps here, owned by #470. Tileset
// style layers draw from the same Rust frame as on WebGPU; these gaps are other Canvas
// fallback subsystems.
const canvasGap = (gate: Gate, reason: string): KnownGap => ({ gate, issue: 470, reason });
/**
 * Rasterization only (measured, rounded up by about 15%): Canvas covers a pixel by area, MapLibre
 * ramps an edge over one pixel, which shows along thin lines and circle outlines. Between zooms
 * Canvas also rounds interpolated raster colors differently, by less than one 8-bit step on
 * average, which FLIP counts over the whole map.
 */
const canvasAntialiasing = (flipMeanMax: number, flipP99Max: number): CanvasLane => ({
  flipMeanMax,
  flipP99Max,
});
const CANVAS_TERRAIN = canvasGap(
  "image",
  "Canvas keeps the ground flat: hillshade is drawn, terrain does not lift it",
);
const canvasLanes: Record<string, CanvasLane> = {
  "atlas-flows": canvasAntialiasing(0.037, 0.2),
  bearing: canvasAntialiasing(0.041, 0.22),
  "church-site-discovery": canvasAntialiasing(0.046, 0.21),
  clusters: canvasAntialiasing(0.034, 0.21),
  "fill-pattern": canvasAntialiasing(0.013, 0.1),
  // The hatching is in phase; distant rows alias differently.
  "fill-pattern-pitch": canvasAntialiasing(0.032, 0.35),
  // Shaded pixels are resampled in 8 bits: nearly all are within one step.
  hillshade: canvasAntialiasing(0.021, 0.05),
  "hillshade-terrain": { knownGaps: [CANVAS_TERRAIN] },
  "terrain-drape": { knownGaps: [CANVAS_TERRAIN] },
  "terrain-fog": { knownGaps: [CANVAS_TERRAIN] },
  "terrain-symbols": { knownGaps: [CANVAS_TERRAIN] },
  "terrain-gestures": {
    knownGaps: [
      CANVAS_TERRAIN,
      canvasGap("interaction", "Canvas keeps the ground flat, so gestures hold the flat map plane"),
    ],
  },
  "terrain-picking": {
    knownGaps: [
      CANVAS_TERRAIN,
      canvasGap("interaction", "Canvas keeps the ground flat, so it is picked where it lies flat"),
    ],
  },
  labels: canvasAntialiasing(0.033, 0.16),
  "line-dash-caps-joins": canvasAntialiasing(0.012, 0.15),
  // The patterns are in phase; their texels are resampled along the line by Canvas's filter.
  "line-pattern": canvasAntialiasing(0.023, 0.27),
  // Patterned GeoJSON lines also come out up to a pixel heavier under pitch.
  "line-pattern-pitch": canvasAntialiasing(0.036, 0.41),
  "line-styles": canvasAntialiasing(0.01, 0.12),
  pitch: canvasAntialiasing(0.043, 0.27),
  // Distant rows are filtered without the anisotropic mipmaps MapLibre and WebGPU sample.
  "steep-pitch": canvasAntialiasing(0.03, 0.22),
  "steep-pitch-horizon": canvasAntialiasing(0.033, 0.25),
  "steep-pitch-horizon-85": canvasAntialiasing(0.026, 0.23),
  "steep-pitch-sky": canvasAntialiasing(0.036, 0.24),
  "symbol-alignment": canvasAntialiasing(0.007, 0.08),
  "symbol-alignment-pitch": canvasAntialiasing(0.017, 0.19),
  "symbol-icon-lines": canvasAntialiasing(0.006, 0.08),
  "symbol-icon-lines-pitch": canvasAntialiasing(0.012, 0.15),
  "symbol-icons": canvasAntialiasing(0.01, 0.12),
  "symbol-lines": canvasAntialiasing(0.007, 0.08),
  "symbol-lines-pitch": canvasAntialiasing(0.014, 0.17),
  "symbol-sort-key": canvasAntialiasing(0.012, 0.08),
  "symbol-variable-anchors": canvasAntialiasing(0.01, 0.12),
  "symbol-variable-anchors-pitch": canvasAntialiasing(0.014, 0.17),
  "symbol-z-order": canvasAntialiasing(0.011, 0.07),
  "symbol-zoom": canvasAntialiasing(0.01, 0.12),
  "symbol-zoom-anchors": canvasAntialiasing(0.007, 0.08),
  symbols: canvasAntialiasing(0.01, 0.12),
  "tileset-lines": canvasAntialiasing(0.007, 0.08),
  "vector-tiles": canvasAntialiasing(0.01, 0.12),
  "zoom-crossfade": canvasAntialiasing(0.027, 0.05),
};
for (const scenario of scenarios) {
  const lane = canvasLanes[scenario.name];
  if (lane && !scenario.canvas) scenario.canvas = lane;
}

export function findScenario(name: string): Scenario {
  const scenario = scenarios.find((entry) => entry.name === name);
  if (!scenario) throw new Error(`unknown oracle scenario ${name}`);
  return scenario;
}

/** Web Mercator world size in CSS pixels at a zoom (512 px tiles, as MapLibre and Maps use). */
export function worldSize(zoom: number) {
  return 512 * 2 ** zoom;
}

export function project([longitude, latitude]: LngLat, zoom: number): [number, number] {
  const size = worldSize(zoom);
  const sin = Math.sin((latitude * Math.PI) / 180);
  return [
    ((longitude + 180) / 360) * size,
    (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  ];
}

export function unproject([x, y]: [number, number], zoom: number): LngLat {
  const size = worldSize(zoom);
  const n = Math.PI - (2 * Math.PI * y) / size;
  return [(x / size) * 360 - 180, (180 / Math.PI) * Math.atan(Math.sinh(n))];
}

/** Screen point (CSS px inside the map) of a geographic point under a camera. */
export function toScreen(at: LngLat, camera: Scenario["camera"], size: Scenario["size"]) {
  const [cx, cy] = project(camera.center, camera.zoom);
  const [x, y] = project(at, camera.zoom);
  return { x: size.width / 2 + x - cx, y: size.height / 2 + y - cy };
}

/** [west, south, east, north] visible under a north-up camera. */
export function boundsOf(camera: Scenario["camera"], size: Scenario["size"]) {
  const [cx, cy] = project(camera.center, camera.zoom);
  const [west, north] = unproject([cx - size.width / 2, cy - size.height / 2], camera.zoom);
  const [east, south] = unproject([cx + size.width / 2, cy + size.height / 2], camera.zoom);
  return [west, south, east, north] as [number, number, number, number];
}
