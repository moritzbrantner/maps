// Relief tiles (#324): the renderer plans which raster-dem (and, under terrain, raster)
// tiles each frame needs, as MapLibre's tile managers do; this module fetches and uploads them.
// The Canvas fallback plans its own hillshade (#470).
import { loadMapsCanvasRelief, type MapsCanvasRelief } from "./canvas-relief";
import type { MapsFlatRasterRuntime } from "./flat-runtime-wasm";
import type { MapsRelief, MapsTileImageLoader } from "./maps-browser-runtime-contract";
import { buildRasterTileUrl, loadDemTile } from "./maps-image-requests";
import type { MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

/** The relief calls the wgpu renderer and the Canvas2D fallback share (#470). */
type ReliefBackend = Pick<
  MapsWgpuBaseMapRenderer,
  "reliefRequests" | "setReliefStyle" | "uploadDemTile" | "uploadReliefRaster"
>;

export function createMapsReliefTiles({
  loadTile,
  onError,
  onGroundChange,
  onPendingChange,
  relief,
  renderer,
  requestRender,
  runtime,
  wasmPackage,
}: {
  loadTile: MapsTileImageLoader["load"];
  onError(error: unknown): void;
  /** The tile cover is planned for other ground now. */
  onGroundChange(): void;
  onPendingChange(): void;
  relief(): MapsRelief | undefined;
  renderer(): MapsWgpuBaseMapRenderer | null;
  requestRender(): void;
  runtime: MapsFlatRasterRuntime;
  wasmPackage?: string;
}) {
  let disposed = false;
  let canvasRelief: MapsCanvasRelief | null = null;
  let canvasReliefLoad: Promise<void> | null = null;
  const loads = new Map<string, AbortController>();
  const failures = new Set<string>();
  let configuredStyle: string | null = null;
  let configuredBackend: ReliefBackend | null = null;
  /** Whether the relief style lifts the ground (`terrain`). */
  let liftsGround = false;
  /** An upload not yet rendered: the next frame may want more tiles. */
  let dirty = false;
  /** `"min,max"` meters of the terrain the tile cover is planned for; empty for flat ground. */
  let groundRelief = "";

  function backend(): ReliefBackend | null {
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
        configure();
        requestRender();
      },
      (error) => {
        dirty = false;
        onPendingChange();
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

  /** Hands the style's relief to the live backend, once per style and backend. */
  function configure() {
    const style = relief()?.style ?? "";
    liftsGround = style !== "" && Boolean((JSON.parse(style) as { terrain?: unknown }).terrain);
    const current = backend();
    if (!current?.setReliefStyle) {
      // Not drawn until the fallback's relief has loaded.
      if (!renderer() && style !== "" && !canvasReliefLoad) {
        dirty = true;
        ensureCanvasRelief();
      }
      return;
    }
    if (style === configuredStyle && current === configuredBackend) return;
    configuredStyle = style;
    configuredBackend = current;
    for (const load of loads.values()) load.abort();
    loads.clear();
    failures.clear();
    try {
      current.setReliefStyle(style);
    } catch (error) {
      onError(error);
    }
    dirty = style !== "";
  }

  /** Plans tiles for the terrain just drawn, or for flat ground again without it (#352). */
  function syncGround(current: MapsWgpuBaseMapRenderer | null) {
    const range = (liftsGround && current?.groundRelief?.()) || new Float64Array();
    const key = range.join();
    if (key === groundRelief) return;
    groundRelief = key;
    runtime.setGroundRelief?.(range);
    onGroundChange();
  }

  /** Fetches the relief tiles the last frame asked for. */
  function requestTiles(current: ReliefBackend) {
    const spec = relief();
    dirty = false;
    if (!spec || !current.reliefRequests) {
      onPendingChange();
      return;
    }
    for (const request of current.reliefRequests()) {
      if (loads.has(request) || failures.has(request)) continue;
      const [id = "", z, x, y] = request.split("|");
      const source = spec.sources[id];
      if (!source) continue;
      const tile = { key: `${z}/${x}/${y}`, x: Number(x), y: Number(y), z: Number(z) };
      const abort = new AbortController();
      loads.set(request, abort);
      const url = buildRasterTileUrl(source.url, tile);
      const upload = source.dem
        ? loadDemTile(url, abort.signal).then(({ rgba, size }) => {
            if (abort.signal.aborted || backend() !== current) return;
            current.uploadDemTile!(id, tile, size, rgba);
          })
        : loadTile(url, tile, abort.signal).then((image) => {
            if (!abort.signal.aborted && backend() === current) {
              current.uploadReliefRaster?.(tile, image);
            }
            image.close();
          });
      upload
        .then(
          () => {
            if (loads.get(request) !== abort) return;
            loads.delete(request);
            dirty = true;
            requestRender();
          },
          (error) => {
            if (loads.get(request) !== abort) return;
            loads.delete(request);
            // Like MapLibre, a failed tile stays out instead of being retried every frame.
            failures.add(request);
            requestRender();
            if (!abort.signal.aborted) onError(error);
          },
        )
        .finally(onPendingChange);
    }
    onPendingChange();
  }

  configure();

  return {
    configure,
    requestTiles,
    syncGround,
    /** Whether the live renderer lifts the ground: layers then drape on it (#352). */
    liftsGround: () => liftsGround && renderer() !== null,
    pendingTiles: () => loads.size + (dirty ? 1 : 0),
    /** Draws the fallback's hillshade; returns whether it still refines and wants a frame. */
    drawCanvas(...[context, options]: Parameters<MapsCanvasRelief["draw"]>) {
      if (!canvasRelief || !relief()) return false;
      try {
        return canvasRelief.draw(context, options);
      } catch (error) {
        onError(error);
        return false;
      }
    },
    /** Fetches what the fallback's last frame asked for. */
    requestCanvasTiles(shading: boolean) {
      if (!canvasRelief || !relief()) return;
      requestTiles(canvasRelief);
      if (shading) {
        dirty = true;
        onPendingChange();
      }
    },
    dispose() {
      disposed = true;
      canvasRelief?.dispose();
      canvasRelief = null;
    },
  };
}
