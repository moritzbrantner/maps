// Hillshade on the Canvas2D fallback (#470). Rust (`MapsReliefFrames`,
// `crates/maps-wasm/src/relief_frames.rs`) plans the tiles the wgpu relief draws and shades each
// one into pixels; they are drawn like raster tiles. A style's `terrain` stays flat here.
import { importMapsWasmModule, type MapsWasmModuleBase } from "./aggregation-wasm";
import { drawCanvasRasterTile } from "./canvas-raster-projective";
import type {
  MapsFlatRasterFrame,
  MapsRasterRenderCamera,
  MapsRasterTileId,
} from "./flat-runtime-wasm";

type MapsReliefFramesWasm = {
  free?: () => void;
  plan(
    longitude: number,
    latitude: number,
    zoom: number,
    bearing: number,
    pitch: number,
    width: number,
    height: number,
    margin: number,
  ): Float64Array;
  reliefRequests(): string[];
  setReliefStyle(style: string): void;
  shade(
    layer: number,
    z: number,
    x: number,
    y: number,
    rotation: number,
    size: number,
  ): Uint8Array;
  uploadDemTile(
    source: string,
    z: number,
    x: number,
    y: number,
    size: number,
    rgba: Uint8Array,
  ): void;
};

type MapsReliefFramesModule = MapsWasmModuleBase & {
  MapsReliefFrames?: new () => MapsReliefFramesWasm;
};

export type MapsCanvasRelief = {
  dispose(): void;
  /**
   * Draws the hillshade of a frame on `context`, whose surface extends `margin` CSS px beyond
   * the viewport. Returns whether tiles still wait to be shaded: the host renders again.
   */
  draw(
    context: CanvasRenderingContext2D,
    frame: {
      camera: MapsFlatRasterFrame["camera"];
      devicePixelRatio: number;
      margin: number;
      /** A moving camera keeps tiles shaded for the bearing it started from. */
      moving: boolean;
      subdivisions: number;
    },
  ): boolean;
  /** Relief tiles the last frame lacked, as `"source|z|x|y"`. */
  reliefRequests(): string[];
  setReliefStyle(style: string): void;
  uploadDemTile(source: string, tile: MapsRasterTileId, size: number, rgba: Uint8Array): void;
};

// Mirrors RELIEF_DRAW_STRIDE in crates/maps-wasm/src/relief_frames.rs.
const DRAW_STRIDE = 22;
const TILE_EXTENT = 8192;
/** Pixels per shaded tile edge: two per DEM pixel, more than a tile covers at one device px. */
const SHADED_SIZE = 512;
/** Time a frame may spend shading, in ms; at least one tile is shaded per frame. */
const SHADE_BUDGET_MS = 12;
/** Shaded tiles kept beyond the current frame's, about 1 MB each. */
const SHADED_CACHE_TILES = 48;

type ShadedTile = { image: OffscreenCanvas; revision: number; rotation: number };

export async function loadMapsCanvasRelief(packageName?: string): Promise<MapsCanvasRelief> {
  const wasmModule = await importMapsWasmModule<MapsReliefFramesModule>("core", packageName);
  const Constructor = wasmModule.MapsReliefFrames;
  if (!Constructor) throw new Error("Maps WASM relief frames are unavailable.");
  return createCanvasRelief(new Constructor());
}

export function createCanvasRelief(frames: MapsReliefFramesWasm): MapsCanvasRelief {
  // Least recently drawn first.
  const shaded = new Map<string, ShadedTile>();
  /** One layer of the frame; its translucent tiles must not add up where they overlap. */
  let layerContext: OffscreenCanvasRenderingContext2D | null = null;

  function clearedLayer(width: number, height: number) {
    if (layerContext?.canvas.width !== width || layerContext.canvas.height !== height) {
      layerContext = new OffscreenCanvas(width, height).getContext("2d");
    } else {
      layerContext.setTransform(1, 0, 0, 1, 0, 0);
      layerContext.clearRect(0, 0, width, height);
    }
    layerContext?.setTransform(1, 0, 0, 1, 0, 0);
    return layerContext;
  }

  function shade(
    [layer, z, x, y]: readonly [number, number, number, number],
    rotation: number,
    revision: number,
  ): ShadedTile | null {
    const pixels = frames.shade(layer, z, x, y, rotation, SHADED_SIZE);
    if (pixels.length === 0) return null;
    // A new canvas per shading: the raster path keeps derived images by identity.
    const image = new OffscreenCanvas(SHADED_SIZE, SHADED_SIZE);
    const context = image.getContext("2d");
    if (!context) return null;
    context.putImageData(
      new ImageData(new Uint8ClampedArray(pixels), SHADED_SIZE, SHADED_SIZE),
      0,
      0,
    );
    return { image, revision, rotation };
  }

  return {
    dispose() {
      shaded.clear();
      layerContext = null;
      frames.free?.();
    },
    draw(context, { camera, devicePixelRatio, margin, moving, subdivisions }) {
      const packed = frames.plan(
        camera.center[0],
        camera.center[1],
        camera.zoom,
        camera.bearing,
        camera.pitch,
        camera.width,
        camera.height,
        margin,
      );
      const viewport = { height: camera.height + 2 * margin, width: camera.width + 2 * margin };
      const started = performance.now();
      let shadedNow = 0;
      let pending = false;
      const drawn = new Set<string>();
      const { height, width } = context.canvas;
      let layer = null as { context: OffscreenCanvasRenderingContext2D; index: number } | null;
      const compositeLayer = () => {
        if (!layer) return;
        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.drawImage(layer.context.canvas, 0, 0);
        context.restore();
        layer = null;
      };
      for (let offset = 0; offset < packed.length; offset += DRAW_STRIDE) {
        const id = [
          packed[offset]!,
          packed[offset + 1]!,
          packed[offset + 2]!,
          packed[offset + 3]!,
        ] as const;
        const revision = packed[offset + 4]!;
        const rotation = packed[offset + 5]!;
        const key = id.join("|");
        let tile = shaded.get(key) ?? null;
        const turned = tile?.rotation !== rotation;
        if (!tile || tile.revision !== revision || (turned && !moving)) {
          if (shadedNow === 0 || performance.now() - started < SHADE_BUDGET_MS) {
            tile = shade(id, rotation, revision) ?? tile;
            shadedNow += 1;
          } else {
            pending = true;
          }
        }
        if (!tile) continue;
        shaded.delete(key);
        shaded.set(key, tile);
        drawn.add(key);
        if (layer?.index !== id[0]) {
          compositeLayer();
          const cleared = clearedLayer(width, height);
          if (!cleared) break;
          cleared.scale(devicePixelRatio, devicePixelRatio);
          layer = { context: cleared, index: id[0] };
        }
        drawCanvasRasterTile(
          layer.context,
          tile.image,
          {
            localNorth: 0,
            localSize: TILE_EXTENT,
            localWest: 0,
          },
          {
            viewProjection: Array.from(
              packed.subarray(offset + 6, offset + DRAW_STRIDE),
            ) as MapsRasterRenderCamera["viewProjection"],
          },
          viewport,
          devicePixelRatio,
          subdivisions,
          true,
        );
      }
      compositeLayer();
      for (const key of shaded.keys()) {
        if (shaded.size <= drawn.size + SHADED_CACHE_TILES) break;
        if (!drawn.has(key)) shaded.delete(key);
      }
      return pending;
    },
    reliefRequests: () => frames.reliefRequests(),
    setReliefStyle(style) {
      shaded.clear();
      frames.setReliefStyle(style);
    },
    uploadDemTile(source, { x, y, z }, size, rgba) {
      frames.uploadDemTile(source, z, x, y, size, rgba);
    },
  };
}
