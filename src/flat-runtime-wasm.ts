import type { CanvasMapLinePiece } from "./canvas-map-renderer";
import type { MapsTileset } from "./maps-tileset";
import { importMapsWasmModule, type MapsWasmModuleBase } from "./aggregation-wasm";
import type { MapBounds, MapViewState } from "./map-display";
import type { MapScreenMapPlaneScale } from "./map-screen-render-frame";

export type MapsRasterTileId = {
  key: string;
  x: number;
  y: number;
  z: number;
};

export type MapsRasterRenderCamera = {
  /**
   * Local-plane offset (CSS px, +x east, +y north) that puts raster tiles on the pixel grid at
   * rest, as MapLibre does. Applied to raster tile geometry only, never during motion.
   */
  rasterAlignment?: [x: number, y: number];
  viewProjection: [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
};

export type MapsRasterTilePlacement = {
  tile: MapsRasterTileId;
  /** Presentation-only alpha for a newly loaded tile (default 1). */
  opacity?: number;
  worldCopy: number;
  localWest: number;
  localNorth: number;
  localSize: number;
  screenX: number;
  screenY: number;
  screenWidth: number;
  screenHeight: number;
  /** False for placements that only fill the render-surface margin. */
  visible?: boolean;
};

/**
 * The band above the horizon line (#379), in viewport CSS pixels. `horizonY` runs down from
 * the viewport's top edge; colors are premultiplied. Transparent colors show the page.
 */
export type MapsFlatRasterSky = {
  horizonBlend: number;
  horizonColor: readonly [r: number, g: number, b: number, a: number];
  horizonY: number;
  skyColor: readonly [r: number, g: number, b: number, a: number];
};

/**
 * The style's fog over flat ground, in viewport CSS pixels. Fog depth is linear in the screen
 * height, from 0 at `centerY` to 1 at `farY` above it; the fog covers `groundBlend` to 1.
 */
export type MapsFlatRasterFog = {
  centerY: number;
  farY: number;
  fogColor: readonly [r: number, g: number, b: number, a: number];
  groundBlend: number;
  horizonBlend: number;
  horizonColor: readonly [r: number, g: number, b: number, a: number];
  opacity: number;
};

export type MapsFlatRasterFrame = {
  camera: {
    bearing: number;
    center: [longitude: number, latitude: number];
    height: number;
    pitch: number;
    width: number;
    zoom: number;
  };
  cancellations: MapsRasterTileId[];
  evictions: MapsRasterTileId[];
  placements: MapsRasterTilePlacement[];
  /** The render camera maps into the viewport grown by `surface.margin` per side. */
  renderCamera: MapsRasterRenderCamera;
  requests: MapsRasterTileId[];
  /** The sky band, when the camera has the horizon in view. */
  sky?: MapsFlatRasterSky | null;
  /** The style's fog, when the camera is pitched enough for it. */
  fog?: MapsFlatRasterFog | null;
  /** Premultiplied RGBA of a background-only style; absent keeps the surface default. */
  background?: readonly [r: number, g: number, b: number, a: number] | null;
  /**
   * Render-surface geometry. With `overscan`, the margin holds map content, so a pure
   * screen translation of this frame is a valid presentation of a panned camera.
   */
  surface?: { margin: number; overscan: boolean };
  visibleBounds: {
    crossesAntimeridian: boolean;
    east: number;
    north: number;
    south: number;
    spansFullWorld: boolean;
    west: number;
  };
};

export type MapsFlatRasterRuntimeConfig = {
  bearing?: number;
  center: [longitude: number, latitude: number];
  height: number;
  limits?: {
    cacheCapacity: number;
    loadConcurrency: number;
    maxVisibleTiles: number;
  };
  maxBounds?: MapBounds;
  pitch?: number;
  /** Presentation-only render-surface margin, CSS px per side (default 0). */
  renderMargin?: number;
  source: {
    maxZoom: number;
    minZoom: number;
    tileSize: number;
  };
  width: number;
  zoom: number;
};

export type MapsFlatRasterRuntime = {
  activateTileset(source: MapsTileset): string;
  takeSourceEvictions(): Array<[source: string, z: number, x: number, y: number]>;
  markSourceLoaded(source: string, tile: MapsRasterTileId): void;
  dispose(): void;
  fitBounds(bounds: MapBounds, padding: number, maxZoom: number): void;
  /**
   * Starts an animated `flyTo` from the presented camera on MapLibre's flight trajectory
   * (#433). Rust owns the trajectory, constraints and cancellation: any other camera
   * command supersedes it. Returns the duration in ms; `0` jumped to the target.
   */
  flyTo(
    viewState: MapViewState,
    durationMs: number | undefined,
    minZoom: number,
    maxZoom: number,
  ): number;
  /** Presents the flight `elapsedMs` after it started; whether it continues. */
  advanceFlight(elapsedMs: number): boolean;
  /** Ends the in-flight `flyTo` on the presented camera. */
  cancelFlight(): void;
  /** Advances scheduling; dispatch the returned work and retain the frame for reads/redraws. */
  frame(): MapsFlatRasterFrame;
  markFailed(tile: MapsRasterTileId): void;
  markLoaded(tile: MapsRasterTileId): void;
  /** The GeoJSON tile pieces of a line at a floored zoom, near the line's own world copy (#470). */
  linePieces?(
    coordinates: readonly (readonly [number, number])[],
    tileZoom: number,
  ): CanvasMapLinePiece[];
  /** The screen-to-map-plane scale at a screen point under pitch (#386), else `null`. */
  mapPlaneScale?(x: number, y: number): MapScreenMapPlaneScale | null;
  panBetween(previousX: number, previousY: number, currentX: number, currentY: number): void;
  panBy(deltaX: number, deltaY: number): void;
  project(longitude: number, latitude: number): [x: number, y: number];
  projectPacked(coordinates: Float64Array): Float64Array;
  resize(width: number, height: number): void;
  /** Rotates by `deltaBearing` degrees keeping the ground point under (x, y) fixed. */
  rotateAbout(deltaBearing: number, x: number, y: number): void;
  /** The style's `sky` as JSON (`{"sky": ...}`), or an empty string for none. */
  setSkyStyle(style: string): void;
  /**
   * How far 3D terrain falls and rises around the camera center, as `[min, max]` meters, or
   * empty for flat ground: it decides which tiles are in view and at which zoom.
   */
  setGroundRelief?(range: Float64Array): void;
  /**
   * Meters the point a gesture grabbed on 3D terrain lies above the camera center: pans, zooms
   * and rotations hold the plane at that height. 0 is the map plane.
   */
  setAnchorHeight?(meters: number): void;
  /** The constant `background-color` as JSON, or an empty string for the surface default. */
  setBackgroundStyle(style: string): void;
  setViewState(viewState: MapViewState): void;
  unproject(x: number, y: number): [longitude: number, latitude: number];
  /** Current camera zoom, without planning a frame. */
  zoom(): number;
  zoomAbout(deltaZoom: number, x: number, y: number, minZoom: number, maxZoom: number): void;
};

type MapsFlatRasterWasmRuntime = {
  activateTileset(source: MapsTileset): string;
  takeSourceEvictions(): Array<[source: string, z: number, x: number, y: number]>;
  markSourceLoaded(source: string, z: number, x: number, y: number): void;
  fitBounds(
    west: number,
    south: number,
    east: number,
    north: number,
    padding: number,
    maxZoom: number,
  ): void;
  /** Packed frame; layout documented with `pack_frame_plan` in maps-wasm. */
  framePacked(): Float64Array;
  flyTo(
    longitude: number,
    latitude: number,
    zoom: number,
    bearing: number,
    pitch: number,
    durationMs: number | undefined,
    minZoom: number,
    maxZoom: number,
  ): number;
  advanceFlight(elapsedMs: number): boolean;
  cancelFlight(): void;
  setSkyStyle(style: string): void;
  setGroundRelief(range: Float64Array): void;
  setAnchorHeight(meters: number): void;
  /** The constant `background-color` as JSON, or an empty string for the surface default. */
  setBackgroundStyle(style: string): void;
  free?: () => void;
  markFailed(z: number, x: number, y: number): void;
  markLoaded(z: number, x: number, y: number): void;
  /** Packed pieces; layout documented with `line_pieces` in maps-wasm. */
  linePieces?(coordinates: Float64Array, tileZoom: number): Float64Array;
  mapPlaneScale?(x: number, y: number): Float64Array | number[] | undefined;
  panBetween(previousX: number, previousY: number, currentX: number, currentY: number): void;
  panBy(deltaX: number, deltaY: number): void;
  project(longitude: number, latitude: number): [x: number, y: number];
  projectPacked(coordinates: Float64Array): Float64Array;
  resize(width: number, height: number): void;
  rotateAbout(deltaBearing: number, x: number, y: number): void;
  setViewState(
    longitude: number,
    latitude: number,
    zoom: number,
    bearing: number,
    pitch: number,
  ): void;
  unproject(x: number, y: number): [longitude: number, latitude: number];
  zoom(): number;
  zoomAbout(deltaZoom: number, x: number, y: number, minZoom: number, maxZoom: number): void;
};

type MapsFlatRasterWasmRuntimeConstructor = new (
  config: MapsFlatRasterRuntimeConfig,
) => MapsFlatRasterWasmRuntime;

type MapsFlatRasterWasmModule = MapsWasmModuleBase & {
  MapsFlatRasterRuntime?: MapsFlatRasterWasmRuntimeConstructor;
};

export async function loadMapsFlatRasterRuntime(
  config: MapsFlatRasterRuntimeConfig,
  packageName?: string,
): Promise<MapsFlatRasterRuntime> {
  const wasmModule = await importMapsWasmModule<MapsFlatRasterWasmModule>("core", packageName);
  const Constructor = wasmModule.MapsFlatRasterRuntime;

  if (!Constructor) {
    throw new Error("Maps WASM flat raster runtime is unavailable.");
  }

  const runtime = new Constructor(config);
  let disposed = false;

  return {
    activateTileset(source) {
      assertLive(disposed);
      return runtime.activateTileset(source);
    },
    takeSourceEvictions() {
      assertLive(disposed);
      return runtime.takeSourceEvictions();
    },
    markSourceLoaded(source, tile) {
      assertLive(disposed);
      runtime.markSourceLoaded(source, tile.z, tile.x, tile.y);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      runtime.free?.();
    },
    fitBounds(bounds, padding, maxZoom) {
      assertLive(disposed);
      runtime.fitBounds(...bounds, padding, maxZoom);
    },
    frame() {
      assertLive(disposed);
      return decodePackedRasterFrame(runtime.framePacked());
    },
    flyTo(viewState, durationMs, minZoom, maxZoom) {
      assertLive(disposed);
      return runtime.flyTo(
        viewState.center[0],
        viewState.center[1],
        viewState.zoom,
        viewState.bearing ?? 0,
        viewState.pitch ?? 0,
        durationMs,
        minZoom,
        maxZoom,
      );
    },
    advanceFlight(elapsedMs) {
      assertLive(disposed);
      return runtime.advanceFlight(elapsedMs);
    },
    cancelFlight() {
      if (!disposed) runtime.cancelFlight();
    },
    setBackgroundStyle(style) {
      assertLive(disposed);
      runtime.setBackgroundStyle(style);
    },
    setAnchorHeight(meters) {
      assertLive(disposed);
      runtime.setAnchorHeight(meters);
    },
    setGroundRelief(range) {
      assertLive(disposed);
      runtime.setGroundRelief(range);
    },
    setSkyStyle(style) {
      assertLive(disposed);
      runtime.setSkyStyle(style);
    },
    markFailed(tile) {
      assertLive(disposed);
      runtime.markFailed(tile.z, tile.x, tile.y);
    },
    markLoaded(tile) {
      assertLive(disposed);
      runtime.markLoaded(tile.z, tile.x, tile.y);
    },
    linePieces(coordinates, tileZoom) {
      assertLive(disposed);
      const packed = runtime.linePieces?.(new Float64Array(coordinates.flat()), tileZoom);
      return packed ? unpackLinePieces(packed, coordinates[0]?.[0] ?? 0) : [];
    },
    mapPlaneScale(x, y) {
      assertLive(disposed);
      const scale = runtime.mapPlaneScale?.(x, y);
      return scale && scale.length === 4 ? [scale[0]!, scale[1]!, scale[2]!, scale[3]!] : null;
    },
    panBetween(previousX, previousY, currentX, currentY) {
      assertLive(disposed);
      runtime.panBetween(previousX, previousY, currentX, currentY);
    },
    panBy(deltaX, deltaY) {
      assertLive(disposed);
      runtime.panBy(deltaX, deltaY);
    },
    project(longitude, latitude) {
      assertLive(disposed);
      return runtime.project(longitude, latitude);
    },
    projectPacked(coordinates) {
      assertLive(disposed);
      return runtime.projectPacked(coordinates);
    },
    resize(width, height) {
      assertLive(disposed);
      runtime.resize(width, height);
    },
    rotateAbout(deltaBearing, x, y) {
      assertLive(disposed);
      runtime.rotateAbout(deltaBearing, x, y);
    },
    setViewState(viewState) {
      assertLive(disposed);
      runtime.setViewState(
        viewState.center[0],
        viewState.center[1],
        viewState.zoom,
        viewState.bearing ?? 0,
        viewState.pitch ?? 0,
      );
    },
    unproject(x, y) {
      assertLive(disposed);
      return runtime.unproject(x, y);
    },
    zoom() {
      assertLive(disposed);
      return runtime.zoom();
    },
    zoomAbout(deltaZoom, x, y, minZoom, maxZoom) {
      assertLive(disposed);
      runtime.zoomAbout(deltaZoom, x, y, minZoom, maxZoom);
    },
  };
}

// Mirrors PACKED_FRAME_HEADER_LENGTH / PACKED_PLACEMENT_STRIDE / PACKED_TILE_STRIDE
// in crates/maps-wasm/src/engine_scenario.rs.
const PACKED_FRAME_HEADER_LENGTH = 67;
const PACKED_PLACEMENT_STRIDE = 12;
const PACKED_TILE_STRIDE = 3;

/** Decodes one packed Rust frame. JS object construction here replaces per-field WASM crossings. */
export function decodePackedRasterFrame(packed: Float64Array): MapsFlatRasterFrame {
  if (packed.length < PACKED_FRAME_HEADER_LENGTH) {
    throw new Error("Maps WASM returned a truncated raster frame.");
  }
  const placementCount = packed[29]!;
  const requestCount = packed[30]!;
  const cancellationCount = packed[31]!;
  const evictionCount = packed[32]!;
  const tilesStart = PACKED_FRAME_HEADER_LENGTH + placementCount * PACKED_PLACEMENT_STRIDE;
  if (
    packed.length !==
    tilesStart + (requestCount + cancellationCount + evictionCount) * PACKED_TILE_STRIDE
  ) {
    throw new Error("Maps WASM returned a malformed raster frame.");
  }

  const placements: MapsRasterTilePlacement[] = new Array(placementCount);
  for (let index = 0; index < placementCount; index += 1) {
    const offset = PACKED_FRAME_HEADER_LENGTH + index * PACKED_PLACEMENT_STRIDE;
    placements[index] = {
      tile: rasterTileAt(packed, offset),
      worldCopy: packed[offset + 3]!,
      localWest: packed[offset + 4]!,
      localNorth: packed[offset + 5]!,
      localSize: packed[offset + 6]!,
      screenX: packed[offset + 7]!,
      screenY: packed[offset + 8]!,
      screenWidth: packed[offset + 9]!,
      screenHeight: packed[offset + 10]!,
      visible: packed[offset + 11] === 1,
    };
  }
  const tiles = (start: number, count: number) => {
    const result: MapsRasterTileId[] = new Array(count);
    for (let index = 0; index < count; index += 1) {
      result[index] = rasterTileAt(packed, tilesStart + (start + index) * PACKED_TILE_STRIDE);
    }
    return result;
  };

  return {
    camera: {
      center: [packed[0]!, packed[1]!],
      zoom: packed[2]!,
      bearing: packed[3]!,
      pitch: packed[4]!,
      width: packed[5]!,
      height: packed[6]!,
    },
    renderCamera: {
      rasterAlignment: [packed[35]!, packed[36]!],
      viewProjection: Array.from(
        packed.subarray(7, 23),
      ) as MapsRasterRenderCamera["viewProjection"],
    },
    visibleBounds: {
      west: packed[23]!,
      south: packed[24]!,
      east: packed[25]!,
      north: packed[26]!,
      crossesAntimeridian: packed[27] === 1,
      spansFullWorld: packed[28] === 1,
    },
    placements,
    surface: { margin: packed[33]!, overscan: packed[34] === 1 },
    sky:
      packed[37] === 1
        ? {
            horizonBlend: packed[39]!,
            horizonColor: [packed[44]!, packed[45]!, packed[46]!, packed[47]!],
            horizonY: packed[38]!,
            skyColor: [packed[40]!, packed[41]!, packed[42]!, packed[43]!],
          }
        : null,
    fog:
      packed[53] === 1
        ? {
            centerY: packed[54]!,
            farY: packed[55]!,
            fogColor: [packed[59]!, packed[60]!, packed[61]!, packed[62]!],
            groundBlend: packed[56]!,
            horizonBlend: packed[57]!,
            horizonColor: [packed[63]!, packed[64]!, packed[65]!, packed[66]!],
            opacity: packed[58]!,
          }
        : null,
    background: packed[48] === 1 ? [packed[49]!, packed[50]!, packed[51]!, packed[52]!] : null,
    requests: tiles(0, requestCount),
    cancellations: tiles(requestCount, cancellationCount),
    evictions: tiles(requestCount + cancellationCount, evictionCount),
  };
}

/** `line_pieces` of maps-wasm, moved to the world copy of the line's first longitude. */
function unpackLinePieces(packed: Float64Array, firstLongitude: number): CanvasMapLinePiece[] {
  const shift = Math.floor((firstLongitude + 180) / 360) * 360;
  const pieces: CanvasMapLinePiece[] = [];
  for (let offset = 0; offset < packed.length; ) {
    const count = packed[offset + 4]!;
    const start = offset + 5;
    pieces.push({
      bounds: [
        packed[offset]! + shift,
        packed[offset + 1]!,
        packed[offset + 2]! + shift,
        packed[offset + 3]!,
      ],
      points: Array.from({ length: count }, (_, index) => [
        packed[start + 3 * index]! + shift,
        packed[start + 3 * index + 1]!,
        packed[start + 3 * index + 2]!,
      ]),
    });
    offset = start + 3 * count;
  }
  return pieces;
}

function rasterTileAt(packed: Float64Array, offset: number): MapsRasterTileId {
  const z = packed[offset]!;
  const x = packed[offset + 1]!;
  const y = packed[offset + 2]!;
  return { key: `${z}/${x}/${y}`, x, y, z };
}

function assertLive(disposed: boolean) {
  if (disposed) {
    throw new Error("Maps WASM flat raster runtime has been disposed.");
  }
}
