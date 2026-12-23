// The base map's tiles in the browser: Rust plans, caches and names them; this module fetches,
// decodes and holds what the plan asks for, for a raster source or a switchable Tileset.
import type {
  MapsFlatRasterFrame,
  MapsFlatRasterRuntime,
  MapsRasterTileId,
} from "./flat-runtime-wasm";
import type {
  MapsBrowserRuntimeOptions,
  MapsRendererStats,
  MapsTileImageLoader,
} from "./maps-browser-runtime-contract";
import { buildRasterTileUrl } from "./maps-image-requests";
import type { MapsStyleLayers } from "./maps-style-layers";
import { createPersistentMapsTilesetTileReader, getMapsTileStore } from "./maps-tile-persistence";
import type { MapsTileset } from "./maps-tileset";
import type { MapsTilesetLayers, MapsVectorBasemapStyle } from "./maps-tileset-style";
import { createMapsTilesetTileReader, type MapsTilesetTileReader } from "./maps-tileset-transport";
import { paintShortbreadTile } from "./shortbread-tile-paint";
import type { ShortbreadTilePixels } from "./shortbread-tile-pixels";
import { decodeShortbreadTilePixels } from "./vector-tile-wasm";
import type { MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

type VectorTile = { bytes: Uint8Array; pixels: ShortbreadTilePixels; tile: MapsRasterTileId };
type TileLoad = { abort: AbortController; tile: MapsRasterTileId };

export function createMapsBaseTiles({
  canvas,
  config,
  invalidate,
  loadTile,
  onArrival,
  onError,
  onRendererError,
  rasterUrl,
  renderer,
  runtime,
  styleLayers,
  wasmPackage,
}: {
  canvas: HTMLCanvasElement;
  config(): Pick<
    MapsBrowserRuntimeOptions,
    "tilePersistence" | "tileset" | "tilesetLayers" | "tilesetStyle"
  >;
  /** Marks rendered pixels stale; with a key, only if the last render placed that tile. */
  invalidate(tileKey?: string): void;
  loadTile: MapsTileImageLoader["load"];
  /** A tile settled: the plan changes. */
  onArrival(): void;
  onError(error: unknown): void;
  onRendererError(): void;
  /** Tile template of a raster source; unset for a Tileset, or a style without tiles. */
  rasterUrl?: string;
  renderer(): MapsWgpuBaseMapRenderer | null;
  runtime: MapsFlatRasterRuntime;
  styleLayers: MapsStyleLayers;
  wasmPackage?: string;
}) {
  let disposed = false;
  const images = new Map<string, ImageBitmap>();
  const loads = new Map<string, TileLoad>();
  const loadedAt = new Map<string, number>();
  const vectors = new Map<string, VectorTile>();
  const sourceFailures = new Map<string, string>();
  const inactive = new Map<string, Map<string, { vector: VectorTile; image: ImageBitmap }>>();
  let activeDescriptor = config().tileset;
  let sourceIdentity = activeDescriptor ? runtime.activateTileset(activeDescriptor) : "";
  let persistenceKey = JSON.stringify(config().tilePersistence);
  let unsubscribePersistence: (() => void) | null = null;
  let tileReader = activeDescriptor ? createTileReader(activeDescriptor, sourceIdentity) : null;
  publishPersistenceStats();
  let styleKey = tilesetStyleKey(config());
  let sourceSwitchStarted = performance.now();
  let sourceSwitchMs: number | null = null;
  let requests = 0;
  let decodes = 0;
  let bucketBuilds = 0;
  let cacheReuses = 0;
  let retainedTilesAttribute: string | null = null;
  styleLayers.configure(sourceIdentity);

  /** Persistence wraps browser I/O only; Rust still names the source and schedules its tiles. */
  function createTileReader(descriptor: MapsTileset, identity: string) {
    const reader = createMapsTilesetTileReader(descriptor);
    const option = config().tilePersistence;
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

  function retainedImages() {
    let count = images.size;
    for (const entries of inactive.values()) count += entries.size;
    return count;
  }

  function publishSourceStats() {
    const { tileset } = config();
    if (!tileset) return;
    canvas.dataset.mapSourceId = tileset.sourceId;
    canvas.dataset.mapSourceRevision = tileset.dataRevision;
    canvas.dataset.mapSourceIdentity = sourceIdentity;
    canvas.dataset.mapSourceRequests = String(requests);
    canvas.dataset.mapSourceDecodes = String(decodes);
    canvas.dataset.mapSourceBucketBuilds = String(bucketBuilds);
    canvas.dataset.mapSourceCacheReuses = String(cacheReuses);
    canvas.dataset.mapSourceRetainedTiles = String(retainedImages());
    canvas.dataset.mapSourceState = canvas.dataset.mapBaseTileError
      ? "error"
      : loads.size
        ? "loading"
        : "ready";
    if (loads.size === 0 && sourceFailures.size === 0 && sourceSwitchMs === null)
      sourceSwitchMs = performance.now() - sourceSwitchStarted;
    if (sourceSwitchMs !== null) canvas.dataset.mapSourceSwitchMs = String(sourceSwitchMs);
  }

  /** Swaps the active source for `nextIdentity`, keeping the decoded tiles of both. */
  function switchSource(nextIdentity: string) {
    const retained = new Map<string, { vector: VectorTile; image: ImageBitmap }>();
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
    for (const [key, resource] of restored ?? []) {
      images.set(key, resource.image);
      vectors.set(key, resource.vector);
      cacheReuses++;
    }
  }

  /**
   * Follows a changed Tileset, style or persistence option. `present` draws the result; it is
   * not called when nothing on screen can have changed.
   */
  function updateTileset(present: () => void) {
    const { tileset: descriptor, tilePersistence, tilesetStyle } = config();
    if (!descriptor) return;
    // Transport equality only controls browser I/O lifetime. Rust still supplies
    // the resource namespace and clears its pending/failed state on a refresh.
    const transportChanged =
      JSON.stringify(activeDescriptor?.transport) !== JSON.stringify(descriptor.transport);
    const nextIdentity =
      descriptor === activeDescriptor ? sourceIdentity : runtime.activateTileset(descriptor);
    activeDescriptor = descriptor;
    const changed = sourceIdentity !== nextIdentity;
    const nextPersistenceKey = JSON.stringify(tilePersistence);
    const persistenceChanged = persistenceKey !== nextPersistenceKey;
    persistenceKey = nextPersistenceKey;
    if (changed || transportChanged || persistenceChanged) {
      // Rust validates before any in-flight browser work is cancelled.
      tileReader?.dispose();
      tileReader = createTileReader(descriptor, nextIdentity);
      publishPersistenceStats();
      abortLoads();
      sourceFailures.clear();
      delete canvas.dataset.mapBaseTileError;
      sourceSwitchStarted = performance.now();
      sourceSwitchMs = null;
    }
    if (changed) switchSource(nextIdentity);
    const nextStyleKey = tilesetStyleKey(config());
    const styleChanged = styleKey !== nextStyleKey;
    if (changed || styleChanged) {
      styleKey = nextStyleKey;
      styleLayers.configure(sourceIdentity);
      void styleLayers.loadGlyphs();
      for (const [key, vector] of vectors) {
        images.get(key)?.close();
        images.set(key, paintShortbreadTile(vector.pixels, tilesetStyle));
      }
      invalidate();
    }
    if (changed || transportChanged || styleChanged) present();
    publishSourceStats();
  }

  function abortLoads() {
    for (const load of loads.values()) load.abort.abort();
    loads.clear();
  }

  /** Lets go of what Rust's tile cache cancelled or evicted. */
  function release(frame: MapsFlatRasterFrame) {
    for (const tile of frame.cancellations) {
      loads.get(tile.key)?.abort.abort();
      loads.delete(tile.key);
    }
    for (const tile of frame.evictions) {
      loadedAt.delete(tile.key);
      invalidate(tile.key);
      try {
        renderer()?.evictTile(tile);
      } catch {
        onRendererError();
      }
      images.get(tile.key)?.close();
      images.delete(tile.key);
      vectors.delete(tile.key);
      styleLayers.evictTile(tile);
    }
    if (!config().tileset) return;
    for (const [identity, z, x, y] of runtime.takeSourceEvictions()) {
      const entries = inactive.get(identity);
      const key = `${z}/${x}/${y}`;
      styleLayers.evictSourceTile(identity, { key, z, x, y });
      entries?.get(key)?.image.close();
      entries?.delete(key);
      if (entries?.size === 0) inactive.delete(identity);
    }
  }

  /** Plans the frame of the current Rust camera. */
  function plan() {
    let frame = runtime.frame();
    release(frame);
    if (rasterUrl === undefined && !config().tileset) {
      // A style without tiles: nothing will arrive.
      while (frame.requests.length > 0) {
        for (const tile of frame.requests) runtime.markLoaded(tile);
        frame = runtime.frame();
      }
    }
    return frame;
  }

  async function decodeTile(
    reader: MapsTilesetTileReader,
    tile: MapsRasterTileId,
    signal: AbortSignal,
  ) {
    const bytes = await reader.fetchTile(tile, signal);
    try {
      return { bytes, pixels: await decodeShortbreadTilePixels(bytes, wasmPackage) };
    } catch (error) {
      // Undecodable stored bytes are discarded; the network answers once instead.
      if (!reader.settleTile?.(bytes, false)) throw error;
      signal.throwIfAborted();
    }
    const fresh = await reader.fetchTile(tile, signal);
    try {
      return { bytes: fresh, pixels: await decodeShortbreadTilePixels(fresh, wasmPackage) };
    } catch (error) {
      reader.settleTile?.(fresh, false);
      throw error;
    }
  }

  async function loadVectorTile({ abort, tile }: TileLoad, isCurrent: () => boolean) {
    const reader = tileReader!;
    requests++;
    const { bytes, pixels } = await decodeTile(reader, tile, abort.signal);
    abort.signal.throwIfAborted();
    if (!isCurrent()) throw new DOMException("Stale source tile", "AbortError");
    // Only bytes this Map View decoded for its current source may be persisted.
    reader.settleTile?.(bytes, true);
    decodes++;
    vectors.set(tile.key, { bytes, pixels, tile });
    const retainedOnGpu = renderer() !== null;
    const laidOut = styleLayers.uploadTile(tile, bytes, abort.signal);
    if (retainedOnGpu) {
      bucketBuilds++;
      decodes++;
    }
    await laidOut;
    return paintShortbreadTile(pixels, config().tilesetStyle);
  }

  /** Loads a tile the plan asks for; `onArrival` follows once it settles. */
  function request(tile: MapsRasterTileId) {
    const abort = new AbortController();
    const load = { abort, tile };
    loads.set(tile.key, load);
    const identity = sourceIdentity;
    const isVector = Boolean(config().tileset);
    const image = isVector
      ? loadVectorTile(
          load,
          () => !disposed && loads.get(tile.key) === load && identity === sourceIdentity,
        )
      : loadTile(buildRasterTileUrl(rasterUrl!, tile), tile, abort.signal);
    // A cancelled fetch/decode may finish after this tile has been requested again, or
    // after the Map View has changed its source.
    const isStale = () => disposed || abort.signal.aborted || loads.get(tile.key) !== load;
    image
      // Tiles settle once the style's sprite arrived, as MapLibre's style waits for it.
      .then(async (loaded) => {
        await styleLayers.loadSprite();
        return loaded;
      })
      .then(
        (loaded) => {
          if (isStale()) {
            loaded.close();
            return;
          }
          loads.delete(tile.key);
          images.set(tile.key, loaded);
          loadedAt.set(tile.key, performance.now());
          sourceFailures.delete(tile.key);
          if (sourceFailures.size === 0) delete canvas.dataset.mapBaseTileError;
          if (isVector) {
            runtime.markSourceLoaded(identity, tile);
          } else {
            try {
              renderer()?.uploadTile(tile, loaded);
            } catch {
              onRendererError();
            }
            runtime.markLoaded(tile);
          }
          invalidate(tile.key);
          onArrival();
        },
        (error) => {
          if (isStale()) return;
          loads.delete(tile.key);
          runtime.markFailed(tile);
          vectors.delete(tile.key);
          styleLayers.evictTile(tile);
          const message = error instanceof Error ? error.message : String(error);
          canvas.dataset.mapBaseTileError = message;
          if (isVector) sourceFailures.set(tile.key, message);
          invalidate(tile.key);
          onArrival();
          throw error;
        },
      )
      .catch((error) => {
        if (!disposed) onError(error);
      });
  }

  return {
    images: images as ReadonlyMap<string, ImageBitmap>,
    /** When each tile arrived, for its fade. */
    loadedAt: loadedAt as ReadonlyMap<string, number>,
    plan,
    updateTileset,
    pendingTiles: () => loads.size,
    vectorTiles: () => vectors.values(),
    /** The decoded geometry of a Tileset tile, which the Canvas fallback draws crisply. */
    pixels: (key: string) => vectors.get(key)?.pixels ?? null,
    /** Starts the loads a presented plan asks for. */
    requestTiles(frame: MapsFlatRasterFrame) {
      for (const tile of frame.requests) {
        if (!loads.has(tile.key) && !images.has(tile.key)) request(tile);
      }
      publishSourceStats();
    },
    /**
     * Decoded tile images held for the active and inactive sources (#447). Rust's tile cache
     * capacity bounds them and names every eviction; this is all the tile memory the Canvas
     * fallback retains.
     */
    publishRetainedTiles() {
      const value = String(retainedImages());
      if (value === retainedTilesAttribute) return;
      retainedTilesAttribute = value;
      canvas.dataset.mapBaseRetainedTiles = value;
    },
    tilesetStats(): MapsRendererStats["tileset"] {
      const descriptor = config().tileset;
      if (!descriptor) return undefined;
      const retained = [...vectors.values()];
      for (const entries of inactive.values()) {
        for (const { vector } of entries.values()) retained.push(vector);
      }
      return {
        descriptor,
        requests,
        decodes,
        bucketBuilds,
        cacheReuses,
        retainedTiles: retained.length,
        retainedBytes: retained.reduce(
          (sum, vector) => sum + vector.bytes.byteLength + 512 * 512 * 4,
          0,
        ),
        switchMs: sourceSwitchMs,
        state: canvas.dataset.mapSourceState ?? "loading",
        error: canvas.dataset.mapBaseTileError ?? null,
        ...(unsubscribePersistence ? { persistence: getMapsTileStore().status() } : {}),
      };
    },
    dispose() {
      disposed = true;
      tileReader?.dispose();
      unsubscribePersistence?.();
      abortLoads();
      for (const entries of inactive.values())
        for (const { image } of entries.values()) image.close();
      inactive.clear();
      vectors.clear();
      for (const image of images.values()) image.close();
      images.clear();
    },
  };
}

/** What the Tileset renders from: picking callbacks and interactive layer ids lay nothing out. */
function tilesetStyleKey({
  tilesetLayers,
  tilesetStyle,
}: {
  tilesetLayers?: MapsTilesetLayers;
  tilesetStyle?: MapsVectorBasemapStyle;
}) {
  return JSON.stringify([tilesetStyle, tilesetLayers?.glyphs, tilesetLayers?.layers]);
}
