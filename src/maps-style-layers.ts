// Tileset style layers: which backend holds them (the wgpu renderer, else the Canvas2D
// fallback's own Rust state, #346), and the glyphs and sprite both backends draw them with.
import type { CanvasMapLinePiece } from "./canvas-map-renderer";
import {
  createCanvasSpriteImages,
  type CanvasMapPatternSource,
  type CanvasSpriteSheet,
} from "./canvas-sprite-images";
import { loadMapsCanvasStyleLayers, type MapsCanvasStyleLayers } from "./canvas-style-layers-wasm";
import type { MapsFlatRasterRuntime, MapsRasterTileId } from "./flat-runtime-wasm";
import type { MapsBrowserRuntimeOptions } from "./maps-browser-runtime-contract";
import { fetchMapsSprite } from "./maps-image-requests";
import { tilesetStyleTable } from "./maps-tileset-style";
import type { MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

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

export type MapsStyleLayers = ReturnType<typeof createMapsStyleLayers>;

export function createMapsStyleLayers({
  config,
  mapMaxZoom,
  onError,
  onSpriteDecoded,
  renderer,
  requestRender,
  runtime,
  vectorTiles,
  wasmPackage,
}: {
  config(): Pick<
    MapsBrowserRuntimeOptions,
    "sprite" | "tileset" | "tilesetLayers" | "tilesetStyle"
  >;
  /** The Map View's maximum zoom: style layers split tiles up to four zooms below it (#346). */
  mapMaxZoom(): number;
  onError(error: unknown): void;
  /** Canvas layers drawn before the sprite arrived left their patterns out. */
  onSpriteDecoded(): void;
  renderer(): MapsWgpuBaseMapRenderer | null;
  requestRender(): void;
  runtime: MapsFlatRasterRuntime;
  /** Every decoded tile of the active source. */
  vectorTiles(): Iterable<{ bytes: Uint8Array; tile: MapsRasterTileId }>;
  wasmPackage?: string;
}) {
  let disposed = false;
  let sourceIdentity = "";
  let canvasLayers: MapsCanvasStyleLayers | null = null;
  let canvasLayersLoad: Promise<void> | null = null;

  function backend(): StyleLayerBackend | null {
    return renderer() ?? canvasLayers;
  }

  /**
   * Loads the Canvas fallback's style layers once they are needed (a Canvas Map View with
   * `tilesetLayers`, or a renderer that fell back) and replays the decoded vector tiles.
   * Resolves once loaded; a failure is reported through `onError`, never silently dropped.
   */
  function ensureCanvasLayers(): Promise<void> {
    const { tileset, tilesetLayers } = config();
    const wanted = !renderer() && Boolean(tileset) && (tilesetLayers?.layers.length ?? 0) > 0;
    if (canvasLayers || !wanted) return Promise.resolve();
    canvasLayersLoad ??= loadMapsCanvasStyleLayers(wasmPackage).then(
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        canvasLayers = loaded;
        applyConfiguration();
        for (const { bytes, tile } of vectorTiles()) {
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
    return canvasLayersLoad;
  }

  function applyConfiguration() {
    const { tileset, tilesetLayers, tilesetStyle } = config();
    if (!tileset) return;
    const current = backend();
    if (!current) {
      void ensureCanvasLayers();
      return;
    }
    current.setVectorSource(sourceIdentity);
    current.setVectorMaxZoom(tileset.maxZoom);
    renderer()?.setVectorStyle(tilesetStyleTable(tilesetStyle));
    try {
      current.setVectorLayers(JSON.stringify(tilesetLayers?.layers ?? []));
    } catch (error) {
      onError(error);
    }
  }

  // Glyph ranges per backend: a replaced renderer starts without glyphs.
  const glyphRequests = new WeakMap<StyleLayerBackend, Map<string, Promise<void>>>();
  /** Loads the SDF glyph ranges the renderer's tiles still need (MapLibre's GlyphManager). */
  function loadGlyphs(): Promise<void> {
    const current = backend();
    const template = config().tilesetLayers?.glyphs;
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
            if (disposed || backend() !== current) return;
            current.addGlyphs(stack, start, new Uint8Array(buffer));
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
  function syncRelayout(current: { takeStyleRelayout?(): string[] | undefined }) {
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
          onSpriteDecoded();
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

  // The sprite per backend and URL (#323): a replaced renderer starts without images.
  const spriteRequests = new WeakMap<StyleLayerBackend, Map<string, Promise<void>>>();
  /** Loads the style's sprite into the renderer's image atlas (MapLibre's `loadSprite`). */
  function loadSprite(): Promise<void> {
    const url = config().sprite;
    if (!url) return Promise.resolve();
    const sheet = loadSpriteSheet(url);
    const current = backend();
    if (!current?.addSprite) return sheet.then(() => undefined);
    let requests = spriteRequests.get(current);
    if (!requests) spriteRequests.set(current, (requests = new Map()));
    let request = requests.get(url);
    if (!request) {
      request = sheet
        .then((loaded) => {
          if (!loaded || disposed || backend() !== current) return;
          current.addSprite!(loaded.json, loaded.rgba, loaded.width, loaded.height);
          requestRender();
        })
        .catch((error) => onError(error));
      requests.set(url, request);
    }
    return request;
  }

  const imagelessPatternSource: CanvasMapPatternSource = {
    images: () => null,
    linePieces: patternLinePieces,
  };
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

  /** Labels lay out once their glyph ranges arrived, as MapLibre waits for glyphs. */
  async function finishLayout(signal: AbortSignal) {
    if (!backend()) {
      // Loading replays every decoded tile, the one just uploaded included.
      await ensureCanvasLayers();
      signal.throwIfAborted();
    }
    if (backend()) {
      await loadGlyphs();
      signal.throwIfAborted();
    }
  }

  return {
    loadGlyphs,
    loadSprite,
    /** Hands the Tileset's style to the live backend, for tiles of the source `identity`. */
    configure(identity: string) {
      sourceIdentity = identity;
      applyConfiguration();
    },
    /** Gives the backend a decoded tile now; resolves once its labels can be laid out. */
    uploadTile(tile: MapsRasterTileId, bytes: Uint8Array, signal: AbortSignal) {
      backend()?.uploadVectorTile(tile, bytes);
      return finishLayout(signal);
    },
    evictTile(tile: MapsRasterTileId) {
      backend()?.evictVectorTile(tile);
    },
    evictSourceTile(identity: string, tile: MapsRasterTileId) {
      backend()?.evictVectorSourceTile(identity, tile);
    },
    /** Before the wgpu renderer draws a frame. */
    prepareFrame(current: MapsWgpuBaseMapRenderer) {
      if (config().tilesetLayers) current.setMapMaxZoom?.(mapMaxZoom());
    },
    /** After the wgpu renderer drew a frame. */
    finishFrame(current: MapsWgpuBaseMapRenderer) {
      if (config().tilesetLayers) syncRelayout(current);
    },
    /** Draws the layers on the Canvas fallback; returns whether patterns still cross-fade. */
    drawCanvas(...frame: Parameters<MapsCanvasStyleLayers["draw"]>) {
      if (!canvasLayers) {
        void ensureCanvasLayers();
        return false;
      }
      const configured = Boolean(config().tilesetLayers);
      let crossFading = false;
      try {
        if (configured) canvasLayers.setMapMaxZoom(mapMaxZoom());
        canvasLayers.draw(...frame);
        crossFading = canvasLayers.isCrossFading();
        if (configured) syncRelayout(canvasLayers);
      } catch (error) {
        onError(error);
      }
      return crossFading;
    },
    /** Tileset style features the Canvas2D fallback drew at a viewport point (#346). */
    queryCanvas(point: { x: number; y: number }, layers: readonly string[]) {
      return canvasLayers?.queryRenderedFeatures(point, layers) ?? [];
    },
    /** What Canvas dashes and patterns are drawn from; images once the sprite is decoded (#350). */
    canvasPatternSource() {
      if (!runtime.linePieces) return null;
      const url = config().sprite;
      return (url ? canvasPatternSources.get(url) : undefined) ?? imagelessPatternSource;
    },
    dispose() {
      disposed = true;
      canvasLayers?.dispose();
      canvasLayers = null;
    },
  };
}
