import { isMapsWebGpuAvailable, preferMapsWasmRendererModule } from "./aggregation-wasm";
import {
  areMapsViewStatesEqual,
  createMapsViewStateEchoTracker,
} from "./canvas-flat-view-state-sync";
import {
  loadMapsFlatRasterRuntime,
  type MapsFlatRasterFrame,
  type MapsFlatRasterRuntime,
} from "./flat-runtime-wasm";
import {
  normalizeMapMaxZoom,
  resolveTileLayerOptions,
  type MapBounds,
  type MapViewState,
  type MapViewStateChangeReason,
} from "./map-display";
import type { MapsApplicationTransport } from "./maps-application-geometry";
import { createMapsBaseSurface, normalizeRenderMargin } from "./maps-base-surface";
import type {
  MapsBaseRenderer,
  MapsBrowserRuntimeOptions,
  MapsCanvasFlatRuntimeController,
  MapsRetainedVectorBasemap,
} from "./maps-browser-runtime-contract";
import { createMapsCameraInput } from "./maps-camera-input";
import { createMapsCameraMotion } from "./maps-camera-motion";
import {
  createMapsFramePresenter,
  frameViewState,
  type MapsFramePresenter,
} from "./maps-frame-presenter";
import { loadRasterTile } from "./maps-image-requests";
import { createMapsTerrainGesture } from "./maps-terrain-gesture";
import { loadMapsWgpuBaseMapRenderer, type MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

export type {
  MapsBaseRenderer,
  MapsBrowserRuntimeOptions,
  MapsCanvasFlatRuntimeController,
  MapsRelief,
  MapsRendererStats,
  MapsRetainedVectorBasemap,
  MapsTerrainSurface,
  MapsTileImageLoader,
} from "./maps-browser-runtime-contract";

const DEFAULT_TILE_SIZE = 256;
const DEFAULT_SOURCE_MAX_ZOOM = 19;
const MAX_MAP_ZOOM = 22;

/** Browser resource/input owner. React is an optional lifecycle adapter. */
export function createMapsBrowserRuntime(
  canvas: HTMLCanvasElement,
  fallbackCanvas: HTMLCanvasElement,
  options: MapsBrowserRuntimeOptions,
) {
  let config = { ...options, viewState: copyViewState(options.viewState) };
  const identity = runtimeIdentity(config);
  const tileImageLoader = options.createTileImageLoader?.();
  const maxBounds = config.maxBounds ? ([...config.maxBounds] as MapBounds) : undefined;
  const wasmPackage = config.wasmPackage;
  // A WebGPU Map View loads the full renderer module; declare it before any loader starts so
  // the flat runtime and other core loaders share that one module instead of also fetching
  // the core module (#305). Without WebGPU every loader uses the smaller core module.
  if (isMapsWebGpuAvailable()) preferMapsWasmRendererModule();
  const renderMargin = normalizeRenderMargin(config.renderMargin);
  let cancelled = false;
  let resizeObserver: ResizeObserver | null = null;
  let activeRuntime: MapsFlatRasterRuntime | null = null;
  let activeRenderer: MapsWgpuBaseMapRenderer | null = null;
  let activeController: MapsCanvasFlatRuntimeController | null = null;
  let frames: MapsFramePresenter | null = null;
  const viewStateEchoTracker = createMapsViewStateEchoTracker();

  function assertActive() {
    if (cancelled) throw new Error("Maps browser runtime is disposed.");
  }
  function onError(error: unknown) {
    config.onError?.(error);
  }
  function maxZoom() {
    return normalizeMapMaxZoom(config.maxZoom) ?? MAX_MAP_ZOOM;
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
        onError(error);
      }
    }
  }
  function activateCanvasFallback() {
    activeRenderer?.dispose();
    activeRenderer = null;
    setBaseRenderer("canvas2d");
  }
  canvas.dataset.flatRuntime = "maps";
  canvas.dataset.mapBaseTiles = "0";
  canvas.style.touchAction = "none";
  fallbackCanvas.style.pointerEvents = "none";
  setBaseRenderer("pending");
  const surface = createMapsBaseSurface(canvas, fallbackCanvas, renderMargin);

  const terrainGesture = createMapsTerrainGesture({
    orientation: () => {
      const { bearing, pitch } = activeController?.getViewState() ?? {};
      return { bearing, pitch };
    },
    renderer: () => (activeController?.terrain() ? activeRenderer : null),
    runtime: () => activeRuntime,
  });
  const motion = createMapsCameraMotion({
    canvas,
    maxZoom,
    onError,
    presenter: () => frames && presentCamera,
    runtime: () => activeRuntime,
    terrainGesture,
  });
  const input = createMapsCameraInput({
    canRotate: !maxBounds,
    canvas,
    maxZoom,
    motion,
    onContextMenu: emitContextMenu,
    onError,
    presenting: () => frames !== null,
    runtime: () => activeRuntime,
    surface,
    terrainGesture,
  });

  function notifyViewState(frame: MapsFlatRasterFrame, reason: MapViewStateChangeReason) {
    const nextViewState = frameViewState(frame);
    viewStateEchoTracker.record(nextViewState);
    config.onViewStateChange(nextViewState, reason);
  }
  /** Draws the Rust camera and reports it. */
  function presentCamera(reason: MapViewStateChangeReason) {
    if (frames) notifyViewState(frames.syncFrame(), reason);
  }
  /** Draws the configured camera and reports it only where Rust constrained it. */
  function presentConfiguredCamera(reason: MapViewStateChangeReason) {
    if (!frames) return;
    const frame = frames.syncFrame();
    if (!areMapsViewStatesEqual(frameViewState(frame), config.viewState)) {
      notifyViewState(frame, reason);
    }
  }

  function applyBackground(runtime: MapsFlatRasterRuntime) {
    try {
      runtime.setBackgroundStyle(config.background ?? "");
    } catch (error) {
      onError(error);
    }
  }
  function applySky(runtime: MapsFlatRasterRuntime) {
    try {
      runtime.setSkyStyle(config.sky ?? "");
    } catch (error) {
      onError(error);
    }
  }
  function emitContextMenu(client: { x: number; y: number }) {
    const runtime = activeRuntime;
    if (!runtime) return;
    const position = surface.pointerPosition(client.x, client.y);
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
      onError(error);
    }
  }

  /** Loads the wgpu renderer and its application transport; `null` falls back to Canvas2D. */
  async function loadRenderer() {
    let renderer: MapsWgpuBaseMapRenderer | null = null;
    try {
      renderer = await loadMapsWgpuBaseMapRenderer(canvas, wasmPackage);
      const transport: MapsApplicationTransport = await import("./wgpu-application-frame");
      delete canvas.dataset.mapBaseRendererError;
      return { renderer, transport };
    } catch (error) {
      canvas.dataset.mapBaseRendererError = error instanceof Error ? error.message : String(error);
      renderer?.dispose();
      return { renderer: null, transport: null };
    }
  }

  async function initialize() {
    surface.resizeBackingStores();
    const size = surface.viewportSize();
    const initialViewState = copyViewState(config.viewState);
    // Its identity is fixed for this host lifetime.
    const rasterSource = config.tileset ? null : resolveTileLayerOptions(config.mapStyle);
    const source = config.tileset ?? rasterSource?.options;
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
          maxZoom: Math.round(source?.maxZoom ?? DEFAULT_SOURCE_MAX_ZOOM),
          minZoom: Math.round(source?.minZoom ?? 0),
          tileSize: Math.round(source?.tileSize ?? DEFAULT_TILE_SIZE),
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
    const { renderer, transport } = await loadRenderer();

    if (cancelled) {
      renderer?.dispose();
      return;
    }

    activeRenderer = renderer;

    // Loading can span committed configuration and layout changes. Apply the
    // latest request before the first frame/ready notification, not in a
    // React effect that may already have returned while loading.
    if (!areMapsViewStatesEqual(initialViewState, config.viewState)) {
      runtime.setViewState(config.viewState);
    }
    const latestSize = surface.viewportSize();
    if (latestSize.width !== size.width || latestSize.height !== size.height) {
      surface.resizeBackingStores();
      renderer?.resize(canvas.width, canvas.height);
      runtime.resize(latestSize.width, latestSize.height);
    }
    setBaseRenderer(renderer ? "wgpu" : "canvas2d");

    const presenter = createMapsFramePresenter({
      busy: motion.busy,
      canvas,
      config: () => config,
      fallbackCanvas,
      loadTile: (url, tile, signal) =>
        tileImageLoader ? tileImageLoader.load(url, tile, signal) : loadRasterTile(url, signal),
      mapMaxZoom: maxZoom,
      onError,
      onRendererFailure: activateCanvasFallback,
      rasterUrl: rasterSource?.url,
      renderer: () => activeRenderer,
      runtime,
      surface,
      transport,
      wasmPackage,
    });
    frames = presenter;
    const controller = createController(runtime, presenter);
    activeController = controller;

    resizeObserver = new ResizeObserver(() => {
      motion.cancelKineticPan();
      motion.cancelScheduled();
      const nextSize = surface.viewportSize();
      // Assigning a canvas size clears it: the retained frame is gone even when
      // the camera is not (the initial observation, a devicePixelRatio change).
      const reset = surface.resizeBackingStores();
      if (reset.base || reset.fallback) presenter.invalidatePixels();
      try {
        if (reset.base) activeRenderer?.resize(canvas.width, canvas.height);
      } catch {
        activateCanvasFallback();
      }
      runtime.resize(nextSize.width, nextSize.height);
      presentConfiguredCamera("prop-change");
    });
    resizeObserver.observe(canvas);

    presentConfiguredCamera("initial");
    config.onControllerReady?.(controller);
    config.onReady?.();
  }

  function createController(
    runtime: MapsFlatRasterRuntime,
    presenter: MapsFramePresenter,
  ): MapsCanvasFlatRuntimeController {
    const retainedVectorBasemap: MapsRetainedVectorBasemap = {
      evictTile(tile) {
        activeRenderer?.evictVectorTile(tile);
        presenter.requestRender();
      },
      setMaxZoom(sourceMaxZoom) {
        activeRenderer?.setVectorMaxZoom(sourceMaxZoom);
        presenter.requestRender();
      },
      setStyle(table) {
        activeRenderer?.setVectorStyle(table);
        presenter.requestRender();
      },
      uploadTile(tile, bytes) {
        if (!activeRenderer) return 0;
        const features = activeRenderer.uploadVectorTile(tile, bytes);
        presenter.requestRender();
        return features;
      },
    };

    return {
      fitBounds(bounds, fit = {}) {
        assertActive();
        motion.supersede();
        runtime.fitBounds(bounds, fit.padding ?? 0, fit.maxZoom ?? maxZoom());
        notifyViewState(presenter.syncFrame(), fit.reason ?? "fit-bounds");
      },
      flyTo(next, flight = {}) {
        assertActive();
        motion.flyTo(runtime, copyViewState(next), flight.durationMs);
      },
      getBaseRenderer() {
        return baseRenderer;
      },
      getRendererStats() {
        assertActive();
        return { backend: baseRenderer, ...presenter.getStats() };
      },
      getRetainedVectorBasemap() {
        assertActive();
        return activeRenderer ? retainedVectorBasemap : null;
      },
      flushCameraFrame() {
        assertActive();
        motion.flush();
      },
      getViewState() {
        assertActive();
        return presenter.getViewState();
      },
      getVisibleBounds() {
        assertActive();
        const bounds = presenter.getVisibleBounds();
        return [bounds.west, bounds.south, bounds.east, bounds.north];
      },
      getVisibleSpansFullWorld() {
        assertActive();
        return presenter.getVisibleBounds().spansFullWorld;
      },
      getVisibleTiles() {
        assertActive();
        return presenter.getVisibleTiles();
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
        return presenter.queryCanvasStyleLayers(point, layers);
      },
      renderApplicationFrame(frame, interaction = {}) {
        return !cancelled && presenter.application.drawProjected(frame, interaction);
      },
      renderRetainedApplicationPoints(frame, interaction, viewport) {
        return !cancelled && presenter.application.drawRetained(frame, interaction, viewport);
      },
      getCanvasPatternSource() {
        return cancelled ? null : presenter.canvasPatternSource();
      },
      isRetainedApplicationPointsActive() {
        return !cancelled && presenter.application.isRetained();
      },
      setViewState(next, reason = "programmatic") {
        assertActive();
        motion.jumpTo(runtime, copyViewState(next), reason);
      },
      subscribeBaseRenderer(listener) {
        baseRendererListeners.add(listener);
        return () => baseRendererListeners.delete(listener);
      },
      cancelNavigation() {
        motion.cancelKineticPan();
        motion.cancelScheduled();
        input.release();
      },
      unproject(x, y) {
        assertActive();
        return runtime.unproject(x, y);
      },
      terrain() {
        assertActive();
        return presenter.terrain();
      },
    };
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
    const previous = config;
    config = { ...next, viewState: copyViewState(next.viewState) };
    if (previous.sprite !== config.sprite) frames?.syncFrame();
    if (previous.relief !== config.relief) {
      frames?.configureRelief();
      frames?.syncFrame();
    }
    if (previous.background !== config.background && activeRuntime) {
      applyBackground(activeRuntime);
      frames?.syncFrame();
    }
    if (previous.sky !== config.sky && activeRuntime) {
      applySky(activeRuntime);
      frames?.syncFrame();
    }
    if (
      config.tileset &&
      (previous.tileset !== config.tileset ||
        previous.tilesetStyle !== config.tilesetStyle ||
        previous.tilesetLayers !== config.tilesetLayers ||
        JSON.stringify(previous.tilePersistence) !== JSON.stringify(config.tilePersistence))
    )
      frames?.updateTileset();
    if (!activeRuntime || !frames || areMapsViewStatesEqual(previous.viewState, config.viewState))
      return;
    if (viewStateEchoTracker.acknowledge(config.viewState)) return;
    viewStateEchoTracker.clear();
    motion.supersede();
    activeRuntime.setViewState(config.viewState);
    presentConfiguredCamera("prop-change");
  }
  function dispose() {
    if (cancelled) return;
    cancelled = true;
    activeController = null;
    resizeObserver?.disconnect();
    input.dispose();
    frames?.dispose();
    frames = null;
    motion.supersede();
    config.onControllerReady?.(null);
    baseRendererListeners.clear();
    viewStateEchoTracker.clear();
    tileImageLoader?.dispose();
    activeRenderer?.dispose();
    activeRenderer = null;
    activeRuntime?.dispose();
    activeRuntime = null;
    surface.restore();
  }
  const ready = initialize().catch((error: unknown) => {
    if (!cancelled) {
      const report = config.onError;
      dispose();
      report?.(error);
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
