// What the browser host offers and expects: its options, its controller and its observations.
import type { CanvasMapPatternSource } from "./canvas-sprite-images";
import type { MapsFlatRasterRuntimeConfig, MapsRasterTileId } from "./flat-runtime-wasm";
import type {
  MapBounds,
  MapFitBoundsOptions,
  MapViewState,
  MapViewStateChangeReason,
  RasterMapStyle,
} from "./map-display";
import type { MapVectorRenderFrame } from "./map-render-frame";
import type {
  MapScreenInteractionState,
  MapScreenMapPlaneScale,
  MapScreenRenderFrame,
} from "./map-screen-render-frame";
import type { MapsTilePersistenceOptions, MapsTilePersistenceStatus } from "./maps-tile-persistence";
import type { MapsTileset } from "./maps-tileset";
import type {
  MapsTilesetFeature,
  MapsTilesetLayers,
  MapsVectorBasemapStyle,
} from "./maps-tileset-style";
import type { MapsWgpuFrameStats } from "./wgpu-base-map-wasm";

type MapsCanvasFitBoundsOptions = MapFitBoundsOptions & {
  reason?: MapViewStateChangeReason;
};


export type MapsBaseRenderer = "pending" | "wgpu" | "canvas2d";

/**
 * Vector basemap retained on the GPU (WebGPU backend only). Rust decodes and
 * tessellates each tile once; camera frames only update per-tile uniforms. Tiles
 * are drawn above raster tiles and beneath application geometry.
 */
export type MapsRetainedVectorBasemap = {
  evictTile(tile: MapsRasterTileId): void;
  setMaxZoom(maxZoom: number): void;
  /** Style table from `createMapsVectorBasemapStyleTable`. */
  setStyle(table: Float32Array): void;
  /** Retains Shortbread MVT bytes for `tile`; returns the decoded feature count. */
  uploadTile(tile: MapsRasterTileId, bytes: Uint8Array): number;
};

/** Descriptive renderer observations for inspection tooling; not a correctness contract. */
export type MapsRendererStats = Partial<MapsWgpuFrameStats> & {
  backend: MapsBaseRenderer;
  /** Main-thread time of the last base render call (encode + submit), ms. */
  lastRenderMs: number;
  /** Full base renders since the runtime started. */
  renders: number;
  /** Camera frames presented by translating the retained render instead. */
  translatedFrames: number;
  tileset?: {
    descriptor: MapsTileset;
    requests: number;
    decodes: number;
    bucketBuilds: number;
    cacheReuses: number;
    retainedTiles: number;
    retainedBytes: number;
    switchMs: number | null;
    state: string;
    error: string | null;
    /** Present while this Map View opted in to `tilePersistence`. */
    persistence?: MapsTilePersistenceStatus;
  };
};

export type MapsCanvasFlatRuntimeController = {
  /** End browser navigation when a layer takes gesture ownership. */
  cancelNavigation(): void;
  fitBounds(bounds: MapBounds, options?: MapsCanvasFitBoundsOptions): void;
  /**
   * Presents a camera change scheduled for the next animation frame now (`setViewState`,
   * gestures), so a following read sees it. Reads report the presented frame otherwise.
   */
  flushCameraFrame(): void;
  /**
   * Animated `flyTo` (#433) on MapLibre's flight trajectory, presented one camera frame per
   * animation frame with `onViewStateChange(…, "fly-to")`. `durationMs` overrides the
   * speed-derived duration (`0` jumps); prefers-reduced-motion jumps. A later camera command,
   * user pan/zoom/rotate or disposal ends the flight where it is.
   */
  flyTo(viewState: MapViewState, options?: { durationMs?: number }): void;
  getBaseRenderer(): MapsBaseRenderer;
  getRendererStats(): MapsRendererStats;
  /** The GPU-retained vector basemap, or `null` without the WebGPU backend. */
  getRetainedVectorBasemap(): MapsRetainedVectorBasemap | null;
  getViewState(): MapViewState;
  getVisibleBounds(): MapBounds;
  /** Whether the current camera sees the whole world, so a location can repeat across world copies. */
  getVisibleSpansFullWorld(): boolean;
  getVisibleTiles(): MapsRasterTileId[];
  /**
   * The screen-to-map-plane scale at a screen point under a pitched camera, for picking line
   * widths on the map plane as MapLibre does (#386); `null` without pitch.
   */
  mapPlaneScale?(x: number, y: number): MapScreenMapPlaneScale | null;
  project(coordinates: [longitude: number, latitude: number]): { x: number; y: number };
  projectPacked(coordinates: Float64Array): Float64Array;
  /**
   * The rendered features of Tileset `circle` and `symbol` style layers at a viewport point
   * (CSS px), topmost first, as Rust placed and drew them in the last frame (#346), on the
   * WebGPU backend or the Canvas2D fallback alike.
   */
  queryRenderedFeatures(
    point: { x: number; y: number },
    layers: readonly string[],
  ): MapsTilesetFeature[];
  renderApplicationFrame(
    frame: MapScreenRenderFrame<unknown>,
    interaction?: MapScreenInteractionState,
  ): boolean;
  /**
   * Draws a vector frame of points (#155), polygons (#196), lines and flows (#195) from
   * GPU-retained geometry: Rust lowers longitude/latitude once and camera frames only
   * update uniforms. Labeled circles are retained too; the caller draws their labels
   * (#204). Returns `false` when the frame or backend cannot use the retained path; the
   * caller then projects it.
   */
  renderRetainedApplicationPoints(
    frame: MapVectorRenderFrame<unknown>,
    interaction: MapScreenInteractionState,
    size: { width: number; height: number },
  ): boolean;
  /** Whether retained points are drawn by the live renderer; camera frames then need no layer work. */
  isRetainedApplicationPointsActive(): boolean;
  /** What Canvas patterns are drawn from (#350), `null` until the sprite is decoded. */
  getCanvasPatternSource(): CanvasMapPatternSource | null;
  setViewState(viewState: MapViewState, reason?: MapViewStateChangeReason): void;
  /** Called when the base renderer changes, e.g. WebGPU device loss falls back to Canvas. */
  subscribeBaseRenderer(listener: (renderer: MapsBaseRenderer) => void): () => void;
  unproject(x: number, y: number): [longitude: number, latitude: number];
  /**
   * 3D terrain as the last frame drew it (#352), or `null` on flat ground. `project` and
   * `unproject` above stay on the flat map plane at the height of the camera center.
   */
  terrain(): MapsTerrainSurface | null;
};

export type MapsTerrainSurface = {
  /** Where a viewport point (CSS px) meets the ground; `null` where it shows none. */
  unproject(x: number, y: number): [longitude: number, latitude: number] | null;
  /** Viewport points of packed `longitude, latitude` pairs on the ground; NaN when behind. */
  projectPacked(coordinates: Float64Array): Float64Array;
};

/**
 * Relief of a MapLibre style (#324): the style JSON the renderer reads its `raster-dem`
 * sources, `hillshade` layers and `terrain` from, and every raster source's tile template.
 */
export type MapsRelief = {
  style: string;
  sources: Record<string, { dem: boolean; url: string }>;
};

/** A runtime-owned decoder for tile images; Rust still owns scheduling and tile identity. */
export type MapsTileImageLoader = {
  /** Rust validates and enforces the decoded-image retention and load budgets. */
  limits?: MapsFlatRasterRuntimeConfig["limits"];
  load(url: string, tile: MapsRasterTileId, signal: AbortSignal): Promise<ImageBitmap>;
  dispose(): void;
};

export type MapsBrowserRuntimeOptions = {
  /** Source, bounds and WASM identity are fixed for this host lifetime. */
  mapStyle: RasterMapStyle;
  tileset?: MapsTileset;
  tilesetStyle?: MapsVectorBasemapStyle;
  /** MapLibre `circle`/`symbol` layers drawn over the Tileset, supported by flatRuntime="maps" only. */
  tilesetLayers?: MapsTilesetLayers;
  /**
   * Opt in to keeping downloaded Tileset bytes in browser Cache Storage across sessions.
   * Off by default: without it a Map View never writes to origin storage.
   */
  tilePersistence?: boolean | MapsTilePersistenceOptions;
  /**
   * The map style's `sprite` (#323): a URL whose `[@2x].json` index and `.png` sheet hold
   * the images `fill-pattern` and `line-pattern` name, for tileset layers and GeoJSON shapes alike.
   */
  sprite?: string;
  /**
   * The map style's relief (#324): `hillshade` layers on `raster-dem` sources and `terrain`,
   * drawn by the WebGPU renderer.
   */
  relief?: MapsRelief;
  /** The style's `sky` as JSON (`{"sky": ...}`), or undefined for none. */
  sky?: string;
  /** The style's constant background as JSON, or undefined for the surface default. */
  background?: string;
  tileLimits?: MapsFlatRasterRuntimeConfig["limits"];
  createTileImageLoader?: () => MapsTileImageLoader;
  maxBounds?: MapBounds;
  maxZoom?: number;
  /** Prepare Map Layers before presenting a changed Rust camera. */
  onCameraFrame?: () => void;
  /** 3D terrain was drawn: what stands on it can be placed against this frame. */
  onTerrainFrame?: () => void;
  /**
   * A context menu that is not part of a rotate drag, delivered on release like MapLibre.
   * `client` is the viewport point, `position` the map-relative one.
   */
  onContextMenu?: (context: {
    client: { x: number; y: number };
    coordinates: [longitude: number, latitude: number];
    position: { x: number; y: number };
  }) => void;
  onControllerReady?: (controller: MapsCanvasFlatRuntimeController | null) => void;
  onError?: (error: unknown) => void;
  onReady?: () => void;
  onViewStateChange: (viewState: MapViewState, reason: MapViewStateChangeReason) => void;
  /**
   * CSS px the base canvases extend beyond the viewport on every side (default 128, 0
   * disables). With it, pure pans are presented by translating the retained frame
   * instead of re-rendering. The host positions/sizes the canvases and clips their
   * parent; measure the map container, not the base canvas, for viewport geometry.
   */
  renderMargin?: number;
  viewState: MapViewState;
  wasmPackage?: string;
};
