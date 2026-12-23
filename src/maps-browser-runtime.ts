import { createMapsTilesetTileReader } from "./maps-tileset-transport";
import {
  createPersistentMapsTilesetTileReader,
  getMapsTileStore,
  type MapsTilePersistenceOptions,
  type MapsTilePersistenceStatus,
} from "./maps-tile-persistence";
import { type MapsTileset } from "./maps-tileset";
import {
  tilesetStyleTable,
  type MapsTilesetFeature,
  type MapsTilesetLayers,
  type MapsVectorBasemapStyle,
} from "./maps-tileset-style";
import { decodeShortbreadTilePixels } from "./vector-tile-wasm";
import { isMapsWebGpuAvailable, preferMapsWasmRendererModule } from "./aggregation-wasm";
import {
  drawPitchedShortbreadTile,
  drawShortbreadTile,
  needsShortbreadBitmaps,
  paintShortbreadTile,
} from "./shortbread-tile-paint";
import { createMapsTerrainGesture } from "./maps-terrain-gesture";
import type { ShortbreadTilePixels } from "./shortbread-tile-pixels";
import { createMapsPointerGesture } from "./canvas-flat-gesture";
import { drawCanvasFog, drawCanvasSky, premultipliedCssColor } from "./canvas-sky";
import type { CanvasMapLinePiece } from "./canvas-map-renderer";
import {
  createCanvasSpriteImages,
  type CanvasMapPatternSource,
  type CanvasSpriteSheet,
} from "./canvas-sprite-images";
import { createMapsScrollZoom } from "./maps-scroll-zoom";
import {
  advanceMapsKineticPan,
  createMapsKineticPanState,
  createMapsPanVelocityTracker,
  type MapsKineticPanState,
  type MapsPanVelocity,
} from "./canvas-flat-inertia";
import {
  alignRasterPlacement,
  drawCanvasRasterTile,
  projectAffineTile,
} from "./canvas-raster-projective";
import { loadMapsCanvasRelief, type MapsCanvasRelief } from "./canvas-relief";
import { loadMapsCanvasStyleLayers, type MapsCanvasStyleLayers } from "./canvas-style-layers-wasm";
import { fadeRasterPlacements } from "./raster-tile-transition";
import {
  areMapsViewStatesEqual,
  createMapsViewStateEchoTracker,
} from "./canvas-flat-view-state-sync";
import {
  normalizeMapMaxZoom,
  resolveTileLayerOptions,
  type MapBounds,
  type MapFitBoundsOptions,
  type MapViewState,
  type MapViewStateChangeReason,
  type RasterMapStyle,
} from "./map-display";
import type {
  MapScreenInteractionState,
  MapScreenMapPlaneScale,
  MapScreenRenderFrame,
} from "./map-screen-render-frame";
import {
  loadMapsFlatRasterRuntime,
  type MapsFlatRasterFrame,
  type MapsFlatRasterRuntime,
  type MapsFlatRasterRuntimeConfig,
  type MapsRasterTileId,
} from "./flat-runtime-wasm";
import type { MapVectorRenderFrame } from "./map-render-frame";
import type {
  MapsRetainedApplicationPoints,
  MapsRetainedApplicationPolygons,
  MapsRetainedApplicationRun,
  MapsRetainedPointChanges,
  MapsRetainedPolygonChanges,
  MapsWgpuApplicationFrame,
} from "./wgpu-application-frame";
import {
  loadMapsWgpuBaseMapRenderer,
  type MapsWgpuBaseMapRenderer,
  type MapsWgpuFrameStats,
} from "./wgpu-base-map-wasm";

const DEFAULT_TILE_SIZE = 256;
const DEFAULT_SOURCE_MAX_ZOOM = 19;
const MAX_MAP_ZOOM = 22;
const DEVICE_LOSS_POLL_MS = 250;
const CANVAS_PROJECTIVE_SUBDIVISIONS = 8;
const MAP_BACKGROUND = "#f9f4ee";
const RASTER_TILE_ACCEPT = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
/**
 * Default overscan of the base canvases beyond the viewport, CSS px per side. Pure pans
 * within it are presented by compositor translation of the retained frame.
 */
const DEFAULT_RENDER_MARGIN = 128;
/**
 * Quiet time without camera motion before a translated frame is re-rendered crisply.
 * Pointer input is not frame-aligned, so a single idle frame is not "motion stopped".
 */
const SETTLE_DELAY_MS = 100;
/** Degrees of bearing per CSS pixel of horizontal mouse-rotate drag (MapLibre-compatible). */
const MOUSE_ROTATE_DEGREES_PER_PX = 0.8;
/** Pointer travel before a right-drag counts as rotation instead of a context-menu click. */
const MOUSE_ROTATE_CLICK_TOLERANCE_PX = 3;
/** A contextmenu arriving this soon after a rotate drag belongs to that drag (Windows order). */
const CONTEXT_MENU_AFTER_ROTATE_MS = 250;

type MapsCanvasFitBoundsOptions = MapFitBoundsOptions & {
  reason?: MapViewStateChangeReason;
};

type ScreenPoint = {
  x: number;
  y: number;
};

type MapsWgpuApplicationFrameFactory = (
  frame: MapScreenRenderFrame<unknown>,
  interaction: MapScreenInteractionState,
) => MapsWgpuApplicationFrame | null;

/**
 * Builders of the GPU-retained application paths, loaded with the wgpu transport: point
 * groups (#155) and shape groups of polygons (#196), lines and direction markers (#195).
 */
/** The upload of a retained group that already holds what the frame needs. */
const retainedGroupUnchanged = () => undefined;

type MapsRetainedPointTransport = {
  runs: (
    frame: MapVectorRenderFrame<unknown>,
    interaction: MapScreenInteractionState,
    options: { draped: boolean; pitched: boolean },
  ) => MapsRetainedApplicationRun[] | null;
  /** Whether a retained group draws as the projected path does under a pitched camera. */
  pitchSafe: (run: MapsRetainedApplicationRun) => boolean;
  frame: (
    runs: readonly MapsRetainedApplicationRun["kind"][],
    width: number,
    height: number,
  ) => MapsWgpuApplicationFrame;
  /** Changed points of a retained point group, or `null` when it must be replaced. */
  pointChanges: (
    previous: MapsRetainedApplicationPoints,
    next: MapsRetainedApplicationPoints,
  ) => MapsRetainedPointChanges | null;
  /** Changed shapes of a retained shape group, or `null` when it must be replaced. */
  polygonChanges: (
    previous: MapsRetainedApplicationPolygons,
    next: MapsRetainedApplicationPolygons,
  ) => MapsRetainedPolygonChanges | null;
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

type MouseRotation = {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  moved: boolean;
  /** Linux/macOS fire contextmenu on press; deliver it on release unless rotated (client px). */
  pendingContextMenu: ScreenPoint | null;
};

type ActiveTileLoad = {
  abort: AbortController;
  tile: MapsRasterTileId;
};

/** Browser resource/input owner. React is an optional lifecycle adapter. */
export function createMapsBrowserRuntime(
  canvas: HTMLCanvasElement,
  fallbackCanvas: HTMLCanvasElement,
  options: MapsBrowserRuntimeOptions,
) {
  let config = { ...options, viewState: copyViewState(options.viewState) };
  const identity = runtimeIdentity(config);
  let source = runtimeTileSource(config);
  const tileImageLoader = options.createTileImageLoader?.();
  const maxBounds = config.maxBounds ? ([...config.maxBounds] as MapBounds) : undefined;
  const wasmPackage = config.wasmPackage;
  // A WebGPU Map View loads the full renderer module; declare it before any loader starts so
  // the flat runtime and other core loaders share that one module instead of also fetching
  // the core module (#305). Without WebGPU every loader uses the smaller core module.
  if (isMapsWebGpuAvailable()) preferMapsWasmRendererModule();
  const renderMargin = normalizeRenderMargin(config.renderMargin);
  const surfaceTranslation = { x: 0, y: 0 };
  let cancelled = false;
  let resizeObserver: ResizeObserver | null = null;
  let disposeFrameSynchronizer: (() => void) | null = null;
  let activeRuntime: MapsFlatRasterRuntime | null = null;
  let activeRenderer: MapsWgpuBaseMapRenderer | null = null;
  let activeController: MapsCanvasFlatRuntimeController | null = null;
  let synchronize: (() => MapsFlatRasterFrame) | null = null;
  let updateTileset: (() => void) | null = null;
  let configureRelief: (() => void) | null = null;
  let emitViewState:
    | ((frame: MapsFlatRasterFrame, reason: MapViewStateChangeReason) => void)
    | null = null;
  const images = new Map<string, ImageBitmap>();
  const loads = new Map<string, ActiveTileLoad>();
  const gesture = createMapsPointerGesture();
  const velocityTracker = createMapsPanVelocityTracker();
  const pointerTimes = new Map<number, number>();
  let mouseRotation: MouseRotation | null = null;
  let lastRotationEnd: { moved: boolean; time: number } | null = null;
  const viewStateEchoTracker = createMapsViewStateEchoTracker();
  let kineticState: MapsKineticPanState | null = null;
  let kineticFrame: number | null = null;
  let kineticLastFrameTime: number | null = null;
  let kineticAnchor: ScreenPoint | null = null;
  let cameraFrame: number | null = null;
  let cameraReason: MapViewStateChangeReason | null = null;
  let cameraCommands: Array<() => void> = [];
  // The in-flight animated `flyTo` (#433): Rust owns its trajectory and state; the host
  // only schedules its frames. `null` when no flight runs.
  let flightFrame: number | null = null;
  let flightStartTime = 0;
  const terrainGesture = createMapsTerrainGesture({
    orientation: () => {
      const { bearing, pitch } = activeController?.getViewState() ?? {};
      return { bearing, pitch };
    },
    renderer: () => (activeController?.terrain() ? activeRenderer : null),
    runtime: () => activeRuntime,
  });
  const scrollZoom = createMapsScrollZoom(() => scheduleCameraFrame("zoom", scrollZoomFrame));

  function assertActive() {
    if (cancelled) throw new Error("Maps browser runtime is disposed.");
  }

  let baseRenderer: MapsBaseRenderer = "pending";
  const baseRendererListeners = new Set<(renderer: MapsBaseRenderer) => void>();
  function setBaseRenderer(backend: MapsBaseRenderer) {
    canvas.dataset.mapBaseRenderer = backend;
    fallbackCanvas.style.visibility = backend === "canvas2d" ? "visible" : "hidden";
    if (backend === baseRenderer) return;
    baseRenderer = backend;
    for (const listener of [...baseRendererListeners]) {
      try {
        listener(backend);
      } catch (error) {
        config.onError?.(error);
      }
    }
  }
  canvas.dataset.flatRuntime = "maps";
  canvas.dataset.mapBaseTiles = "0";
  canvas.style.touchAction = "none";
  fallbackCanvas.style.pointerEvents = "none";
  setBaseRenderer("pending");
  const restoreSurfaceGeometry = applySurfaceGeometry([canvas, fallbackCanvas], renderMargin);

  /** Presents the retained base frame shifted by (x, y) CSS px; compositor-only. */
  function setSurfaceTranslation(x: number, y: number) {
    if (surfaceTranslation.x === x && surfaceTranslation.y === y) return;
    surfaceTranslation.x = x;
    surfaceTranslation.y = y;
    const transform = x === 0 && y === 0 ? "" : `translate(${x}px, ${y}px)`;
    canvas.style.transform = transform;
    fallbackCanvas.style.transform = transform;
  }
  function viewportSize() {
    const surface = getCanvasCssSize(canvas);
    return {
      height: Math.max(1, surface.height - 2 * renderMargin),
      width: Math.max(1, surface.width - 2 * renderMargin),
    };
  }
  function pointerPosition(clientX: number, clientY: number) {
    // The canvas box starts `renderMargin` before the viewport and may be translated.
    const rect = canvas.getBoundingClientRect();
    return {
      x: clientX - rect.left + surfaceTranslation.x - renderMargin,
      y: clientY - rect.top + surfaceTranslation.y - renderMargin,
    };
  }
  function cancelCameraFrame(preserveCommands = false) {
    if (cameraFrame !== null) cancelAnimationFrame(cameraFrame);
    cameraFrame = null;
    if (!preserveCommands) {
      cameraReason = null;
      cameraCommands = [];
      // The camera is placed anew, or its viewport is: nothing is grabbed any more.
      terrainGesture.abandon();
      // A dropped scroll-zoom frame would otherwise leave the gesture waiting forever.
      scrollZoom.reset();
    }
  }

  function applyCameraCommands() {
    const commands = cameraCommands;
    cameraCommands = [];
    for (const command of commands) {
      try {
        command();
      } catch (error) {
        config.onError?.(error);
      }
    }
  }

  function scheduleCameraFrame(reason: MapViewStateChangeReason, command?: () => void) {
    // Queue commands, never a second camera. Until this frame runs, data/hover
    // redraws still project against the camera used by the retained base frame.
    if (command) cameraCommands.push(command);
    cameraReason = reason;
    if (cameraFrame !== null) return;
    cameraFrame = requestAnimationFrame(() => {
      cameraFrame = null;
      presentCameraFrame();
    });
  }

  function presentCameraFrame() {
    const nextReason = cameraReason;
    cameraReason = null;
    const syncFrame = synchronize;
    if (!syncFrame || !nextReason) return;
    try {
      applyCameraCommands();
      emitViewState?.(syncFrame(), nextReason);
    } catch (error) {
      config.onError?.(error);
    }
  }

  /** Ends a gesture over 3D terrain one frame after its last commands were drawn (#352). */
  function endTerrainGesture(reason: MapViewStateChangeReason) {
    if (!terrainGesture.active()) return;
    scheduleCameraFrame(reason, () => scheduleCameraFrame(reason, () => terrainGesture.end()));
  }

  /** A read of the camera sees a scheduled camera change at once, as MapLibre's `jumpTo`. */
  function flushCameraFrame() {
    if (cameraFrame === null) return;
    cancelAnimationFrame(cameraFrame);
    cameraFrame = null;
    presentCameraFrame();
  }

  function cancelKineticPan() {
    if (kineticFrame !== null) {
      cancelAnimationFrame(kineticFrame);
    }
    kineticFrame = null;
    kineticState = null;
    kineticLastFrameTime = null;
    kineticAnchor = null;
    // A new gesture may interrupt inertia before its first tick drains the last
    // drag commands. Return those commands to the normal presentation queue.
    if (cameraCommands.length > 0 && cameraFrame === null) {
      scheduleCameraFrame(cameraReason ?? "pan");
    }
  }

  /** Ends an in-flight `flyTo` on its presented camera; no later frame or callback runs. */
  function cancelFlight() {
    if (flightFrame === null) return;
    cancelAnimationFrame(flightFrame);
    flightFrame = null;
    delete canvas.dataset.mapCameraTransition;
    activeRuntime?.cancelFlight();
  }

  /** A new camera command or user input supersedes camera motion in progress. */
  function interruptCamera() {
    cancelKineticPan();
    cancelFlight();
  }

  function startFlight() {
    flightStartTime = performance.now();
    canvas.dataset.mapCameraTransition = "fly-to";
    flightFrame = requestAnimationFrame(flightTick);
  }

  /** One flight frame: Rust presents the camera at the elapsed time, the host draws it. */
  function flightTick(now: number) {
    flightFrame = null;
    const runtime = activeRuntime;
    const syncFrame = synchronize;
    if (!runtime || !syncFrame) {
      delete canvas.dataset.mapCameraTransition;
      return;
    }
    let running: boolean;
    try {
      running = runtime.advanceFlight(Math.max(0, now - flightStartTime));
    } catch (error) {
      // Rust ended the flight on the last presented camera.
      delete canvas.dataset.mapCameraTransition;
      config.onError?.(error);
      return;
    }
    if (running) flightFrame = requestAnimationFrame(flightTick);
    else delete canvas.dataset.mapCameraTransition;
    try {
      emitViewState?.(syncFrame(), "fly-to");
    } catch (error) {
      config.onError?.(error);
    }
  }

  function startKineticPan(velocity: MapsPanVelocity, anchor: ScreenPoint) {
    cancelKineticPan();
    const initial = createMapsKineticPanState(velocity);
    if (!initial) return;
    // The first kinetic frame drains the final drag commands before inertia.
    cancelCameraFrame(true);

    kineticState = initial;
    kineticLastFrameTime = performance.now();
    kineticAnchor = anchor;

    const tick = (now: number) => {
      kineticFrame = null;
      const state = kineticState;
      const lastFrameTime = kineticLastFrameTime;
      const previousAnchor = kineticAnchor;
      const runtime = activeRuntime;
      const syncFrame = synchronize;
      if (!state || lastFrameTime === null || !previousAnchor || !runtime || !syncFrame) {
        cancelKineticPan();
        return;
      }

      const hadCommands = cameraCommands.length > 0;
      applyCameraCommands();
      cameraReason = null;
      const step = advanceMapsKineticPan(state, now - lastFrameTime);
      kineticState = step.next;
      kineticLastFrameTime = now;

      if (step.deltaX !== 0 || step.deltaY !== 0) {
        const currentAnchor = {
          x: previousAnchor.x + step.deltaX,
          y: previousAnchor.y + step.deltaY,
        };
        try {
          runtime.panBetween(previousAnchor.x, previousAnchor.y, currentAnchor.x, currentAnchor.y);
        } catch (error) {
          cancelKineticPan();
          config.onError?.(error);
          return;
        }
        kineticAnchor = currentAnchor;
      }
      if (hadCommands || step.deltaX !== 0 || step.deltaY !== 0) {
        emitViewState?.(syncFrame(), "pan");
      }

      if (step.next) {
        kineticFrame = requestAnimationFrame(tick);
      } else {
        kineticLastFrameTime = null;
        kineticAnchor = null;
        endTerrainGesture("pan");
      }
    };

    kineticFrame = requestAnimationFrame(tick);
  }

  function handleWheel(event: WheelEvent) {
    event.preventDefault();
    interruptCamera();
    velocityTracker.clear();
    if (!activeRuntime || !synchronize) return;
    const position = pointerPosition(event.clientX, event.clientY);
    scrollZoom.wheel({
      deltaMode: event.deltaMode,
      deltaY: event.deltaY,
      shiftKey: event.shiftKey,
      x: position.x,
      y: position.y,
    });
  }
  /** One scroll-zoom animation frame, run as a camera command. */
  function scrollZoomFrame() {
    const runtime = activeRuntime;
    if (!runtime) return;
    const effectiveMaxZoom = normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM;
    const step = scrollZoom.frame(runtime.zoom(), (zoom) =>
      Math.min(Math.max(zoom, 0), effectiveMaxZoom),
    );
    if (!step) {
      endTerrainGesture("zoom");
      return;
    }
    if (step.zoomDelta !== 0) {
      terrainGesture.zoom(step.around, step.zoomDelta, effectiveMaxZoom);
      runtime.zoomAbout(step.zoomDelta, step.around.x, step.around.y, 0, effectiveMaxZoom);
    }
    if (step.needsFrame) scheduleCameraFrame("zoom", scrollZoomFrame);
    else endTerrainGesture("zoom");
  }

  async function initialize() {
    resizeCanvasBackingStore(canvas);
    resizeCanvasBackingStore(fallbackCanvas);
    const size = viewportSize();
    const initialViewState = copyViewState(config.viewState);
    const currentSource = source;
    const runtime = await loadMapsFlatRasterRuntime(
      {
        bearing: config.viewState.bearing ?? 0,
        center: config.viewState.center,
        height: size.height,
        maxBounds,
        pitch: config.viewState.pitch ?? 0,
        renderMargin,
        limits: config.tileLimits ?? tileImageLoader?.limits,
        source: {
          maxZoom: Math.round(currentSource?.options.maxZoom ?? DEFAULT_SOURCE_MAX_ZOOM),
          minZoom: Math.round(currentSource?.options.minZoom ?? 0),
          tileSize: Math.round(currentSource?.options.tileSize ?? DEFAULT_TILE_SIZE),
        },
        width: size.width,
        zoom: config.viewState.zoom,
      },
      wasmPackage,
    );

    if (cancelled) {
      runtime.dispose();
      return;
    }

    activeRuntime = runtime;
    applySky(runtime);
    applyBackground(runtime);
    let renderer: MapsWgpuBaseMapRenderer | null = null;
    let packApplicationFrame: MapsWgpuApplicationFrameFactory | null = null;
    let retainedPointTransport: MapsRetainedPointTransport | null = null;
    try {
      renderer = await loadMapsWgpuBaseMapRenderer(canvas, wasmPackage);
      const transport = await import("./wgpu-application-frame");
      // One packer per renderer: it reuses its typed transport buffers and paint cache.
      const packer = transport.createMapsWgpuApplicationFramePacker();
      packApplicationFrame = (frame, interaction) => packer.pack(frame, interaction);
      retainedPointTransport = {
        frame: transport.createMapsWgpuRetainedFrame,
        pointChanges: transport.diffMapsRetainedPoints,
        runs: transport.createMapsRetainedApplicationRuns,
        pitchSafe: transport.isMapsRetainedRunPitchSafe,
        polygonChanges: transport.diffMapsRetainedPolygons,
      };
      delete canvas.dataset.mapBaseRendererError;
    } catch (error) {
      canvas.dataset.mapBaseRendererError = error instanceof Error ? error.message : String(error);
      renderer?.dispose();
      renderer = null;
      packApplicationFrame = null;
      retainedPointTransport = null;
    }

    if (cancelled) {
      renderer?.dispose();
      return;
    }

    activeRuntime = runtime;
    activeRenderer = renderer;

    // Loading can span committed configuration and layout changes. Apply the
    // latest request before the first frame/ready notification, not in a
    // React effect that may already have returned while loading.
    if (!areMapsViewStatesEqual(initialViewState, config.viewState)) {
      runtime.setViewState(config.viewState);
    }
    const latestSize = viewportSize();
    if (latestSize.width !== size.width || latestSize.height !== size.height) {
      resizeCanvasBackingStore(canvas);
      resizeCanvasBackingStore(fallbackCanvas);
      renderer?.resize(canvas.width, canvas.height);
      runtime.resize(latestSize.width, latestSize.height);
    }
    setBaseRenderer(renderer ? "wgpu" : "canvas2d");

    const activateCanvasFallback = () => {
      activeRenderer?.dispose();
      activeRenderer = null;
      setBaseRenderer("canvas2d");
    };

    const frameSynchronizer = createFrameSynchronizer({
      loadTile: (url, tile, signal) =>
        tileImageLoader ? tileImageLoader.load(url, tile, signal) : loadRasterTile(url, signal),
      canvas,
      fallbackCanvas,
      images: images,
      loads: loads,
      packApplicationFrame,
      retainedPointTransport,
      renderer: () => activeRenderer,
      renderMargin,
      runtime,
      setSurfaceTranslation,
      source: () => source,
      tileset: () => config.tileset,
      tilesetStyle: () => config.tilesetStyle,
      tilesetLayers: () => config.tilesetLayers,
      mapMaxZoom: () => normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM,
      tilePersistence: () => config.tilePersistence,
      sprite: () => config.sprite,
      relief: () => config.relief,
      wasmPackage,
      onError: (error) => config.onError?.(error),
      onRendererFailure: activateCanvasFallback,
      onCameraFrame: () => config.onCameraFrame?.(),
      onTerrainFrame: () => config.onTerrainFrame?.(),
      // Animation frame request ids are positive: a pending camera frame is truthy.
      busy: () => flightFrame || cameraFrame || kineticFrame,
    });
    const syncFrame = frameSynchronizer.syncFrame;
    disposeFrameSynchronizer = frameSynchronizer.dispose;
    const notifyViewState = (frame: MapsFlatRasterFrame, reason: MapViewStateChangeReason) => {
      const nextViewState = frameViewState(frame);
      viewStateEchoTracker.record(nextViewState);
      config.onViewStateChange(nextViewState, reason);
    };
    const emitConstraintCorrection = (
      frame: MapsFlatRasterFrame,
      reason: MapViewStateChangeReason,
    ) => {
      if (!areMapsViewStatesEqual(frameViewState(frame), config.viewState)) {
        notifyViewState(frame, reason);
      }
    };

    synchronize = syncFrame;
    updateTileset = frameSynchronizer.updateTileset;
    configureRelief = frameSynchronizer.configureRelief;
    emitViewState = notifyViewState;

    const retainedVectorBasemap: MapsRetainedVectorBasemap = {
      evictTile(tile) {
        activeRenderer?.evictVectorTile(tile);
        frameSynchronizer.requestRender();
      },
      setMaxZoom(maxZoom) {
        activeRenderer?.setVectorMaxZoom(maxZoom);
        frameSynchronizer.requestRender();
      },
      setStyle(table) {
        activeRenderer?.setVectorStyle(table);
        frameSynchronizer.requestRender();
      },
      uploadTile(tile, bytes) {
        const renderer = activeRenderer;
        if (!renderer) return 0;
        const features = renderer.uploadVectorTile(tile, bytes);
        frameSynchronizer.requestRender();
        return features;
      },
    };

    const controller: MapsCanvasFlatRuntimeController = {
      fitBounds(bounds, options = {}) {
        assertActive();
        interruptCamera();
        cancelCameraFrame();
        const effectiveMaxZoom =
          options.maxZoom ?? normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM;
        runtime.fitBounds(bounds, options.padding ?? 0, effectiveMaxZoom);
        notifyViewState(syncFrame(), options.reason ?? "fit-bounds");
      },
      flyTo(next, options = {}) {
        assertActive();
        interruptCamera();
        cancelCameraFrame();
        const viewState = copyViewState(next);
        // As MapLibre's `flyTo`, honour prefers-reduced-motion with an immediate jump.
        if (prefersReducedMotion()) {
          scheduleCameraFrame("fly-to", () => runtime.setViewState(viewState));
          return;
        }
        const effectiveMaxZoom = normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM;
        let durationMs: number;
        try {
          durationMs = runtime.flyTo(viewState, options.durationMs, 0, effectiveMaxZoom);
        } catch (error) {
          // An invalid or unsupported flight fails closed: the camera stays where it is.
          config.onError?.(error);
          return;
        }
        // A zero-duration flight already jumped; present it on the next frame as `jumpTo`.
        if (durationMs <= 0) scheduleCameraFrame("fly-to");
        else startFlight();
      },
      getBaseRenderer() {
        return baseRenderer;
      },
      getRendererStats() {
        assertActive();
        return { backend: baseRenderer, ...frameSynchronizer.getStats() };
      },
      getRetainedVectorBasemap() {
        assertActive();
        return activeRenderer ? retainedVectorBasemap : null;
      },
      flushCameraFrame() {
        assertActive();
        flushCameraFrame();
      },
      getViewState() {
        assertActive();
        return frameSynchronizer.getViewState();
      },
      getVisibleBounds() {
        assertActive();
        const bounds = frameSynchronizer.getVisibleBounds();
        return [bounds.west, bounds.south, bounds.east, bounds.north];
      },
      getVisibleSpansFullWorld() {
        assertActive();
        return frameSynchronizer.getVisibleBounds().spansFullWorld;
      },
      getVisibleTiles() {
        assertActive();
        return frameSynchronizer.getVisibleTiles();
      },
      mapPlaneScale(x, y) {
        assertActive();
        return runtime.mapPlaneScale?.(x, y) ?? null;
      },
      project(coordinates) {
        assertActive();
        const [x, y] = runtime.project(coordinates[0], coordinates[1]);
        return { x, y };
      },
      projectPacked(coordinates) {
        assertActive();
        return runtime.projectPacked(coordinates);
      },
      queryRenderedFeatures(point, layers) {
        assertActive();
        if (layers.length === 0) return [];
        if (activeRenderer) return activeRenderer.queryRenderedFeatures(point, layers);
        return frameSynchronizer.queryCanvasStyleLayers(point, layers);
      },
      renderApplicationFrame(frame, interaction = {}) {
        if (cancelled) return false;
        return frameSynchronizer.setApplicationFrame(frame, interaction);
      },
      renderRetainedApplicationPoints(frame, interaction, viewport) {
        if (cancelled) return false;
        return frameSynchronizer.setRetainedApplicationPoints(frame, interaction, viewport);
      },
      getCanvasPatternSource() {
        return cancelled ? null : frameSynchronizer.canvasPatternSource();
      },
      isRetainedApplicationPointsActive() {
        return !cancelled && frameSynchronizer.retainedApplicationPointsActive();
      },
      setViewState(next, reason = "programmatic") {
        assertActive();
        interruptCamera();
        cancelCameraFrame();
        // As MapLibre renders a `jumpTo` on its next frame, the camera change and its frame
        // run on the next animation frame: per-frame camera updates never render
        // synchronously (#343). `flushCameraFrame` presents it at once.
        const viewState = copyViewState(next);
        scheduleCameraFrame(reason, () => runtime.setViewState(viewState));
      },
      subscribeBaseRenderer(listener) {
        baseRendererListeners.add(listener);
        return () => baseRendererListeners.delete(listener);
      },
      cancelNavigation() {
        cancelKineticPan();
        cancelCameraFrame();
        for (const pointer of pointerTimes.keys()) {
          gesture.pointerUp(pointer);
          if (canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
        }
        pointerTimes.clear();
        velocityTracker.clear();
        const rotationPointer = mouseRotation?.pointerId;
        mouseRotation = null;
        if (rotationPointer !== undefined && canvas.hasPointerCapture(rotationPointer)) {
          canvas.releasePointerCapture(rotationPointer);
        }
      },
      unproject(x, y) {
        assertActive();
        return runtime.unproject(x, y);
      },
      terrain() {
        assertActive();
        return frameSynchronizer.terrain();
      },
    };

    activeController = controller;
    resizeObserver = new ResizeObserver(() => {
      cancelKineticPan();
      cancelCameraFrame();
      const nextSize = viewportSize();
      // Assigning a canvas size clears it: the retained frame is gone even when
      // the camera is not (the initial observation, a devicePixelRatio change).
      const baseReset = resizeCanvasBackingStore(canvas);
      const fallbackReset = resizeCanvasBackingStore(fallbackCanvas);
      if (baseReset || fallbackReset) frameSynchronizer.invalidatePixels();
      try {
        if (baseReset) activeRenderer?.resize(canvas.width, canvas.height);
      } catch {
        activateCanvasFallback();
      }
      runtime.resize(nextSize.width, nextSize.height);
      emitConstraintCorrection(syncFrame(), "prop-change");
    });
    resizeObserver.observe(canvas);

    emitConstraintCorrection(syncFrame(), "initial");
    config.onControllerReady?.(controller);
    config.onReady?.();
  }

  function handleContextMenu(event: MouseEvent) {
    event.preventDefault();
    interruptCamera();
    const client = { x: event.clientX, y: event.clientY };
    if (mouseRotation) {
      mouseRotation.pendingContextMenu = client;
      return;
    }
    if (
      lastRotationEnd?.moved &&
      performance.now() - lastRotationEnd.time <= CONTEXT_MENU_AFTER_ROTATE_MS
    ) {
      return;
    }
    emitContextMenu(client);
  }
  function applyBackground(runtime: MapsFlatRasterRuntime) {
    try {
      runtime.setBackgroundStyle(config.background ?? "");
    } catch (error) {
      config.onError?.(error);
    }
  }
  function applySky(runtime: MapsFlatRasterRuntime) {
    try {
      runtime.setSkyStyle(config.sky ?? "");
    } catch (error) {
      config.onError?.(error);
    }
  }
  function emitContextMenu(client: ScreenPoint) {
    const runtime = activeRuntime;
    if (!runtime) return;
    const position = pointerPosition(client.x, client.y);
    let coordinates: [longitude: number, latitude: number];
    try {
      coordinates =
        activeController?.terrain()?.unproject(position.x, position.y) ??
        runtime.unproject(position.x, position.y);
    } catch {
      // A ray above the horizon meets no ground: nothing to open a menu for.
      return;
    }
    try {
      config.onContextMenu?.({ client, coordinates, position });
    } catch (error) {
      config.onError?.(error);
    }
  }
  function isMouseRotateStart(event: PointerEvent) {
    return (
      event.pointerType === "mouse" &&
      (event.button === 2 || (event.button === 0 && event.ctrlKey)) &&
      // Bounded cameras are north-up by contract (Rust rejects rotation there).
      !maxBounds
    );
  }
  function handlePointerDown(event: PointerEvent) {
    if (!activeRuntime) return;
    if (isMouseRotateStart(event)) {
      if (mouseRotation || gesture.pointerCount() > 0) return;
      interruptCamera();
      velocityTracker.clear();
      const position = pointerPosition(event.clientX, event.clientY);
      mouseRotation = {
        pointerId: event.pointerId,
        startX: position.x,
        startY: position.y,
        lastX: position.x,
        moved: false,
        pendingContextMenu: null,
      };
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) return;
    interruptCamera();
    endTerrainGesture("pan");
    velocityTracker.clear();
    pointerTimes.set(event.pointerId, event.timeStamp);
    gesture.pointerDown(event.pointerId, pointerPosition(event.clientX, event.clientY));
    canvas.setPointerCapture(event.pointerId);
  }
  function handleMouseRotateMove(rotation: MouseRotation, event: PointerEvent) {
    const runtime = activeRuntime;
    if (!runtime) return;
    const position = pointerPosition(event.clientX, event.clientY);
    if (
      !rotation.moved &&
      Math.hypot(position.x - rotation.startX, position.y - rotation.startY) <
        MOUSE_ROTATE_CLICK_TOLERANCE_PX
    ) {
      return;
    }
    rotation.moved = true;
    const deltaX = position.x - rotation.lastX;
    rotation.lastX = position.x;
    if (deltaX === 0) return;
    const size = viewportSize();
    // Rotate about the viewport center; dragging above it turns the other way,
    // so the map follows the pointer like a turned disc.
    const direction = position.y < size.height / 2 ? -1 : 1;
    const deltaBearing = deltaX * MOUSE_ROTATE_DEGREES_PER_PX * direction;
    scheduleCameraFrame("rotate", () => {
      runtime.rotateAbout(deltaBearing, size.width / 2, size.height / 2);
    });
  }
  function endMouseRotation(event: PointerEvent, cancelled: boolean) {
    // Clock is performance.now(): contextmenu and pointer event timestamps are
    // not guaranteed to share a time origin across synthetic/trusted input.
    const rotation = mouseRotation;
    if (!rotation || rotation.pointerId !== event.pointerId) return false;
    mouseRotation = null;
    lastRotationEnd = { moved: rotation.moved, time: performance.now() };
    if (!cancelled && !rotation.moved && rotation.pendingContextMenu) {
      emitContextMenu(rotation.pendingContextMenu);
    }
    return true;
  }
  function handlePointerMove(event: PointerEvent) {
    if (mouseRotation?.pointerId === event.pointerId) {
      handleMouseRotateMove(mouseRotation, event);
      return;
    }
    if (!pointerTimes.has(event.pointerId)) return;
    const runtime = activeRuntime;
    const syncFrame = synchronize;
    if (!runtime || !syncFrame) return;

    const previousTime = pointerTimes.get(event.pointerId);
    pointerTimes.set(event.pointerId, event.timeStamp);
    const delta = gesture.pointerMove(
      event.pointerId,
      pointerPosition(event.clientX, event.clientY),
    );
    if (!delta) return;

    try {
      if (delta.type === "pan") {
        if (previousTime !== undefined) {
          velocityTracker.record(delta.deltaX, delta.deltaY, event.timeStamp - previousTime);
        }
        scheduleCameraFrame("pan", () => {
          terrainGesture.grab({ x: delta.previousX, y: delta.previousY });
          runtime.panBetween(delta.previousX, delta.previousY, delta.x, delta.y);
        });
        return;
      }

      velocityTracker.clear();
      const effectiveMaxZoom = normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM;
      const deltaBearing = maxBounds ? 0 : delta.deltaBearing;
      const reason = delta.deltaZoom !== 0 ? "zoom" : deltaBearing !== 0 ? "rotate" : "pan";
      scheduleCameraFrame(reason, () => {
        terrainGesture.grab({ x: delta.previousX, y: delta.previousY });
        if (delta.deltaX !== 0 || delta.deltaY !== 0) {
          runtime.panBetween(delta.previousX, delta.previousY, delta.x, delta.y);
        }
        if (delta.deltaZoom !== 0) {
          runtime.zoomAbout(delta.deltaZoom, delta.x, delta.y, 0, effectiveMaxZoom);
        }
        if (deltaBearing !== 0) {
          runtime.rotateAbout(deltaBearing, delta.x, delta.y);
        }
      });
    } catch (error) {
      velocityTracker.clear();
      config.onError?.(error);
    }
  }
  function handlePointerUp(event: PointerEvent) {
    if (endMouseRotation(event, false)) return;
    if (!pointerTimes.has(event.pointerId)) return;
    const lastMoveTime = pointerTimes.get(event.pointerId);
    pointerTimes.delete(event.pointerId);
    gesture.pointerUp(event.pointerId);

    if (gesture.pointerCount() === 0) {
      const velocity = velocityTracker.release(
        lastMoveTime === undefined ? Number.POSITIVE_INFINITY : event.timeStamp - lastMoveTime,
      );
      if (velocity) {
        startKineticPan(velocity, pointerPosition(event.clientX, event.clientY));
      }
      if (!kineticState) endTerrainGesture("pan");
    } else {
      velocityTracker.clear();
    }
  }
  function handlePointerCancel(event: PointerEvent) {
    if (endMouseRotation(event, true)) return;
    if (!pointerTimes.has(event.pointerId)) return;
    pointerTimes.delete(event.pointerId);
    gesture.pointerUp(event.pointerId);
    velocityTracker.clear();
    cancelKineticPan();
    if (gesture.pointerCount() === 0) endTerrainGesture("pan");
  }
  function update(next: MapsBrowserRuntimeOptions) {
    if (cancelled) return;
    if (
      runtimeIdentity(next) !== identity ||
      next.createTileImageLoader !== options.createTileImageLoader
    ) {
      throw new Error(
        "Source, bounds or WASM changed: dispose and recreate the Maps browser runtime.",
      );
    }
    const previous = config.viewState;
    const previousTileset = config.tileset;
    const previousStyle = config.tilesetStyle;
    const previousLayers = config.tilesetLayers;
    const previousPersistence = JSON.stringify(config.tilePersistence);
    const previousSprite = config.sprite;
    const previousRelief = config.relief;
    const previousSky = config.sky;
    const previousBackground = config.background;
    config = { ...next, viewState: copyViewState(next.viewState) };
    source = runtimeTileSource(config);
    if (previousSprite !== config.sprite) synchronize?.();
    if (previousRelief !== config.relief) {
      configureRelief?.();
      synchronize?.();
    }
    if (previousBackground !== config.background && activeRuntime) {
      applyBackground(activeRuntime);
      synchronize?.();
    }
    if (previousSky !== config.sky && activeRuntime) {
      applySky(activeRuntime);
      synchronize?.();
    }
    if (
      config.tileset &&
      (previousTileset !== config.tileset ||
        previousStyle !== config.tilesetStyle ||
        previousLayers !== config.tilesetLayers ||
        previousPersistence !== JSON.stringify(config.tilePersistence))
    )
      updateTileset?.();
    if (
      !activeController ||
      !activeRuntime ||
      !synchronize ||
      areMapsViewStatesEqual(previous, config.viewState)
    )
      return;
    if (viewStateEchoTracker.acknowledge(config.viewState)) return;
    viewStateEchoTracker.clear();
    interruptCamera();
    cancelCameraFrame();
    activeRuntime.setViewState(config.viewState);
    const frame = synchronize();
    if (!areMapsViewStatesEqual(frameViewState(frame), config.viewState)) {
      emitViewState?.(frame, "prop-change");
    }
  }
  function dispose() {
    if (cancelled) return;
    cancelled = true;
    activeController = null;
    canvas.removeEventListener("wheel", handleWheel);
    resizeObserver?.disconnect();
    disposeFrameSynchronizer?.();
    interruptCamera();
    cancelCameraFrame();
    config.onControllerReady?.(null);
    baseRendererListeners.clear();
    synchronize = null;
    emitViewState = null;
    gesture.clear();
    velocityTracker.clear();
    pointerTimes.clear();
    mouseRotation = null;
    viewStateEchoTracker.clear();
    for (const load of loads.values()) load.abort.abort();
    tileImageLoader?.dispose();
    loads.clear();
    for (const image of images.values()) image.close();
    images.clear();
    activeRenderer?.dispose();
    activeRenderer = null;
    activeRuntime?.dispose();
    activeRuntime = null;
    canvas.removeEventListener("contextmenu", handleContextMenu);
    canvas.removeEventListener("pointerdown", handlePointerDown);
    canvas.removeEventListener("pointermove", handlePointerMove);
    canvas.removeEventListener("pointerup", handlePointerUp);
    canvas.removeEventListener("pointercancel", handlePointerCancel);
    restoreSurfaceGeometry();
  }
  canvas.addEventListener("wheel", handleWheel, { passive: false });
  canvas.addEventListener("contextmenu", handleContextMenu);
  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerUp);
  canvas.addEventListener("pointercancel", handlePointerCancel);
  const ready = initialize().catch((error: unknown) => {
    if (!cancelled) {
      const onError = config.onError;
      dispose();
      onError?.(error);
    }
  });
  return {
    ready,
    update,
    dispose,
    get controller() {
      return activeController;
    },
  };
}

function prefersReducedMotion() {
  return (
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function copyViewState(state: MapViewState): MapViewState {
  return { ...state, center: [state.center[0], state.center[1]] };
}

/** Identity is data-only; evaluating it never mutates a live runtime. */
export function runtimeIdentity(options: MapsBrowserRuntimeOptions) {
  const source = resolveTileLayerOptions(options.mapStyle);
  return JSON.stringify([
    options.tileset ? "maps-tileset" : source?.url,
    options.tileset ? null : source?.options.minZoom,
    options.tileset ? null : source?.options.maxZoom,
    options.tileset ? null : source?.options.tileSize,
    options.tileLimits,
    options.maxBounds,
    options.wasmPackage,
    normalizeRenderMargin(options.renderMargin),
  ]);
}

function runtimeTileSource(options: MapsBrowserRuntimeOptions) {
  const tileset = options.tileset;
  return tileset
    ? {
        url:
          tileset.transport.kind === "xyz" ? tileset.transport.urlTemplate : tileset.transport.url,
        options: {
          minZoom: tileset.minZoom,
          maxZoom: tileset.maxZoom,
          tileSize: tileset.tileSize,
          attribution: tileset.attribution,
        },
      }
    : resolveTileLayerOptions(options.mapStyle);
}

function normalizeRenderMargin(margin: number | undefined) {
  if (margin === undefined) return DEFAULT_RENDER_MARGIN;
  if (!Number.isFinite(margin) || margin < 0 || margin > 1024) {
    throw new Error("Maps renderMargin must be a finite CSS-pixel value in [0, 1024].");
  }
  return Math.round(margin);
}

/**
 * Grows the base canvases by `margin` on every side (centered on the viewport) and
 * clips their parent. Returns a function restoring the previous inline styles.
 */
function applySurfaceGeometry(targets: HTMLCanvasElement[], margin: number) {
  if (margin === 0) return () => {};
  const properties = ["position", "left", "top", "right", "bottom", "width", "height"] as const;
  const restores: Array<() => void> = [];
  for (const target of targets) {
    const previous = properties.map((property) => target.style[property]);
    const previousTransform = target.style.transform;
    target.style.position = "absolute";
    target.style.left = `-${margin}px`;
    target.style.top = `-${margin}px`;
    target.style.right = "auto";
    target.style.bottom = "auto";
    target.style.width = `calc(100% + ${2 * margin}px)`;
    target.style.height = `calc(100% + ${2 * margin}px)`;
    restores.push(() => {
      properties.forEach((property, index) => {
        target.style[property] = previous[index]!;
      });
      target.style.transform = previousTransform;
    });
  }
  const parent = targets[0]?.parentElement;
  if (parent && getComputedStyle(parent).overflow === "visible") {
    const previousOverflow = parent.style.overflow;
    parent.style.overflow = "hidden";
    restores.push(() => {
      parent.style.overflow = previousOverflow;
    });
  }
  return () => {
    for (const restore of restores) restore();
  };
}

/** The relief calls the wgpu renderer and the Canvas2D fallback share (#470). */
type ReliefBackend = Pick<
  MapsWgpuBaseMapRenderer,
  "reliefRequests" | "setReliefStyle" | "uploadDemTile" | "uploadReliefRaster"
>;

/** The style-layer calls the wgpu renderer and the Canvas2D fallback share (#346). */
type StyleLayerBackend = Pick<
  MapsCanvasStyleLayers,
  | "addGlyphs"
  | "evictVectorSourceTile"
  | "evictVectorTile"
  | "missingGlyphRanges"
  | "setVectorLayers"
  | "setVectorMaxZoom"
  | "setVectorSource"
  | "uploadVectorTile"
> & {
  addSprite?(json: string, rgba: Uint8Array, width: number, height: number): number;
};

function createFrameSynchronizer({
  loadTile,
  canvas,
  fallbackCanvas,
  images,
  loads,
  packApplicationFrame,
  retainedPointTransport,
  renderer,
  renderMargin,
  runtime,
  setSurfaceTranslation,
  source,
  tileset,
  tilesetStyle,
  tilesetLayers,
  mapMaxZoom,
  tilePersistence,
  sprite,
  relief,
  wasmPackage,
  onError,
  onRendererFailure,
  onCameraFrame,
  onTerrainFrame,
  busy,
}: {
  loadTile: MapsTileImageLoader["load"];
  canvas: HTMLCanvasElement;
  fallbackCanvas: HTMLCanvasElement;
  images: Map<string, ImageBitmap>;
  loads: Map<string, ActiveTileLoad>;
  packApplicationFrame: MapsWgpuApplicationFrameFactory | null;
  retainedPointTransport: MapsRetainedPointTransport | null;
  renderer: () => MapsWgpuBaseMapRenderer | null;
  renderMargin: number;
  runtime: MapsFlatRasterRuntime;
  setSurfaceTranslation: (x: number, y: number) => void;
  source: () => ReturnType<typeof runtimeTileSource>;
  tileset: () => MapsTileset | undefined;
  tilesetStyle: () => MapsVectorBasemapStyle | undefined;
  tilesetLayers: () => MapsTilesetLayers | undefined;
  /** The Map View's maximum zoom: style layers split tiles up to four zooms below it (#346). */
  mapMaxZoom: () => number;
  tilePersistence: () => boolean | MapsTilePersistenceOptions | undefined;
  sprite: () => string | undefined;
  relief: () => MapsRelief | undefined;
  wasmPackage?: string;
  onError: (error: unknown) => void;
  onRendererFailure: () => void;
  onCameraFrame: () => void;
  onTerrainFrame: () => void;
  /** A camera frame (flight, gesture, inertia, command) is scheduled for the next frame. */
  busy: () => unknown;
}) {
  type VectorResource = { bytes: Uint8Array; pixels: ShortbreadTilePixels; tile: MapsRasterTileId };
  const vectors = new Map<string, VectorResource>();
  const sourceFailures = new Map<string, string>();
  const inactive = new Map<string, Map<string, { vector: VectorResource; image: ImageBitmap }>>();
  let activeDescriptor = tileset();
  let sourceIdentity = activeDescriptor ? runtime.activateTileset(activeDescriptor) : "";
  // Persistence wraps browser I/O only; Rust still names the source and schedules its tiles.
  let persistenceKey = JSON.stringify(tilePersistence());
  let unsubscribePersistence: (() => void) | null = null;
  function createTileReader(descriptor: MapsTileset, identity: string) {
    const reader = createMapsTilesetTileReader(descriptor);
    const option = tilePersistence();
    unsubscribePersistence?.();
    unsubscribePersistence = null;
    if (!option) return reader;
    const store = getMapsTileStore();
    store.configure(option === true ? {} : option);
    unsubscribePersistence = store.subscribe(publishPersistenceStats);
    return createPersistentMapsTilesetTileReader(descriptor, identity, reader, store);
  }
  function publishPersistenceStats() {
    if (!unsubscribePersistence) {
      for (const name of ["", "Hits", "Misses", "Revalidations", "Evictions", "Bytes", "Tiles"]) {
        delete canvas.dataset[`mapTilePersistence${name}`];
      }
      return;
    }
    const status = getMapsTileStore().status();
    canvas.dataset.mapTilePersistence = status.state;
    canvas.dataset.mapTilePersistenceHits = String(status.hits);
    canvas.dataset.mapTilePersistenceMisses = String(status.misses);
    canvas.dataset.mapTilePersistenceRevalidations = String(status.revalidations);
    canvas.dataset.mapTilePersistenceEvictions = String(status.evictions);
    canvas.dataset.mapTilePersistenceBytes = String(status.storedBytes);
    canvas.dataset.mapTilePersistenceTiles = String(status.storedTiles);
  }
  let tileReader = activeDescriptor ? createTileReader(activeDescriptor, sourceIdentity) : null;
  publishPersistenceStats();
  let styleKey = tilesetStyleKey(tilesetStyle(), tilesetLayers());
  let sourceSwitchStarted = performance.now();
  let sourceSwitchMs: number | null = null;
  let requests = 0;
  let decodes = 0;
  let bucketBuilds = 0;
  let cacheReuses = 0;
  // Tileset style layers on the Canvas2D fallback (#346): the same Rust style-layer state
  // the wgpu renderer holds, fed through the same calls (see `styleLayers`).
  let canvasStyleLayers: MapsCanvasStyleLayers | null = null;
  let canvasStyleLayersLoad: Promise<void> | null = null;
  /** Where tileset style layers live: the wgpu renderer, else the Canvas fallback's. */
  function styleLayers(): StyleLayerBackend | null {
    return renderer() ?? canvasStyleLayers;
  }
  function wantsCanvasStyleLayers() {
    return !renderer() && Boolean(tileset()) && (tilesetLayers()?.layers.length ?? 0) > 0;
  }
  /**
   * Loads the Canvas fallback's style layers once they are needed (a Canvas Map View with
   * `tilesetLayers`, or a renderer that fell back) and replays the decoded vector tiles.
   * Resolves once loaded; a failure is reported through `onError`, never silently dropped.
   */
  function ensureCanvasStyleLayers(): Promise<void> {
    if (canvasStyleLayers || !wantsCanvasStyleLayers()) return Promise.resolve();
    canvasStyleLayersLoad ??= loadMapsCanvasStyleLayers(wasmPackage).then(
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        canvasStyleLayers = loaded;
        configureVectorRenderer();
        for (const { bytes, tile } of vectors.values()) {
          try {
            loaded.uploadVectorTile(tile, bytes);
          } catch (error) {
            onError(error);
          }
        }
        void loadGlyphs();
        void loadSprite();
        requestRender();
      },
      (error) => {
        onError(
          new Error(
            `Canvas2D fallback cannot draw tileset style layers: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      },
    );
    return canvasStyleLayersLoad;
  }
  function configureVectorRenderer() {
    if (!tileset()) return;
    const current = styleLayers();
    if (!current) {
      void ensureCanvasStyleLayers();
      return;
    }
    current.setVectorSource(sourceIdentity);
    current.setVectorMaxZoom(tileset()!.maxZoom);
    renderer()?.setVectorStyle(tilesetStyleTable(tilesetStyle()));
    try {
      current.setVectorLayers(JSON.stringify(tilesetLayers()?.layers ?? []));
    } catch (error) {
      onError(error);
    }
  }
  configureVectorRenderer();

  // Glyph ranges per style-layer backend: a replaced renderer starts without glyphs.
  const glyphRequests = new WeakMap<StyleLayerBackend, Map<string, Promise<void>>>();
  /** Loads the SDF glyph ranges the renderer's tiles still need (MapLibre's GlyphManager). */
  function loadGlyphs(): Promise<void> {
    const current = styleLayers();
    const template = tilesetLayers()?.glyphs;
    if (!current || !template) return Promise.resolve();
    let requests = glyphRequests.get(current);
    if (!requests) glyphRequests.set(current, (requests = new Map()));
    const pending = current.missingGlyphRanges().map((entry) => {
      let request = requests.get(entry);
      if (!request) {
        const separator = entry.indexOf(":");
        const start = Number(entry.slice(0, separator));
        const stack = entry.slice(separator + 1);
        const url = template
          .replace("{fontstack}", encodeURIComponent(stack))
          .replace("{range}", `${start}-${start + 255}`);
        request = fetch(url)
          .then((response) => {
            if (!response.ok) throw new Error(`glyph range ${url}: HTTP ${response.status}`);
            return response.arrayBuffer();
          })
          .then((buffer) => {
            if (disposed || styleLayers() !== current) return;
            current.addGlyphs(stack, start, new Uint8Array(buffer));
            invalidateRendered();
            requestRender();
          })
          // Like MapLibre, a missing range leaves its labels out instead of failing tiles.
          .catch((error) => onError(error));
        requests.set(entry, request);
      }
      return request;
    });
    return Promise.all(pending).then(() => undefined);
  }

  /**
   * Tiles the frame laid out again past the source's maximum zoom (#346): report the ones
   * that failed and load the glyph ranges the new layout needs.
   */
  function syncStyleRelayout(current: { takeStyleRelayout?(): string[] | undefined }) {
    const errors = current.takeStyleRelayout?.();
    if (!errors) return;
    for (const error of errors) onError(new Error(`could not lay out tileset style layers: ${error}`));
    void loadGlyphs();
  }

  // The style sprite's sheet per URL (#323, #350), decoded once for the renderer's image
  // atlas and the Canvas fallback's patterns. Like MapLibre, a failed sprite leaves the
  // patterns out instead of failing tiles.
  const spriteSheets = new Map<string, Promise<CanvasSpriteSheet | null>>();
  const canvasPatternSources = new Map<string, CanvasMapPatternSource>();
  function loadSpriteSheet(url: string) {
    let request = spriteSheets.get(url);
    if (!request) {
      request = fetchMapsSprite(url).then(
        (sheet) => {
          if (disposed) return null;
          canvasPatternSources.set(url, {
            images: createCanvasSpriteImages(sheet),
            linePieces: patternLinePieces,
          });
          // Canvas layers drawn before the sprite arrived left their patterns out.
          onCameraFrame();
          return sheet;
        },
        (error) => {
          onError(error);
          return null;
        },
      );
      spriteSheets.set(url, request);
    }
    return request;
  }

  // The sprite per renderer and URL (#323): a replaced renderer starts without images.
  const spriteRequests = new WeakMap<StyleLayerBackend, Map<string, Promise<void>>>();
  /** Loads the style's sprite into the renderer's image atlas (MapLibre's `loadSprite`). */
  function loadSprite(): Promise<void> {
    const url = sprite();
    if (!url) return Promise.resolve();
    const sheet = loadSpriteSheet(url);
    const current = styleLayers();
    if (!current?.addSprite) return sheet.then(() => undefined);
    let requests = spriteRequests.get(current);
    if (!requests) spriteRequests.set(current, (requests = new Map()));
    let request = requests.get(url);
    if (!request) {
      request = sheet
        .then((loaded) => {
          if (!loaded || disposed || styleLayers() !== current) return;
          current.addSprite!(loaded.json, loaded.rgba, loaded.width, loaded.height);
          invalidateRendered();
          requestRender();
        })
        .catch((error) => onError(error));
      requests.set(url, request);
    }
    return request;
  }

  /** What Canvas dashes and patterns are drawn from; images once the sprite is decoded (#350). */
  const imagelessPatternSource: CanvasMapPatternSource = {
    images: () => null,
    linePieces: patternLinePieces,
  };
  function canvasPatternSource() {
    if (!runtime.linePieces) return null;
    const url = sprite();
    return (url ? canvasPatternSources.get(url) : undefined) ?? imagelessPatternSource;
  }
  /** Pieces depend on the line and the floored zoom only, so camera frames reuse them. */
  const linePieces = new WeakMap<object, { pieces: CanvasMapLinePiece[]; tileZoom: number }>();
  function patternLinePieces(
    coordinates: readonly (readonly [number, number])[],
    tileZoom: number,
  ) {
    const known = linePieces.get(coordinates);
    if (known?.tileZoom === tileZoom) return known.pieces;
    const pieces = runtime.linePieces?.(coordinates, tileZoom) ?? [];
    linePieces.set(coordinates, { pieces, tileZoom });
    return pieces;
  }

  // Relief tiles (#324): the renderer plans which raster-dem (and, under terrain, raster)
  // tiles each frame needs, as MapLibre's tile managers do; the host fetches them.
  // The Canvas fallback plans its own hillshade (#470).
  let canvasRelief: MapsCanvasRelief | null = null;
  let canvasReliefLoad: Promise<void> | null = null;
  function reliefBackend(): ReliefBackend | null {
    return renderer() ?? canvasRelief;
  }
  function ensureCanvasRelief() {
    if (canvasRelief || renderer() || !relief()) return;
    canvasReliefLoad ??= loadMapsCanvasRelief(wasmPackage).then(
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        canvasRelief = loaded;
        configureRelief();
        requestRender();
      },
      (error) => {
        reliefDirty = false;
        publishPendingTiles();
        onError(
          new Error(
            `Canvas2D fallback cannot draw hillshade: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      },
    );
  }
  const reliefLoads = new Map<string, AbortController>();
  const reliefFailures = new Set<string>();
  let reliefStyle: string | null = null;
  let reliefStyleBackend: ReliefBackend | null = null;
  /** Whether the relief style lifts the ground (`terrain`). */
  let reliefTerrain = false;
  /** An upload not yet rendered: the next frame may want more tiles. */
  let reliefDirty = false;
  function configureRelief() {
    const style = relief()?.style ?? "";
    reliefTerrain = style !== "" && Boolean((JSON.parse(style) as { terrain?: unknown }).terrain);
    const current = reliefBackend();
    if (!current?.setReliefStyle) {
      // Not drawn until the fallback's relief has loaded.
      if (!renderer() && style !== "" && !canvasReliefLoad) {
        reliefDirty = true;
        ensureCanvasRelief();
      }
      return;
    }
    if (style === reliefStyle && current === reliefStyleBackend) return;
    reliefStyle = style;
    reliefStyleBackend = current;
    for (const load of reliefLoads.values()) load.abort();
    reliefLoads.clear();
    reliefFailures.clear();
    try {
      current.setReliefStyle(style);
    } catch (error) {
      onError(error);
    }
    reliefDirty = style !== "";
  }
  configureRelief();

  /** `"min,max"` meters of the terrain the tile cover is planned for; empty for flat ground. */
  let groundRelief = "";
  /** Plans tiles for the terrain just drawn, or for flat ground again without it (#352). */
  function syncGroundRelief(current: MapsWgpuBaseMapRenderer | null) {
    const range = (reliefTerrain && current?.groundRelief?.()) || new Float64Array();
    const key = range.join();
    if (key === groundRelief) return;
    groundRelief = key;
    runtime.setGroundRelief?.(range);
    requestSync();
  }

  /** Fetches the relief tiles the last frame asked for. */
  function syncRelief(current: ReliefBackend) {
    const spec = relief();
    reliefDirty = false;
    if (!spec || !current.reliefRequests) {
      publishPendingTiles();
      return;
    }
    for (const request of current.reliefRequests()) {
      if (reliefLoads.has(request) || reliefFailures.has(request)) continue;
      const [id = "", z, x, y] = request.split("|");
      const source = spec.sources[id];
      if (!source) continue;
      const tile = { key: `${z}/${x}/${y}`, x: Number(x), y: Number(y), z: Number(z) };
      const abort = new AbortController();
      reliefLoads.set(request, abort);
      const url = buildRasterTileUrl(source.url, tile);
      const upload = source.dem
        ? loadDemTile(url, abort.signal).then(({ rgba, size }) => {
            if (abort.signal.aborted || reliefBackend() !== current) return;
            current.uploadDemTile!(id, tile, size, rgba);
          })
        : loadTile(url, tile, abort.signal).then((image) => {
            if (!abort.signal.aborted && reliefBackend() === current) {
              current.uploadReliefRaster?.(tile, image);
            }
            image.close();
          });
      upload
        .then(
          () => {
            if (reliefLoads.get(request) !== abort) return;
            reliefLoads.delete(request);
            reliefDirty = true;
            requestRender();
          },
          (error) => {
            if (reliefLoads.get(request) !== abort) return;
            reliefLoads.delete(request);
            // Like MapLibre, a failed tile stays out instead of being retried every frame.
            reliefFailures.add(request);
            requestRender();
            if (!abort.signal.aborted) onError(error);
          },
        )
        .finally(publishPendingTiles);
    }
    publishPendingTiles();
  }

  function publishSourceStats() {
    if (!tileset()) return;
    canvas.dataset.mapSourceId = tileset()!.sourceId;
    canvas.dataset.mapSourceRevision = tileset()!.dataRevision;
    canvas.dataset.mapSourceIdentity = sourceIdentity;
    canvas.dataset.mapSourceRequests = String(requests);
    canvas.dataset.mapSourceDecodes = String(decodes);
    canvas.dataset.mapSourceBucketBuilds = String(bucketBuilds);
    canvas.dataset.mapSourceCacheReuses = String(cacheReuses);
    canvas.dataset.mapSourceRetainedTiles = String(
      images.size + [...inactive.values()].reduce((sum, entries) => sum + entries.size, 0),
    );
    canvas.dataset.mapSourceState = canvas.dataset.mapBaseTileError
      ? "error"
      : loads.size
        ? "loading"
        : "ready";
    if (loads.size === 0 && sourceFailures.size === 0 && sourceSwitchMs === null)
      sourceSwitchMs = performance.now() - sourceSwitchStarted;
    if (sourceSwitchMs !== null) canvas.dataset.mapSourceSwitchMs = String(sourceSwitchMs);
  }

  function updateTileset() {
    const descriptor = tileset();
    if (!descriptor) return;
    // Transport equality only controls browser I/O lifetime. Rust still supplies
    // the resource namespace and clears its pending/failed state on a refresh.
    const transportChanged =
      JSON.stringify(activeDescriptor?.transport) !== JSON.stringify(descriptor.transport);
    const nextIdentity =
      descriptor === activeDescriptor ? sourceIdentity : runtime.activateTileset(descriptor);
    activeDescriptor = descriptor;
    const changed = sourceIdentity !== nextIdentity;
    const nextPersistenceKey = JSON.stringify(tilePersistence());
    const persistenceChanged = persistenceKey !== nextPersistenceKey;
    persistenceKey = nextPersistenceKey;
    if (changed || transportChanged || persistenceChanged) {
      // Rust validates before any in-flight browser work is cancelled.
      tileReader?.dispose();
      tileReader = createTileReader(descriptor, nextIdentity);
      publishPersistenceStats();
      for (const load of loads.values()) {
        load.abort.abort();
      }
      loads.clear();
      sourceFailures.clear();
      delete canvas.dataset.mapBaseTileError;
      sourceSwitchStarted = performance.now();
      sourceSwitchMs = null;
    }
    if (changed) {
      const retained = new Map<string, { vector: VectorResource; image: ImageBitmap }>();
      for (const [key, image] of images) {
        const vector = vectors.get(key);
        if (vector) retained.set(key, { vector, image });
        else image.close();
      }
      if (retained.size) inactive.set(sourceIdentity, retained);
      images.clear();
      vectors.clear();
      sourceIdentity = nextIdentity;
      const restored = inactive.get(sourceIdentity);
      inactive.delete(sourceIdentity);
      configureVectorRenderer();
      for (const [key, resource] of restored ?? []) {
        images.set(key, resource.image);
        vectors.set(key, resource.vector);
        cacheReuses++;
      }
    }
    const nextStyleKey = tilesetStyleKey(tilesetStyle(), tilesetLayers());
    const styleChanged = styleKey !== nextStyleKey;
    if (changed || styleChanged) {
      styleKey = nextStyleKey;
      configureVectorRenderer();
      void loadGlyphs();
      for (const [key, vector] of vectors) {
        images.get(key)?.close();
        images.set(key, paintShortbreadTile(vector.pixels, tilesetStyle()));
      }
      invalidateRendered();
    }
    if (changed || transportChanged || styleChanged) {
      syncFrame();
    }
    publishSourceStats();
  }

  let disposed = false;
  const tileLoadedAt = new Map<string, number>();
  let rendererRetryFrame: number | null = null;
  let deviceLossMonitorTimer: number | null = null;
  let lastFrame: MapsFlatRasterFrame | null = null;
  let applicationFrame: MapsWgpuApplicationFrame | null = null;
  // What the retained groups on `renderer` were built from; `null` when nothing is
  // retained. Group `index + 1` holds run `index`. Camera frames never rebuild them.
  let retainedPoints: {
    hovered: ReadonlySet<string>;
    kinds: MapsRetainedApplicationRun["kind"][];
    /** Every group draws as the projected path does under a pitched camera (#387). */
    pitchSafe: boolean;
    primitives: readonly unknown[];
    renderer: MapsWgpuBaseMapRenderer;
    // What each group holds, so data and interaction changes update groups in place.
    runs: readonly MapsRetainedApplicationRun[];
    selected: ReadonlySet<string>;
  } | null = null;
  // The application frame that draws the retained group; any other frame replaced it.
  let retainedApplicationFrame: MapsWgpuApplicationFrame | null = null;
  let preparingCameraFrame = false;
  // The last full render: its camera, whether its margin holds content (so pure
  // pans can be presented by translation), and the tiles it placed. Pixels are only
  // re-rendered when something it drew changed or the camera change is not a
  // translation inside the margin.
  let rendered: {
    camera: MapsFlatRasterFrame["camera"];
    overscan: boolean;
    tiles: Set<string>;
  } | null = null;
  let renderInvalidated = true;
  let translated = false;
  // The retained render skipped its margin (continuous motion); settle fills it.
  let marginPending = false;
  let lastMotion = 0;
  // When the camera last changed by more than a translation, for motion detection.
  let lastReshape = Number.NEGATIVE_INFINITY;
  let settleHandle: number | null = null;
  let renderRequest: number | null = null;
  // Tile arrivals are planned on the next animation frame, once for all of them (#433).
  let syncRequest = 0;
  // The animation frame (document timeline time) of the last plan. Every camera frame plans,
  // and presents fresh pixels: a deferred plan or re-render skips an animation frame whose
  // camera frame already ran.
  let syncedFrameTime: CSSNumberish | null | undefined;
  let drawnTilesAttribute = "0";
  let pendingTilesAttribute = "0";
  let retainedTilesAttribute: string | null = null;

  function publishPendingTiles() {
    const value = String(loads.size + reliefLoads.size + (reliefDirty ? 1 : 0));
    if (value !== pendingTilesAttribute) {
      pendingTilesAttribute = value;
      canvas.dataset.mapBasePendingTiles = value;
    }
    publishRetainedTiles();
  }

  /**
   * Decoded tile images held for the active and inactive sources (#447). Rust's tile cache
   * capacity bounds them and names every eviction; this is all the tile memory the Canvas
   * fallback retains.
   */
  function publishRetainedTiles() {
    let count = images.size;
    for (const entries of inactive.values()) count += entries.size;
    const value = String(count);
    if (value === retainedTilesAttribute) return;
    retainedTilesAttribute = value;
    canvas.dataset.mapBaseRetainedTiles = value;
  }
  let vectorTilesAttribute: string | null = null;
  const stats = { lastRenderMs: 0, renders: 0, translatedFrames: 0 };
  let frameStats: MapsWgpuFrameStats | null = null;

  /** Marks rendered pixels stale; a tile only matters if the last render placed it. */
  function invalidateRendered(tileKey?: string) {
    if (tileKey === undefined || !rendered || rendered.tiles.has(tileKey)) {
      renderInvalidated = true;
    }
  }

  function setDrawnTiles(count: number) {
    const value = String(count);
    if (value === drawnTilesAttribute) return;
    drawnTilesAttribute = value;
    canvas.dataset.mapBaseTiles = value;
  }

  function cancelSettle() {
    if (settleHandle !== null) cancelAnimationFrame(settleHandle);
    settleHandle = null;
  }

  function scheduleSettle() {
    lastMotion = performance.now();
    if (settleHandle !== null) return;
    const settle = () => {
      settleHandle = null;
      if (disposed || !(translated || marginPending)) return;
      if (performance.now() - lastMotion < SETTLE_DELAY_MS) {
        settleHandle = requestAnimationFrame(settle);
        return;
      }
      // Motion stopped: replace the resampled translation or the viewport-only
      // render with a pixel-exact render of the whole surface.
      if (lastFrame) renderFrame(lastFrame);
    };
    settleHandle = requestAnimationFrame(settle);
  }

  /**
   * Presents `frame` by translating the retained render when the camera moved by a
   * pure screen translation that stays inside the rendered margin. The offset comes
   * from the authoritative Rust projection of the retained camera center.
   */
  function presentByTranslation(frame: MapsFlatRasterFrame) {
    const base = rendered?.overscan ? rendered.camera : null;
    const camera = frame.camera;
    if (
      !base ||
      renderInvalidated ||
      renderMargin === 0 ||
      !frame.surface?.overscan ||
      camera.pitch !== 0 ||
      base.pitch !== 0 ||
      camera.bearing !== base.bearing ||
      camera.zoom !== base.zoom ||
      camera.width !== base.width ||
      camera.height !== base.height
    ) {
      return false;
    }
    let projected: [number, number];
    try {
      projected = runtime.project(base.center[0], base.center[1]);
    } catch {
      return false;
    }
    const x = projected[0] - camera.width / 2;
    const y = projected[1] - camera.height / 2;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > renderMargin ||
      Math.abs(y) > renderMargin
    ) {
      return false;
    }
    setSurfaceTranslation(x, y);
    translated = true;
    stats.translatedFrames += 1;
    scheduleSettle();
    return true;
  }

  function retainRenderedFrame(frame: MapsFlatRasterFrame | null, viewportOnly = false) {
    const overscan = frame?.surface?.overscan === true;
    rendered = frame
      ? {
          camera: frame.camera,
          overscan: overscan && !viewportOnly,
          tiles: new Set(frame.placements.map((placement) => placement.tile.key)),
        }
      : null;
    renderInvalidated = frame === null;
    translated = false;
    marginPending = overscan && viewportOnly;
    cancelSettle();
    setSurfaceTranslation(0, 0);
    if (marginPending) scheduleSettle();
  }

  /**
   * Continuous motion that is not a translation (zoom, rotate, pitch, flyTo)
   * replaces every frame, so filling the margin would be wasted fill-rate; the first
   * such frame keeps it so a discrete step can still be followed by translated pans.
   */
  function shouldRenderViewportOnly(frame: MapsFlatRasterFrame) {
    if (!rendered || !frame.surface?.overscan) return false;
    const now = performance.now();
    const reshaped = !sameCameraShape(rendered.camera, frame.camera);
    const inMotion = now - lastReshape < SETTLE_DELAY_MS;
    if (reshaped) lastReshape = now;
    // A viewport-only render followed by a translation must fill the margin again.
    return (
      inMotion && (reshaped || (!rendered.overscan && sameCamera(rendered.camera, frame.camera)))
    );
  }

  /** Presents `frame` from the last render when its pixels are still exact. */
  function presentRetained(frame: MapsFlatRasterFrame) {
    if (!rendered || renderInvalidated) return false;
    if (sameCamera(frame.camera, rendered.camera)) {
      if (translated) {
        translated = false;
        cancelSettle();
        setSurfaceTranslation(0, 0);
      }
      return true;
    }
    // Raised ground does not move with the map plane, and is picked where it was drawn.
    return !drapesOnTerrain() && presentByTranslation(frame);
  }

  function cancelRendererRetry() {
    if (rendererRetryFrame !== null) {
      cancelAnimationFrame(rendererRetryFrame);
      rendererRetryFrame = null;
    }
  }

  function cancelDeviceLossMonitor() {
    if (deviceLossMonitorTimer !== null) {
      window.clearInterval(deviceLossMonitorTimer);
      deviceLossMonitorTimer = null;
    }
  }

  function startDeviceLossMonitor() {
    if (disposed || deviceLossMonitorTimer !== null || !renderer()) return;
    deviceLossMonitorTimer = window.setInterval(() => {
      if (disposed) return;
      const currentRenderer = renderer();
      if (!currentRenderer) {
        cancelDeviceLossMonitor();
        return;
      }
      try {
        if (!currentRenderer.isDeviceLost()) return;
      } catch {
        // Treat an unreadable renderer state as renderer failure below.
      }

      const retainedFrame = lastFrame ?? syncFrame();
      failRenderer();
      renderFrame(retainedFrame);
    }, DEVICE_LOSS_POLL_MS);
  }

  function scheduleRendererRetry() {
    if (disposed || rendererRetryFrame !== null) return;
    rendererRetryFrame = requestAnimationFrame(() => {
      rendererRetryFrame = null;
      if (!disposed && lastFrame) renderFrame(lastFrame);
    });
  }

  function failRenderer() {
    cancelRendererRetry();
    cancelDeviceLossMonitor();
    invalidateRendered();
    if (!renderer()) return;
    onRendererFailure();
    // Device loss also invalidates the layer backend, even on an idle camera.
    prepareCameraLayers();
  }

  startDeviceLossMonitor();
  fallbackCanvas.addEventListener("contextrestored", restoreCanvasFrame);

  function restoreCanvasFrame() {
    if (lastFrame) renderFrame(lastFrame);
  }

  function prepareCameraLayers() {
    preparingCameraFrame = true;
    try {
      onCameraFrame();
    } finally {
      preparingCameraFrame = false;
    }
  }

  function presentFrame(frame: MapsFlatRasterFrame) {
    const previous = lastFrame?.camera;
    const cameraChanged = !previous || !sameCamera(previous, frame.camera);
    // Reads made by layer preparation must see this same Rust snapshot. Packing
    // the application frame here must not recursively submit an older base frame.
    lastFrame = frame;
    if (cameraChanged) prepareCameraLayers();
    if (presentRetained(frame)) return;
    renderFrame(frame, shouldRenderViewportOnly(frame));
  }

  function renderFrame(frame: MapsFlatRasterFrame, viewportOnly = false) {
    if (disposed) return;
    lastFrame = frame;
    const margin = frame.surface?.margin ?? 0;
    const viewportClip = viewportOnly
      ? { height: frame.camera.height, width: frame.camera.width }
      : null;
    const currentRenderer = renderer();
    const now = performance.now();
    const available = new Set(
      frame.placements.filter((p) => images.has(p.tile.key)).map((p) => p.tile.key),
    );
    const { placements, animating: fading } = fadeRasterPlacements(
      frame.placements,
      available,
      tileLoadedAt,
      now,
    );
    stats.renders += 1;
    if (currentRenderer) {
      try {
        const started = performance.now();
        if (relief()) currentRenderer.setReliefCamera?.(frame.camera);
        currentRenderer.setFrameSky?.(frame.sky ?? null);
        currentRenderer.setFrameFog?.(frame.fog ?? null);
        currentRenderer.setFrameBackground?.(frame.background ?? null);
        if (tilesetLayers()) currentRenderer.setMapMaxZoom?.(mapMaxZoom());
        const drawnTiles = currentRenderer.render(
          placements,
          frame.renderCamera,
          applicationFrame,
          margin,
          viewportClip,
        );
        if (relief()) syncRelief(currentRenderer);
        syncGroundRelief(currentRenderer);
        if (drapesOnTerrain()) onTerrainFrame();
        if (tilesetLayers()) syncStyleRelayout(currentRenderer);
        stats.lastRenderMs = performance.now() - started;
        recordFrameStats(currentRenderer);
        const hasDecodedVisibleTile = frame.placements.some((placement) =>
          images.has(placement.tile.key),
        );
        if (drawnTiles === 0 && hasDecodedVisibleTile && !tileset()) {
          retainRenderedFrame(null);
          scheduleRendererRetry();
          return;
        }
        cancelRendererRetry();
        retainRenderedFrame(frame, viewportOnly);
        setDrawnTiles(drawnTiles);
        // Patterns cross-fade for 300 ms after an integer zoom is crossed (#323).
        if (fading || currentRenderer.isCrossFading?.()) requestRender();
        return;
      } catch {
        failRenderer();
      }
    }

    cancelRendererRetry();
    frameStats = null;
    const started = performance.now();
    configureRelief();
    syncGroundRelief(null);
    let shading = false;
    const drawnTiles = drawCanvasFrame(
      fallbackCanvas,
      images,
      { ...frame, placements },
      margin,
      viewportOnly,
      { style: tilesetStyle(), tile: (key) => vectors.get(key)?.pixels ?? null },
      (context, devicePixelRatio, subdivisions) => {
        if (!canvasRelief || !relief()) return;
        try {
          shading = canvasRelief.draw(context, {
            camera: frame.camera,
            devicePixelRatio,
            margin,
            moving: viewportOnly,
            subdivisions,
          });
        } catch (error) {
          onError(error);
        }
      },
    );
    if (canvasRelief && relief()) {
      syncRelief(canvasRelief);
      if (shading) {
        reliefDirty = true;
        publishPendingTiles();
      }
    }
    let crossFading = false;
    if (canvasStyleLayers) {
      try {
        if (tilesetLayers()) canvasStyleLayers.setMapMaxZoom(mapMaxZoom());
        canvasStyleLayers.draw(
          fallbackCanvas,
          placements,
          frame.renderCamera,
          margin,
          viewportClip,
          now,
        );
        crossFading = canvasStyleLayers.isCrossFading();
        if (tilesetLayers()) syncStyleRelayout(canvasStyleLayers);
      } catch (error) {
        onError(error);
      }
    } else {
      void ensureCanvasStyleLayers();
    }
    stats.lastRenderMs = performance.now() - started;
    retainRenderedFrame(frame, viewportOnly);
    setDrawnTiles(drawnTiles);
    // Patterns cross-fade for 300 ms after an integer zoom is crossed (#323).
    if (fading || crossFading || shading) requestRender();
  }

  function recordFrameStats(currentRenderer: MapsWgpuBaseMapRenderer) {
    frameStats = currentRenderer.frameStats();
    const vectorTiles =
      frameStats.retainedVectorTiles > 0 || vectorTilesAttribute !== null
        ? String(frameStats.vectorTiles)
        : null;
    if (vectorTiles !== null && vectorTiles !== vectorTilesAttribute) {
      vectorTilesAttribute = vectorTiles;
      canvas.dataset.mapVectorTiles = vectorTiles;
    }
  }

  /** Re-renders the current camera once on the next frame (retained resources changed). */
  function requestRender() {
    invalidateRendered();
    if (disposed || renderRequest !== null) return;
    renderRequest = requestAnimationFrame((frameTime) => {
      renderRequest = null;
      // A camera frame (a flight, a gesture) already presented this animation frame, or does
      // next: this request may have been scheduled before the camera frame and run first.
      // A fade still in progress asks for the next one; nothing renders twice per frame (#433).
      if (!disposed && lastFrame && renderInvalidated) {
        if (syncedFrameTime === frameTime || busy()) requestRender();
        else renderFrame(lastFrame);
      }
    });
  }

  /**
   * Plans and presents an arrived tile. During camera motion, tiles that arrived since the
   * last frame are planned on the next animation frame, once however many arrived, unless the
   * camera frame already planned that frame (#433); a camera at rest presents them at once.
   */
  function requestSync() {
    if (!busy()) {
      if (!syncRequest) syncFrame();
    } else {
      // A camera frame that already planned this animation frame planned the arrived tiles;
      // otherwise plan them now, or leave them to the camera frame still pending.
      syncRequest ||= requestAnimationFrame((frameTime) => {
        syncRequest = 0;
        if (!disposed && syncedFrameTime !== frameTime) requestSync();
      });
    }
  }

  // Painter order covers every primitive, retained groups included.
  // Retained polygons stay on unpitched cameras. Under pitch a vertex can fall behind the
  // camera: the GPU would clip and draw the rest of the polygon, while the projected
  // picking scene (and the Canvas oracle) drop it, so the projected path keeps them in
  // agreement. Retained points and lines stay under pitch (#387; see
  // `isMapsRetainedRunPitchSafe`). An inactive retained group makes the overlay redraw,
  // which re-projects.
  // On 3D terrain (#352) they draw into tile targets, seen from straight above at every pitch.
  function projectsShapes() {
    return !drapesOnTerrain() && (lastFrame?.camera.pitch ?? 0) !== 0;
  }
  function drapesOnTerrain() {
    return reliefTerrain && renderer() !== null;
  }
  function terrain(): MapsTerrainSurface | null {
    const current = drapesOnTerrain() ? renderer() : null;
    if (!current?.unprojectOnTerrain || !current.projectOnTerrain) return null;
    return {
      projectPacked: (coordinates) => current.projectOnTerrain!(coordinates),
      unproject: (x, y) => current.unprojectOnTerrain!(x, y),
    };
  }

  function isEmptyApplicationFrame(frame: MapsWgpuApplicationFrame | null) {
    return !frame || frame.order.length === 0;
  }

  /** Retained groups a pitched camera returns to the projected path. */
  function hasPitchUnsafeRetainedGroups() {
    return retainedPoints !== null && !retainedPoints.pitchSafe;
  }

  /** Evicts the retained groups from `keep` on, and every group whose kind changes. */
  function releaseRetainedPoints(keep: readonly MapsRetainedApplicationRun["kind"][] = []) {
    if (!retainedPoints) return;
    const { kinds, renderer: owner } = retainedPoints;
    retainedPoints = null;
    if (owner !== renderer()) return;
    try {
      kinds.forEach((kind, index) => {
        if (keep[index] === kind) return;
        if (kind === "points") owner.evictRetainedPoints?.(index + 1);
        else owner.evictRetainedPolygons?.(index + 1);
      });
    } catch {
      // A failed renderer already released its resources.
    }
  }

  function setRetainedApplicationPoints(
    frame: MapVectorRenderFrame<unknown>,
    interaction: MapScreenInteractionState,
    size: { width: number; height: number },
  ) {
    const currentRenderer = renderer();
    if (!currentRenderer || !retainedPointTransport) return false;

    // A pitched camera returns retained shapes other than lines to the projected path.
    if (hasPitchUnsafeRetainedGroups() && projectsShapes()) releaseRetainedPoints();
    const current = retainedPoints;
    const unchanged =
      current !== null &&
      current.renderer === currentRenderer &&
      current.primitives.length === frame.primitives.length &&
      current.primitives.every((primitive, index) => primitive === frame.primitives[index]) &&
      sameIdSet(current.hovered, interaction.hoveredPrimitiveIds) &&
      sameIdSet(current.selected, interaction.selectedPrimitiveIds);
    if (!unchanged) {
      const transport = retainedPointTransport;
      const runs = transport.runs(frame, interaction, {
        draped: drapesOnTerrain(),
        pitched: projectsShapes(),
      });
      // Groups still retained on this renderer from the previous runs. A group of the same
      // kind is kept: unchanged groups are not touched and groups of the same size are
      // updated in place, so one changed feature uploads one point or shape (#189).
      const previousRuns = current?.renderer === currentRenderer ? current.runs : [];
      const uploads = runs?.map((run, index): (() => unknown) | undefined => {
        const previous = previousRuns[index];
        if (run.kind === "points") {
          const changes =
            previous?.kind === "points" && currentRenderer.updateRetainedPoints
              ? transport.pointChanges(previous.points, run.points)
              : null;
          if (changes?.indices.length === 0) return retainedGroupUnchanged;
          if (changes) {
            return () =>
              currentRenderer.updateRetainedPoints!(
                index + 1,
                changes.indices,
                changes.lonLat,
                changes.paint,
              );
          }
          return (
            currentRenderer.setRetainedPoints &&
            (() =>
              currentRenderer.setRetainedPoints!(index + 1, run.points.lonLat, run.points.paint))
          );
        }
        const shapeChanges =
          previous?.kind === "polygons"
            ? transport.polygonChanges(previous.polygons, run.polygons)
            : null;
        if (shapeChanges?.indices.length === 0) return retainedGroupUnchanged;
        if (shapeChanges && currentRenderer.updateRetainedPolygons) {
          const shapes = shapeChanges.polygons;
          return () =>
            currentRenderer.updateRetainedPolygons!(
              index + 1,
              shapeChanges.indices,
              shapes.ringCounts,
              shapes.pointCounts,
              shapes.lonLat,
              shapes.paint,
              shapes.dashCounts,
              shapes.dashes,
              shapes.patterns,
            );
        }
        return (
          currentRenderer.setRetainedPolygons &&
          (() =>
            currentRenderer.setRetainedPolygons!(
              index + 1,
              run.polygons.ringCounts,
              run.polygons.pointCounts,
              run.polygons.lonLat,
              run.polygons.paint,
              run.polygons.dashCounts,
              run.polygons.dashes,
              run.polygons.patterns,
            ))
        );
      });
      if (!runs || !uploads || uploads.some((upload) => !upload)) {
        releaseRetainedPoints();
        return false;
      }
      const kinds = runs.map((run) => run.kind);
      // Groups this frame no longer uses, or uses for another kind, are evicted first;
      // the others are replaced in place.
      releaseRetainedPoints(kinds);
      try {
        for (const upload of uploads) upload!();
      } catch {
        // The renderer hid its canvas on the failed operation: retire it like any other
        // renderer failure so the Canvas fallback draws the map and the layers.
        retainedPoints = null;
        failRenderer();
        return false;
      }
      retainedPoints = {
        hovered: new Set(interaction.hoveredPrimitiveIds ?? []),
        kinds,
        pitchSafe: runs.every(transport.pitchSafe),
        primitives: frame.primitives.slice(),
        renderer: currentRenderer,
        runs,
        selected: new Set(interaction.selectedPrimitiveIds ?? []),
      };
    }

    // Unchanged groups, e.g. a controlled Map View's echo of the camera frame just presented,
    // submit no GPU frame of their own; whatever invalidated the pixels otherwise (a tile
    // arrival, a fade) schedules their render (#433).
    if (!unchanged || !applicationFrame || applicationFrame !== retainedApplicationFrame) {
      applicationFrame = retainedPointTransport.frame(
        retainedPoints!.kinds,
        size.width,
        size.height,
      );
      retainedApplicationFrame = applicationFrame;
      invalidateRendered();
      if (!preparingCameraFrame && lastFrame) renderFrame(lastFrame);
    }
    if (!preparingCameraFrame && !lastFrame) syncFrame();
    return renderer() !== null;
  }

  function setApplicationFrame(
    frame: MapScreenRenderFrame<unknown>,
    interaction: MapScreenInteractionState,
  ) {
    const currentRenderer = renderer();
    if (!currentRenderer || !packApplicationFrame) {
      applicationFrame = null;
      return false;
    }

    releaseRetainedPoints();
    const next = packApplicationFrame(frame, interaction);
    if (!isEmptyApplicationFrame(applicationFrame) || !isEmptyApplicationFrame(next)) {
      invalidateRendered();
    }
    applicationFrame = next;
    if (!preparingCameraFrame) {
      if (lastFrame) renderFrame(lastFrame);
      else syncFrame();
    }
    return next !== null && renderer() !== null;
  }

  function syncFrame(): MapsFlatRasterFrame {
    syncedFrameTime = document.timeline?.currentTime;
    void loadSprite();
    let frame = runtime.frame();

    for (const tile of frame.cancellations) {
      loads.get(tile.key)?.abort.abort();
      loads.delete(tile.key);
    }
    for (const tile of frame.evictions) {
      tileLoadedAt.delete(tile.key);
      invalidateRendered(tile.key);
      const currentRenderer = renderer();
      if (currentRenderer) {
        try {
          currentRenderer.evictTile(tile);
        } catch {
          failRenderer();
        }
      }
      images.get(tile.key)?.close();
      images.delete(tile.key);
      vectors.delete(tile.key);
      styleLayers()?.evictVectorTile(tile);
    }

    if (tileset()) {
      for (const [identity, z, x, y] of runtime.takeSourceEvictions()) {
        const entries = inactive.get(identity);
        const key = `${z}/${x}/${y}`;
        styleLayers()?.evictVectorSourceTile(identity, { key, z, x, y });
        entries?.get(key)?.image.close();
        entries?.delete(key);
        if (entries?.size === 0) inactive.delete(identity);
      }
    }
    const currentSource = source();
    if (!currentSource) {
      while (frame.requests.length > 0) {
        for (const tile of frame.requests) runtime.markLoaded(tile);
        frame = runtime.frame();
      }
      presentFrame(frame);
      publishPendingTiles();
      return frame;
    }

    presentFrame(frame);

    for (const tile of frame.requests) {
      if (loads.has(tile.key) || images.has(tile.key)) continue;
      const abort = new AbortController();
      const load = { abort, tile };
      loads.set(tile.key, load);

      const requestedIdentity = sourceIdentity;
      const descriptor = tileset();
      const reader = tileReader;
      const loadImage = descriptor
        ? (async () => {
            requests++;
            let bytes = await reader!.fetchTile(tile, abort.signal);
            let pixels: ShortbreadTilePixels;
            try {
              pixels = await decodeShortbreadTilePixels(bytes, wasmPackage);
            } catch (error) {
              // Undecodable stored bytes are discarded; the network answers once instead.
              if (!reader!.settleTile?.(bytes, false)) throw error;
              abort.signal.throwIfAborted();
              bytes = await reader!.fetchTile(tile, abort.signal);
              try {
                pixels = await decodeShortbreadTilePixels(bytes, wasmPackage);
              } catch (retryError) {
                reader!.settleTile?.(bytes, false);
                throw retryError;
              }
            }
            abort.signal.throwIfAborted();
            if (disposed || loads.get(tile.key) !== load || requestedIdentity !== sourceIdentity)
              throw new DOMException("Stale source tile", "AbortError");
            // Only bytes this Map View decoded for its current source may be persisted.
            reader!.settleTile?.(bytes, true);
            decodes++;
            vectors.set(tile.key, { bytes, pixels, tile });
            const currentRenderer = renderer();
            if (currentRenderer) {
              currentRenderer.uploadVectorTile(tile, bytes);
              bucketBuilds++;
              decodes++;
            } else if (canvasStyleLayers) {
              canvasStyleLayers.uploadVectorTile(tile, bytes);
            } else {
              // Loading replays every decoded tile, this one included.
              await ensureCanvasStyleLayers();
              abort.signal.throwIfAborted();
            }
            if (styleLayers()) {
              // Labels lay out once their glyph ranges arrived, as MapLibre waits for glyphs.
              await loadGlyphs();
              abort.signal.throwIfAborted();
            }
            return paintShortbreadTile(pixels, tilesetStyle());
          })()
        : loadTile(buildRasterTileUrl(currentSource.url, tile), tile, abort.signal);
      // Tiles settle once the style's sprite arrived, as MapLibre's style waits for it.
      const loadSettled = loadImage.then(async (image) => {
        await loadSprite();
        return image;
      });
      loadSettled
        .then(
          (image) => {
            // A cancelled fetch/decode may finish after this tile has been
            // requested again, or after the Map View has changed its source.
            if (disposed || abort.signal.aborted || loads.get(tile.key) !== load) {
              image.close();
              return;
            }
            loads.delete(tile.key);

            images.set(tile.key, image);
            tileLoadedAt.set(tile.key, performance.now());
            sourceFailures.delete(tile.key);
            if (sourceFailures.size === 0) delete canvas.dataset.mapBaseTileError;
            const currentRenderer = renderer();
            if (currentRenderer && !descriptor) {
              try {
                currentRenderer.uploadTile(tile, image);
              } catch {
                failRenderer();
              }
            }
            if (descriptor) runtime.markSourceLoaded(requestedIdentity, tile);
            else runtime.markLoaded(tile);
            invalidateRendered(tile.key);
            requestSync();
          },
          (error) => {
            if (disposed || abort.signal.aborted || loads.get(tile.key) !== load) return;
            loads.delete(tile.key);
            runtime.markFailed(tile);
            vectors.delete(tile.key);
            styleLayers()?.evictVectorTile(tile);
            canvas.dataset.mapBaseTileError =
              error instanceof Error ? error.message : String(error);
            if (descriptor) sourceFailures.set(tile.key, canvas.dataset.mapBaseTileError);
            invalidateRendered(tile.key);
            requestSync();
            throw error;
          },
        )
        .catch((error) => {
          if (!disposed) onError(error);
        });
    }

    publishPendingTiles();
    publishSourceStats();
    return frame;
  }

  return {
    configureRelief,
    updateTileset,
    /** Tileset style features the Canvas2D fallback drew at a viewport point (#346). */
    queryCanvasStyleLayers(point: { x: number; y: number }, layers: readonly string[]) {
      return canvasStyleLayers?.queryRenderedFeatures(point, layers) ?? [];
    },
    /** The canvases lost their pixels (backing-store reset); the next frame renders. */
    invalidatePixels() {
      invalidateRendered();
    },
    dispose() {
      disposed = true;
      tileReader?.dispose();
      unsubscribePersistence?.();
      for (const entries of inactive.values())
        for (const resource of entries.values()) resource.image.close();
      inactive.clear();
      vectors.clear();
      canvasStyleLayers?.dispose();
      canvasStyleLayers = null;
      canvasRelief?.dispose();
      canvasRelief = null;
      fallbackCanvas.removeEventListener("contextrestored", restoreCanvasFrame);
      cancelSettle();
      cancelRendererRetry();
      cancelDeviceLossMonitor();
      if (renderRequest !== null) cancelAnimationFrame(renderRequest);
      renderRequest = null;
      lastFrame = null;
      applicationFrame = null;
    },
    getStats() {
      const descriptor = tileset();
      const resources = [
        ...vectors.values(),
        ...[...inactive.values()].flatMap((entries) =>
          [...entries.values()].map((entry) => entry.vector),
        ),
      ];
      return {
        ...stats,
        ...frameStats,
        ...(descriptor
          ? {
              tileset: {
                descriptor,
                requests,
                decodes,
                bucketBuilds,
                cacheReuses,
                retainedTiles: resources.length,
                retainedBytes: resources.reduce(
                  (sum, resource) => sum + resource.bytes.byteLength + 512 * 512 * 4,
                  0,
                ),
                switchMs: sourceSwitchMs,
                state: canvas.dataset.mapSourceState ?? "loading",
                error: canvas.dataset.mapBaseTileError ?? null,
                ...(unsubscribePersistence
                  ? { persistence: getMapsTileStore().status() }
                  : {}),
              },
            }
          : {}),
      };
    },
    getViewState() {
      return frameViewState(lastFrame ?? syncFrame());
    },
    getVisibleBounds() {
      return (lastFrame ?? syncFrame()).visibleBounds;
    },
    getVisibleTiles() {
      const frame = lastFrame ?? syncFrame();
      const unique = new Map<string, MapsRasterTileId>();
      for (const placement of frame.placements) {
        // Margin-only placements are drawn for translation, not visible.
        if (placement.visible !== false) unique.set(placement.tile.key, placement.tile);
      }
      return [...unique.values()];
    },
    requestRender,
    setApplicationFrame,
    setRetainedApplicationPoints,
    canvasPatternSource,
    terrain,
    retainedApplicationPointsActive: () =>
      retainedPoints !== null &&
      retainedPoints.renderer === renderer() &&
      !(hasPitchUnsafeRetainedGroups() && projectsShapes()),
    syncFrame,
  };
}

function sameIdSet(left: ReadonlySet<string>, right: ReadonlySet<string> | undefined) {
  const other = right ?? new Set<string>();
  if (left.size !== other.size) return false;
  for (const id of left) if (!other.has(id)) return false;
  return true;
}

/** Equal apart from the center: the cameras differ at most by a screen translation. */
function sameCameraShape(
  left: MapsFlatRasterFrame["camera"],
  right: MapsFlatRasterFrame["camera"],
) {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.zoom === right.zoom &&
    left.bearing === right.bearing &&
    left.pitch === right.pitch
  );
}

function sameCamera(left: MapsFlatRasterFrame["camera"], right: MapsFlatRasterFrame["camera"]) {
  return (
    left.center[0] === right.center[0] &&
    left.center[1] === right.center[1] &&
    sameCameraShape(left, right)
  );
}

function frameViewState(frame: MapsFlatRasterFrame): MapViewState {
  const viewState: MapViewState = {
    center: frame.camera.center,
    zoom: frame.camera.zoom,
  };

  if (frame.camera.bearing !== 0) {
    viewState.bearing = frame.camera.bearing;
  }
  if (frame.camera.pitch !== 0) {
    viewState.pitch = frame.camera.pitch;
  }

  return viewState;
}

async function loadRasterTile(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: {
      Accept: RASTER_TILE_ACCEPT,
    },
    signal,
  });
  if (!response.ok) {
    throw new Error(`raster tile request failed with HTTP ${response.status}: ${url}`);
  }

  return createImageBitmap(await response.blob());
}

/**
 * A `raster-dem` tile's pixels as MapLibre's `RasterDEMTileSource` reads them: decoded without
 * color-space conversion or premultiplication, then read back through a 2D canvas.
 */
async function loadDemTile(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { Accept: RASTER_TILE_ACCEPT }, signal });
  if (!response.ok) {
    throw new Error(`raster-dem tile request failed with HTTP ${response.status}: ${url}`);
  }
  const image = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  try {
    if (image.width !== image.height) throw new Error(`raster-dem tile is not square: ${url}`);
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("raster-dem: no 2D canvas to read the tile");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    return {
      rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      size: image.width,
    };
  } finally {
    image.close();
  }
}

/**
 * MapLibre's `loadSprite` for one sprite URL: `<url>@2x` on high-density screens, its `.json`
 * index and its `.png` sheet read back as straight-alpha RGBA through a 2D canvas, as
 * MapLibre reads sprite pixels.
 */
async function fetchMapsSprite(url: string) {
  const format = (globalThis.devicePixelRatio || 1) > 1 ? "@2x" : "";
  const resource = (extension: string) => {
    const parsed = new URL(url, globalThis.location?.href);
    parsed.pathname += `${format}${extension}`;
    return parsed.toString();
  };
  const [index, sheet] = await Promise.all([fetch(resource(".json")), fetch(resource(".png"))]);
  if (!index.ok) throw new Error(`sprite ${resource(".json")}: HTTP ${index.status}`);
  if (!sheet.ok) throw new Error(`sprite ${resource(".png")}: HTTP ${sheet.status}`);
  const json = await index.text();
  const bitmap = await createImageBitmap(await sheet.blob());
  try {
    const { height, width } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d", {
      willReadFrequently: true,
    });
    if (!context) throw new Error("sprite: no 2D canvas to read the sheet");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    return {
      height,
      json,
      rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      width,
    };
  } finally {
    bitmap.close();
  }
}

function buildRasterTileUrl(url: string, tile: MapsRasterTileId) {
  return url
    .replaceAll("{z}", String(tile.z))
    .replaceAll("{x}", String(tile.x))
    .replaceAll("{y}", String(tile.y))
    .replaceAll("{s}", "a");
}

function drawCanvasFrame(
  canvas: HTMLCanvasElement,
  images: Map<string, ImageBitmap>,
  frame: MapsFlatRasterFrame,
  margin: number,
  viewportOnly: boolean,
  basemap: {
    style: MapsVectorBasemapStyle | undefined;
    tile(key: string): ShortbreadTilePixels | null;
  },
  drawRelief: (
    context: CanvasRenderingContext2D,
    devicePixelRatio: number,
    subdivisions: number,
  ) => void,
) {
  const context = canvas.getContext("2d");
  if (!context) return 0;

  const ratio = Math.max(1, window.devicePixelRatio || 1);
  // The render camera maps into the whole surface: the viewport grown by `margin`.
  const viewport = {
    height: frame.camera.height + 2 * margin,
    width: frame.camera.width + 2 * margin,
  };
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  // A translucent background must not accumulate over the previous frame.
  if (frame.background) context.clearRect(0, 0, viewport.width, viewport.height);
  context.fillStyle = frame.background ? premultipliedCssColor(frame.background) : MAP_BACKGROUND;
  context.fillRect(0, 0, viewport.width, viewport.height);
  if (frame.sky) drawCanvasSky(context, frame.sky, viewport.width, margin);

  const subdivisions = frame.camera.pitch === 0 ? 1 : CANVAS_PROJECTIVE_SUBDIVISIONS;
  let drawnTiles = 0;
  // The settled frame after a motion is not `viewportOnly` and draws every tile's geometry.
  const bitmapsOnly =
    viewportOnly &&
    needsShortbreadBitmaps(
      frame.placements.flatMap((placement) =>
        placement.visible === false ? [] : (basemap.tile(placement.tile.key) ?? []),
      ),
      frame.camera.pitch !== 0,
    );
  for (const placement of frame.placements) {
    // Margin-only tiles exist for translation; a viewport-only render skips them.
    if (viewportOnly && placement.visible === false) continue;
    const image = images.get(placement.tile.key);
    if (!image) continue;
    // A decoded basemap tile draws its geometry; a fading one uses its bitmap.
    const vectorTile =
      !bitmapsOnly && (placement.opacity ?? 1) === 1 ? basemap.tile(placement.tile.key) : null;
    const corners =
      vectorTile && frame.camera.pitch === 0
        ? projectAffineTile(placement, frame.renderCamera, viewport)
        : null;
    if (
      vectorTile &&
      (corners
        ? drawShortbreadTile(context, vectorTile, corners, ratio, basemap.style)
        : drawPitchedShortbreadTile(
            context,
            vectorTile,
            placement,
            frame.renderCamera,
            viewport,
            ratio,
            basemap.style,
          ))
    ) {
      drawnTiles += 1;
      continue;
    }
    context.globalAlpha = placement.opacity ?? 1;
    if (
      drawCanvasRasterTile(
        context,
        image,
        // As on WebGPU: only raster tiles, and only at rest, snap to the pixel grid.
        viewportOnly || basemap.tile(placement.tile.key)
          ? placement
          : alignRasterPlacement(placement, frame.renderCamera),
        frame.renderCamera,
        viewport,
        ratio,
        subdivisions,
      )
    ) {
      drawnTiles += 1;
    }
    context.globalAlpha = 1;
  }
  drawRelief(context, ratio, subdivisions);
  // Layers above the basemap have their own canvas on top, so the fog does not reach them.
  if (frame.fog) drawCanvasFog(context, frame.fog, viewport.width, margin);

  return drawnTiles;
}

/** Sizes the backing store to the CSS box; returns whether it changed (and was cleared). */
function resizeCanvasBackingStore(canvas: HTMLCanvasElement) {
  const size = getCanvasCssSize(canvas);
  const ratio = Math.max(1, window.devicePixelRatio || 1);
  const width = Math.max(1, Math.round(size.width * ratio));
  const height = Math.max(1, Math.round(size.height * ratio));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

function getCanvasCssSize(canvas: HTMLCanvasElement) {
  const rect = canvas.getBoundingClientRect();
  return {
    height: Math.max(1, Math.round(rect.height || canvas.clientHeight || 1)),
    width: Math.max(1, Math.round(rect.width || canvas.clientWidth || 1)),
  };
}

/** What the Tileset renders from: picking callbacks and interactive layer ids lay nothing out. */
function tilesetStyleKey(
  style: MapsVectorBasemapStyle | undefined,
  layers: MapsTilesetLayers | undefined,
) {
  return JSON.stringify([style, layers?.glyphs, layers?.layers]);
}
