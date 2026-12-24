// Presents the Rust camera on the base canvases: when a frame is planned and rendered, when a
// retained render is translated instead, and what happens when the wgpu renderer fails. The
// tiles, relief, style layers and application geometry of a frame have their own modules.
import { drawCanvasFrame } from "./canvas-base-frame";
import type {
  MapsFlatRasterFrame,
  MapsFlatRasterRuntime,
  MapsRasterTileId,
  MapsRasterTilePlacement,
} from "./flat-runtime-wasm";
import type { MapViewState } from "./map-display";
import {
  createMapsApplicationGeometry,
  type MapsApplicationTransport,
} from "./maps-application-geometry";
import type { MapsBaseSurface } from "./maps-base-surface";
import { createMapsBaseTiles } from "./maps-base-tiles";
import type {
  MapsBrowserRuntimeOptions,
  MapsTerrainSurface,
  MapsTileImageLoader,
} from "./maps-browser-runtime-contract";
import { createMapsReliefTiles } from "./maps-relief-tiles";
import { createMapsStyleLayers } from "./maps-style-layers";
import { fadeRasterPlacements } from "./raster-tile-transition";
import type { MapsWgpuBaseMapRenderer, MapsWgpuFrameStats } from "./wgpu-base-map-wasm";

const DEVICE_LOSS_POLL_MS = 250;
/**
 * Quiet time without camera motion before a translated frame is re-rendered crisply.
 * Pointer input is not frame-aligned, so a single idle frame is not "motion stopped".
 */
const SETTLE_DELAY_MS = 100;

type Camera = MapsFlatRasterFrame["camera"];

export type MapsFramePresenter = ReturnType<typeof createMapsFramePresenter>;

export function createMapsFramePresenter({
  busy,
  canvas,
  config,
  fallbackCanvas,
  loadTile,
  mapMaxZoom,
  onError,
  onRendererFailure,
  rasterUrl,
  renderer,
  runtime,
  surface,
  transport,
  wasmPackage,
}: {
  /** A camera frame (flight, gesture, inertia, command) is scheduled for the next frame. */
  busy(): unknown;
  canvas: HTMLCanvasElement;
  config(): MapsBrowserRuntimeOptions;
  fallbackCanvas: HTMLCanvasElement;
  loadTile: MapsTileImageLoader["load"];
  mapMaxZoom(): number;
  onError(error: unknown): void;
  /** Retires the renderer: `renderer()` is `null` afterwards. */
  onRendererFailure(): void;
  rasterUrl?: string;
  renderer(): MapsWgpuBaseMapRenderer | null;
  runtime: MapsFlatRasterRuntime;
  surface: MapsBaseSurface;
  transport: MapsApplicationTransport | null;
  wasmPackage?: string;
}) {
  let disposed = false;
  let lastFrame: MapsFlatRasterFrame | null = null;
  let preparingCameraFrame = false;
  // The last full render: its camera, whether its margin holds content (so pure
  // pans can be presented by translation), and the tiles it placed. Pixels are only
  // re-rendered when something it drew changed or the camera change is not a
  // translation inside the margin.
  let rendered: { camera: Camera; overscan: boolean; tiles: Set<string> } | null = null;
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
  let rendererRetryFrame: number | null = null;
  let deviceLossMonitorTimer: number | null = null;
  let drawnTilesAttribute = "0";
  let pendingTilesAttribute = "0";
  let vectorTilesAttribute: string | null = null;
  const stats = { lastRenderMs: 0, renders: 0, translatedFrames: 0 };
  let frameStats: MapsWgpuFrameStats | null = null;

  const styleLayers = createMapsStyleLayers({
    config,
    mapMaxZoom,
    onError,
    onSpriteDecoded: () => config().onCameraFrame?.(),
    renderer,
    requestRender,
    runtime,
    vectorTiles: () => tiles.vectorTiles(),
    wasmPackage,
  });
  const tiles = createMapsBaseTiles({
    canvas,
    config,
    invalidate,
    loadTile,
    onArrival: requestSync,
    onError,
    onRendererError: failRenderer,
    rasterUrl,
    renderer,
    runtime,
    styleLayers,
    wasmPackage,
  });
  const relief = createMapsReliefTiles({
    loadTile,
    onError,
    onGroundChange: requestSync,
    onPendingChange: publishPendingTiles,
    relief: () => config().relief,
    renderer,
    requestRender,
    runtime,
    wasmPackage,
  });
  const application = createMapsApplicationGeometry({
    drapes: relief.liftsGround,
    ensureFrame() {
      if (!preparingCameraFrame && !lastFrame) syncFrame();
    },
    invalidate,
    onRendererError: failRenderer,
    projectsShapes: () => !relief.liftsGround() && (lastFrame?.camera.pitch ?? 0) !== 0,
    redraw() {
      if (preparingCameraFrame) return;
      if (lastFrame) renderFrame(lastFrame);
      else syncFrame();
    },
    renderer,
    transport,
  });
  startDeviceLossMonitor();
  fallbackCanvas.addEventListener("contextrestored", redrawLastFrame);

  function publishPendingTiles() {
    const value = String(tiles.pendingTiles() + relief.pendingTiles());
    if (value !== pendingTilesAttribute) {
      pendingTilesAttribute = value;
      canvas.dataset.mapBasePendingTiles = value;
    }
    tiles.publishRetainedTiles();
  }

  /** Marks rendered pixels stale; a tile only matters if the last render placed it. */
  function invalidate(tileKey?: string) {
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
      redrawLastFrame();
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
      surface.margin === 0 ||
      !frame.surface?.overscan ||
      camera.pitch !== 0 ||
      !sameCameraShape(base, camera)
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
      Math.abs(x) > surface.margin ||
      Math.abs(y) > surface.margin
    ) {
      return false;
    }
    surface.setTranslation(x, y);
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
    surface.setTranslation(0, 0);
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
        surface.setTranslation(0, 0);
      }
      return true;
    }
    // Raised ground does not move with the map plane, and is picked where it was drawn.
    return !relief.liftsGround() && presentByTranslation(frame);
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
    if (!renderer()) return;
    deviceLossMonitorTimer = window.setInterval(() => {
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
    if (rendererRetryFrame !== null) return;
    rendererRetryFrame = requestAnimationFrame(() => {
      rendererRetryFrame = null;
      redrawLastFrame();
    });
  }

  function failRenderer() {
    cancelRendererRetry();
    cancelDeviceLossMonitor();
    invalidate();
    if (!renderer()) return;
    onRendererFailure();
    // Device loss also invalidates the layer backend, even on an idle camera.
    prepareCameraLayers();
  }

  function redrawLastFrame() {
    if (lastFrame) renderFrame(lastFrame);
  }

  function prepareCameraLayers() {
    preparingCameraFrame = true;
    try {
      config().onCameraFrame?.();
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
    const now = performance.now();
    const available = new Set(
      frame.placements.filter((p) => tiles.images.has(p.tile.key)).map((p) => p.tile.key),
    );
    const { placements, animating } = fadeRasterPlacements(
      frame.placements,
      available,
      tiles.loadedAt,
      now,
    );
    stats.renders += 1;
    const currentRenderer = renderer();
    if (currentRenderer) {
      try {
        const drawnTiles = renderWgpu(currentRenderer, frame, placements, viewportOnly);
        if (drawnTiles === 0 && available.size > 0 && !config().tileset) {
          retainRenderedFrame(null);
          scheduleRendererRetry();
          return;
        }
        cancelRendererRetry();
        retainRenderedFrame(frame, viewportOnly);
        setDrawnTiles(drawnTiles);
        // Patterns cross-fade for 300 ms after an integer zoom is crossed (#323).
        if (animating || currentRenderer.isCrossFading?.()) requestRender();
        return;
      } catch {
        failRenderer();
      }
    }

    cancelRendererRetry();
    const refines = renderCanvas(frame, placements, viewportOnly, now);
    if (animating || refines) requestRender();
  }

  /** Returns the number of tiles drawn. */
  function renderWgpu(
    currentRenderer: MapsWgpuBaseMapRenderer,
    frame: MapsFlatRasterFrame,
    placements: MapsRasterTilePlacement[],
    viewportOnly: boolean,
  ) {
    const started = performance.now();
    const hasRelief = Boolean(config().relief);
    if (hasRelief) currentRenderer.setReliefCamera?.(frame.camera);
    currentRenderer.setFrameSky?.(frame.sky ?? null);
    currentRenderer.setFrameFog?.(frame.fog ?? null);
    currentRenderer.setFrameBackground?.(frame.background ?? null);
    styleLayers.prepareFrame(currentRenderer);
    const drawnTiles = currentRenderer.render(
      placements,
      frame.renderCamera,
      application.frame(),
      frame.surface?.margin ?? 0,
      viewportClip(frame, viewportOnly),
    );
    if (hasRelief) relief.requestTiles(currentRenderer);
    relief.syncGround(currentRenderer);
    if (relief.liftsGround()) config().onTerrainFrame?.();
    styleLayers.finishFrame(currentRenderer);
    stats.lastRenderMs = performance.now() - started;
    recordFrameStats(currentRenderer);
    return drawnTiles;
  }

  /** Returns whether the frame still refines and wants another. */
  function renderCanvas(
    frame: MapsFlatRasterFrame,
    placements: MapsRasterTilePlacement[],
    viewportOnly: boolean,
    now: number,
  ) {
    frameStats = null;
    const margin = frame.surface?.margin ?? 0;
    const started = performance.now();
    relief.configure();
    relief.syncGround(null);
    let shading = false;
    const drawnTiles = drawCanvasFrame(
      fallbackCanvas,
      tiles.images,
      { ...frame, placements },
      margin,
      viewportOnly,
      { style: config().tilesetStyle, tile: tiles.pixels },
      (context, devicePixelRatio, subdivisions) => {
        shading = relief.drawCanvas(context, {
          camera: frame.camera,
          devicePixelRatio,
          margin,
          moving: viewportOnly,
          subdivisions,
        });
      },
    );
    relief.requestCanvasTiles(shading);
    const crossFading = styleLayers.drawCanvas(
      fallbackCanvas,
      placements,
      frame.renderCamera,
      margin,
      viewportClip(frame, viewportOnly),
      now,
    );
    stats.lastRenderMs = performance.now() - started;
    retainRenderedFrame(frame, viewportOnly);
    setDrawnTiles(drawnTiles);
    return shading || crossFading;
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
    invalidate();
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

  /** Plans the current Rust camera, presents it and loads the tiles it asks for. */
  function syncFrame(): MapsFlatRasterFrame {
    syncedFrameTime = document.timeline?.currentTime;
    void styleLayers.loadSprite();
    const frame = tiles.plan();
    presentFrame(frame);
    tiles.requestTiles(frame);
    publishPendingTiles();
    return frame;
  }

  return {
    application,
    canvasPatternSource: styleLayers.canvasPatternSource,
    configureRelief: relief.configure,
    queryCanvasStyleLayers: styleLayers.queryCanvas,
    requestRender,
    syncFrame,
    updateTileset: () => tiles.updateTileset(syncFrame),
    /** The canvases lost their pixels (backing-store reset); the next frame renders. */
    invalidatePixels: () => invalidate(),
    /** 3D terrain as the last frame drew it (#352). */
    terrain(): MapsTerrainSurface | null {
      const current = relief.liftsGround() ? renderer() : null;
      if (!current?.unprojectOnTerrain || !current.projectOnTerrain) return null;
      return {
        projectPacked: (coordinates) => current.projectOnTerrain!(coordinates),
        unproject: (x, y) => current.unprojectOnTerrain!(x, y),
      };
    },
    getStats() {
      const tileset = tiles.tilesetStats();
      return { ...stats, ...frameStats, ...(tileset ? { tileset } : {}) };
    },
    getViewState: () => frameViewState(lastFrame ?? syncFrame()),
    getVisibleBounds: () => (lastFrame ?? syncFrame()).visibleBounds,
    getVisibleTiles() {
      const frame = lastFrame ?? syncFrame();
      const unique = new Map<string, MapsRasterTileId>();
      for (const placement of frame.placements) {
        // Margin-only placements are drawn for translation, not visible.
        if (placement.visible !== false) unique.set(placement.tile.key, placement.tile);
      }
      return [...unique.values()];
    },
    dispose() {
      disposed = true;
      tiles.dispose();
      styleLayers.dispose();
      relief.dispose();
      fallbackCanvas.removeEventListener("contextrestored", redrawLastFrame);
      cancelSettle();
      cancelRendererRetry();
      cancelDeviceLossMonitor();
      if (renderRequest !== null) cancelAnimationFrame(renderRequest);
      renderRequest = null;
      lastFrame = null;
    },
  };
}

/** The part of the surface a frame without its margin fills. */
function viewportClip({ camera }: MapsFlatRasterFrame, viewportOnly: boolean) {
  return viewportOnly ? { height: camera.height, width: camera.width } : null;
}

/** Equal apart from the center: the cameras differ at most by a screen translation. */
function sameCameraShape(left: Camera, right: Camera) {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.zoom === right.zoom &&
    left.bearing === right.bearing &&
    left.pitch === right.pitch
  );
}

function sameCamera(left: Camera, right: Camera) {
  return (
    left.center[0] === right.center[0] &&
    left.center[1] === right.center[1] &&
    sameCameraShape(left, right)
  );
}

export function frameViewState({ camera }: MapsFlatRasterFrame): MapViewState {
  const viewState: MapViewState = { center: camera.center, zoom: camera.zoom };
  if (camera.bearing !== 0) viewState.bearing = camera.bearing;
  if (camera.pitch !== 0) viewState.pitch = camera.pitch;
  return viewState;
}
