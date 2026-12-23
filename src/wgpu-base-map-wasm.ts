import {
  importMapsWasmModule,
  isMapsWebGpuAvailable,
  type MapsWasmModuleBase,
} from "./aggregation-wasm";
import type {
  MapsFlatRasterFrame,
  MapsFlatRasterFog,
  MapsFlatRasterSky,
  MapsRasterRenderCamera,
  MapsRasterTileId,
  MapsRasterTilePlacement,
} from "./flat-runtime-wasm";
import type { MapsTilesetFeature } from "./maps-tileset-style";
import type { MapsWgpuApplicationFrame } from "./wgpu-application-frame";

// Mirrors PACKED_TILE_DRAW_HEADER_LENGTH / PACKED_TILE_DRAW_STRIDE in
// crates/maps-wasm/src/wgpu_geometry.rs.
const PACKED_TILE_DRAW_HEADER_LENGTH = 22;
const PACKED_TILE_DRAW_STRIDE = 7;

/**
 * Packs a frame's tile placements and render camera for Rust (`unpack_tile_draws`): the wgpu
 * renderer's `renderPacked` and the Canvas2D style layers (`MapsStyleLayerFrames.frame`) read
 * the same record. Grows and returns `buffer` (reused across frames; wasm-bindgen copies the
 * view into WASM memory) with the packed view.
 */
export function packMapsTileDraws(
  buffer: Float64Array<ArrayBuffer>,
  placements: readonly MapsRasterTilePlacement[],
  renderCamera: MapsRasterRenderCamera,
  surfaceMargin: number,
  viewportClip: { height: number; width: number } | null,
) {
  const capacity = PACKED_TILE_DRAW_HEADER_LENGTH + placements.length * PACKED_TILE_DRAW_STRIDE;
  if (buffer.length < capacity) buffer = new Float64Array(capacity * 2);
  buffer.set(renderCamera.viewProjection);
  buffer[16] = surfaceMargin;
  buffer[17] = viewportClip?.width ?? 0;
  buffer[18] = viewportClip?.height ?? 0;
  // Same ratio the host uses to size the canvas backing store.
  buffer[19] = Math.max(1, globalThis.devicePixelRatio || 1);
  // Pixel-grid alignment of raster tiles applies at rest only, as in MapLibre.
  const alignment = viewportClip ? undefined : renderCamera.rasterAlignment;
  buffer[20] = alignment?.[0] ?? 0;
  buffer[21] = alignment?.[1] ?? 0;
  let length = PACKED_TILE_DRAW_HEADER_LENGTH;
  for (const placement of placements) {
    if (viewportClip && placement.visible === false) continue;
    buffer[length] = placement.tile.z;
    buffer[length + 1] = placement.tile.x;
    buffer[length + 2] = placement.tile.y;
    buffer[length + 3] = placement.localWest;
    buffer[length + 4] = placement.localNorth;
    buffer[length + 5] = placement.localSize;
    buffer[length + 6] = placement.opacity ?? 1;
    length += PACKED_TILE_DRAW_STRIDE;
  }
  return { buffer, draws: buffer.subarray(0, length) };
}

// Async hosts can overlap while replacing a renderer on the same DOM canvas.
// Only the latest request may change that canvas or submit work to its surface.
const rendererOwners = new WeakMap<HTMLCanvasElement, object>();
/** Counters of the last rendered frame and of retained vector resources. */
export type MapsWgpuFrameStats = {
  /** Application geometry bytes written to GPU buffers by the last frame. */
  applicationUploadBytes: number;
  /** Retained application points currently held on the GPU. */
  retainedPoints: number;
  /** Cumulative points lowered from longitude/latitude (data changes only). */
  retainedPointPreparations: number;
  /** Cumulative anchor rebuilds of retained point offsets (first draw and rebases). */
  retainedPointRebases: number;
  /** Cumulative retained point instance bytes written to GPU buffers. */
  retainedPointUploadBytes: number;
  /** Retained point frames (world copies) drawn by the last frame. */
  retainedPointFrames: number;
  /** Retained application polygons currently held on the GPU. */
  retainedPolygons: number;
  /** Cumulative polygons lowered from longitude/latitude (data changes only). */
  retainedPolygonPreparations: number;
  /** Cumulative anchor rebuilds of retained polygon geometry (first draw and rebases). */
  retainedPolygonRebases: number;
  /** Cumulative retained polygon geometry bytes written to GPU buffers. */
  retainedPolygonUploadBytes: number;
  /** Retained polygon frames (world copies) drawn by the last frame. */
  retainedPolygonFrames: number;
  /**
   * Cumulative rebuilds of retained line geometry for a new floored zoom: lines follow
   * MapLibre's GeoJSON tiles of that zoom (geojson-vt simplification).
   */
  retainedPolygonTileZooms: number;
  drawCalls: number;
  rasterTiles: number;
  retainedVectorBytes: number;
  retainedVectorFeatures: number;
  retainedVectorLineTriangles: number;
  retainedVectorTiles: number;
  retainedVectorTriangles: number;
  vectorTiles: number;
};

export type MapsWgpuBaseMapRenderer = {
  dispose(): void;
  evictTile(tile: MapsRasterTileId): void;
  evictVectorTile(tile: MapsRasterTileId): void;
  frameStats(): MapsWgpuFrameStats;
  isDeviceLost(): boolean;
  render(
    placements: MapsRasterTilePlacement[],
    renderCamera: MapsRasterRenderCamera,
    applicationFrame?: MapsWgpuApplicationFrame | null,
    /** Render-surface margin (CSS px per side) the canvas extends beyond the viewport. */
    surfaceMargin?: number,
    /**
     * Viewport CSS size when only the viewport (the surface minus its margin) needs
     * pixels; margin-only placements are skipped and drawing is scissored to it.
     */
    viewportClip?: { width: number; height: number } | null,
  ): number;
  resize(width: number, height: number): void;
  /**
   * Retains an application point group on the GPU (#155): `[longitude, latitude]` pairs
   * (lowered once by Rust) and `MAPS_RETAINED_POINT_PAINT_STRIDE` paint values per point.
   * Frames reference the group from their painter order; camera frames do not re-upload it.
   * Absent on renderers without retained point support; frames are then projected.
   */
  setRetainedPoints?(group: number, lonLat: Float64Array, paint: Float32Array): number;
  /**
   * Replaces points of a retained group in place (#189): strictly increasing point
   * `indices`, their `[longitude, latitude]` pairs and paint records. Only those points are
   * lowered and re-uploaded. Absent on renderers without in-place updates; the group is
   * then replaced with `setRetainedPoints`.
   */
  updateRetainedPoints?(
    group: number,
    indices: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
  ): number;
  evictRetainedPoints?(group: number): void;
  /**
   * Retains an application shape group on the GPU: polygons (#196), lines and direction
   * markers (#195). Per-shape ring counts, per-ring point counts, `[longitude, latitude]`
   * pairs (lowered once by Rust) and `MAPS_RETAINED_POLYGON_PAINT_STRIDE` paint values per
   * shape, then each shape's `line-dasharray` length and the concatenated arrays (#322),
   * then each shape's `fill-pattern` or `line-pattern` image (#323, #349). Camera frames do not re-upload it.
   * Absent on renderers without retained shapes.
   */
  setRetainedPolygons?(
    group: number,
    ringCounts: Uint32Array,
    pointCounts: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
    dashCounts: Uint32Array,
    dashes: Float32Array,
    patterns: string[],
  ): number;
  /**
   * Replaces shapes of a retained shape group in place (#189): strictly increasing shape
   * `indices`, then those shapes as `setRetainedPolygons` takes a group. Only they are
   * lowered and their geometry rewritten. Absent on renderers without in-place updates; the
   * group is then replaced with `setRetainedPolygons`.
   */
  updateRetainedPolygons?(
    group: number,
    indices: Uint32Array,
    ringCounts: Uint32Array,
    pointCounts: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
    dashCounts: Uint32Array,
    dashes: Float32Array,
    patterns: string[],
  ): number;
  evictRetainedPolygons?(group: number): void;
  /** Style table from `createMapsVectorBasemapStyleTable`. */
  setVectorStyle(table: Float32Array): void;
  /**
   * Tileset style layers (#321, #322, #323): a JSON array of MapLibre style-spec `fill`,
   * `line`, `circle` and point `symbol` layers drawn over the vector basemap. Throws on
   * unsupported properties.
   */
  setVectorLayers(layers: string): void;
  /**
   * Adds a style sprite (#323): its JSON index and its sheet's straight-alpha RGBA pixels.
   * `fill-pattern` and `line-pattern` images resolve against every sprite added. Returns the image count.
   */
  addSprite?(json: string, rgba: Uint8Array, width: number, height: number): number;
  /**
   * Whether the last frame drew patterns mid zoom cross-fade, or left terrain tile targets
   * stale (#324), so the host renders again.
   */
  isCrossFading?(): boolean;
  /**
   * Relief (#324): the MapLibre style JSON whose `raster-dem` sources, `hillshade` layers and
   * `terrain` the renderer draws (empty clears it). Throws on unsupported paint.
   */
  setReliefStyle?(style: string): void;
  /** The camera the next frame plans relief tiles for. */
  setReliefCamera?(camera: MapsFlatRasterFrame["camera"]): void;
  /** The next frame's band above the horizon line, or `null` when none is in view. */
  setFrameSky?(sky: MapsFlatRasterSky | null): void;
  /** The next frame's fog over the ground, or `null` for none. */
  setFrameFog?(fog: MapsFlatRasterFog | null): void;
  /** The next frame's premultiplied background RGBA; null keeps the surface default. */
  setFrameBackground?(color: readonly [number, number, number, number] | null): void;
  /** Relief tiles the last frame lacked, as `"source|z|x|y"`. */
  reliefRequests?(): string[];
  /** For `setGroundRelief`: how the last frame's terrain rises; empty without terrain. */
  groundRelief?(): Float64Array;
  /** Where a viewport point (CSS px) meets the last frame's 3D terrain; `null` if nowhere. */
  unprojectOnTerrain?(x: number, y: number): [longitude: number, latitude: number] | null;
  /** Viewport points of packed `longitude, latitude` pairs on the last frame's 3D terrain. */
  projectOnTerrain?(coordinates: Float64Array): Float64Array;
  /** Holds the elevation of the camera center during a gesture over 3D terrain. */
  holdTerrainElevation?(held: boolean): void;
  /** Meters the ground under a viewport point lies above the camera center. */
  terrainAnchorHeight?(x: number, y: number): number;
  /**
   * The last frame's view with the camera center back on the ground, `null` when it is there.
   * A positive `zoomDelta` is that of a gesture about to zoom in.
   */
  recenterOnTerrain?(
    zoomDelta: number,
    maxZoom: number,
  ): { center: [longitude: number, latitude: number]; zoom: number } | null;
  /** A decoded `raster-dem` tile: `size × size` straight RGBA. */
  uploadDemTile?(source: string, tile: MapsRasterTileId, size: number, rgba: Uint8Array): void;
  /** A tile of the style raster that terrain tiles draw. */
  uploadReliefRaster?(tile: MapsRasterTileId, image: ImageBitmap): void;
  /** Adds one SDF glyph range PBF (`start` = first codepoint) for a comma-joined font stack. */
  addGlyphs(stack: string, start: number, bytes: Uint8Array): void;
  /** Glyph ranges retained tiles still need, as `"<start>:<font stack>"`. */
  missingGlyphRanges(): string[];
  /**
   * `undefined` unless frames since the last call laid tiles out again past the source's
   * maximum zoom (#346); then the errors of the tiles that failed to lay out.
   */
  takeStyleRelayout?(): string[] | undefined;
  /**
   * MapLibre's `queryRenderedFeatures` at a viewport point (CSS px) over circle and symbol
   * style layers, against what the last frame drew, topmost first (#346).
   */
  queryRenderedFeatures(point: { x: number; y: number }, layers: readonly string[]): MapsTilesetFeature[];
  setVectorMaxZoom(maxZoom: number): void;
  /** The Map View's maximum zoom, bounding how deep style layers split source tiles (#346). */
  setMapMaxZoom?(maxZoom: number): void;
  setVectorSource(source: string): void;
  evictVectorSourceTile(source: string, tile: MapsRasterTileId): void;
  uploadTile(tile: MapsRasterTileId, image: ImageBitmap): void;
  /**
   * Decodes Shortbread MVT bytes into tile-local GPU buckets (Rust) and retains them.
   * Returns the decoded feature count. Malformed tiles throw without failing the renderer.
   */
  uploadVectorTile(tile: MapsRasterTileId, bytes: Uint8Array): number;
};

type MapsWgpuBaseMapWasmRenderer = {
  uploadApplicationRaster(id: number, width: number, height: number, rgba: Uint8Array): void;
  evictApplicationRaster(id: number): void;
  evictTile(z: number, x: number, y: number): void;
  evictVectorTile(z: number, x: number, y: number): void;
  frameStats(): Float64Array | number[];
  free?: () => void;
  isDeviceLost(): boolean;
  /** Packed tile draws; layout documented with `unpack_tile_draws` in maps-wasm. */
  /**
   * Packed tile draws (layout documented with `unpack_tile_draws` in maps-wasm), the
   * object part of the application frame (lines, polygons, markers), and the typed
   * circle records and painter-order runs of `createMapsWgpuApplicationFramePacker`.
   */
  renderPacked(
    tileDraws: Float64Array,
    applicationFrame: MapsWgpuApplicationObjectFrame | null,
    circleData: Float32Array,
    order: Uint32Array,
  ): number;
  resize(width: number, height: number): void;
  setRetainedPoints(group: number, lonLat: Float64Array, paint: Float32Array): number;
  updateRetainedPoints(
    group: number,
    indices: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
  ): number;
  evictRetainedPoints(group: number): void;
  setRetainedPolygons(
    group: number,
    ringCounts: Uint32Array,
    pointCounts: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
    dashCounts: Uint32Array,
    dashes: Float32Array,
    patterns: string[],
  ): number;
  updateRetainedPolygons(
    group: number,
    indices: Uint32Array,
    ringCounts: Uint32Array,
    pointCounts: Uint32Array,
    lonLat: Float64Array,
    paint: Float32Array,
    dashCounts: Uint32Array,
    dashes: Float32Array,
    patterns: string[],
  ): number;
  evictRetainedPolygons(group: number): void;
  setVectorMaxZoom(maxZoom: number): void;
  setMapMaxZoom(maxZoom: number): void;
  setVectorSource(source: string): void;
  evictVectorSourceTile(source: string, z: number, x: number, y: number): void;
  setVectorStyle(table: Float32Array): void;
  setVectorLayers(layers: string): void;
  addSprite(json: string, rgba: Uint8Array, width: number, height: number): number;
  setFrameTime(now: number): void;
  setFrameSky(values: Float32Array): void;
  setFrameFog(values: Float32Array): void;
  setFrameBackground(values: Float32Array): void;
  isCrossFading(): boolean;
  setReliefStyle(style: string): void;
  setReliefCamera(
    longitude: number,
    latitude: number,
    zoom: number,
    bearing: number,
    pitch: number,
    width: number,
    height: number,
  ): void;
  reliefRequests(): string[];
  groundRelief(): Float64Array;
  unprojectOnTerrain(x: number, y: number): Float64Array;
  holdTerrainElevation(held: boolean): void;
  terrainAnchorHeight(x: number, y: number): number;
  recenterOnTerrain(zoomDelta: number, maxZoom: number): Float64Array;
  projectOnTerrain(coordinates: Float64Array): Float64Array;
  uploadDemTile(
    source: string,
    z: number,
    x: number,
    y: number,
    size: number,
    rgba: Uint8Array,
  ): void;
  uploadReliefRaster(z: number, x: number, y: number, image: ImageBitmap): void;
  addGlyphs(stack: string, start: number, bytes: Uint8Array): void;
  missingGlyphRanges(): string[];
  takeStyleRelayout(): string[] | undefined;
  queryRenderedFeatures(x: number, y: number, layers: string[]): string;
  uploadTile(z: number, x: number, y: number, image: ImageBitmap): void;
  uploadVectorTile(z: number, x: number, y: number, bytes: Uint8Array): number;
};

type MapsWgpuBaseMapWasmModule = MapsWasmModuleBase & {
  createWgpuBaseMapRenderer?: (canvas: HTMLCanvasElement) => Promise<MapsWgpuBaseMapWasmRenderer>;
};

export async function loadMapsWgpuBaseMapRenderer(
  canvas: HTMLCanvasElement,
  packageName?: string,
): Promise<MapsWgpuBaseMapRenderer> {
  const owner = {};
  rendererOwners.set(canvas, owner);
  canvas.style.opacity = "0";

  try {
    // The renderer module is only fetched where its sole backend exists (#305): without WebGPU
    // the Map View draws through Canvas2D on the smaller core module.
    if (!isMapsWebGpuAvailable()) throw new Error("WebGPU is unavailable in this browser.");
    const wasmModule = await importMapsWasmModule<MapsWgpuBaseMapWasmModule>(
      "renderer",
      packageName,
    );
    const createRenderer = wasmModule.createWgpuBaseMapRenderer;

    if (!createRenderer) {
      throw new Error("Maps wgpu base-map renderer is unavailable.");
    }

    const renderer = await createRenderer(canvas);
    let disposed = false;
    let nextRasterId = 1;
    const rasterTextures = new Map<HTMLImageElement, { id: number; released?: () => void }>();
    const prepareRasters = (frame: MapsWgpuApplicationFrame | null) => {
      const live = new Set(frame?.rasters?.map((raster) => raster.image));
      for (const [image, texture] of rasterTextures) {
        if (!live.has(image)) {
          renderer.evictApplicationRaster(texture.id);
          texture.released?.();
          rasterTextures.delete(image);
        }
      }
      return (
        frame?.rasters?.map((raster) => {
          let texture = rasterTextures.get(raster.image);
          if (!texture) {
            const canvas = document.createElement("canvas");
            canvas.width = raster.image.naturalWidth || raster.image.width;
            canvas.height = raster.image.naturalHeight || raster.image.height;
            const context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) throw new Error("Maps raster pixel decode unavailable");
            context.drawImage(raster.image, 0, 0);
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            texture = {
              id: nextRasterId++,
              ...(raster.released ? { released: raster.released } : {}),
            };
            renderer.uploadApplicationRaster(
              texture.id,
              canvas.width,
              canvas.height,
              new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
            );
            rasterTextures.set(raster.image, texture);
            raster.uploaded?.(pixels.byteLength);
          }
          return { id: texture.id, opacity: raster.opacity, vertices: raster.vertices };
        }) ?? []
      );
    };
    let tileDraws = new Float64Array(PACKED_TILE_DRAW_HEADER_LENGTH);
    const skyBand = new Float32Array(10);
    const frameFog = new Float32Array(13);
    const frameBackground = new Float32Array(4);
    if (rendererOwners.get(canvas) === owner) canvas.style.opacity = "1";

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        if (rendererOwners.get(canvas) === owner) {
          canvas.style.opacity = "0";
          rendererOwners.delete(canvas);
        }
        for (const texture of rasterTextures.values()) texture.released?.();
        rasterTextures.clear();
        renderer.free?.();
      },
      evictTile(tile) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.evictTile(tile.z, tile.x, tile.y);
        });
      },
      evictVectorTile(tile) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.evictVectorTile(tile.z, tile.x, tile.y);
        });
      },
      frameStats() {
        assertLive(disposed);
        const stats = renderer.frameStats();
        return {
          rasterTiles: stats[0] ?? 0,
          vectorTiles: stats[1] ?? 0,
          drawCalls: stats[2] ?? 0,
          retainedVectorTiles: stats[3] ?? 0,
          retainedVectorFeatures: stats[4] ?? 0,
          retainedVectorTriangles: stats[5] ?? 0,
          retainedVectorLineTriangles: stats[6] ?? 0,
          retainedVectorBytes: stats[7] ?? 0,
          applicationUploadBytes: stats[8] ?? 0,
          retainedPoints: stats[9] ?? 0,
          retainedPointPreparations: stats[10] ?? 0,
          retainedPointRebases: stats[11] ?? 0,
          retainedPointUploadBytes: stats[12] ?? 0,
          retainedPointFrames: stats[13] ?? 0,
          retainedPolygons: stats[14] ?? 0,
          retainedPolygonPreparations: stats[15] ?? 0,
          retainedPolygonRebases: stats[16] ?? 0,
          retainedPolygonUploadBytes: stats[17] ?? 0,
          retainedPolygonFrames: stats[18] ?? 0,
          retainedPolygonTileZooms: stats[19] ?? 0,
        };
      },
      isDeviceLost() {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          return renderer.isDeviceLost();
        });
      },
      render(
        placements,
        renderCamera,
        applicationFrame = null,
        surfaceMargin = 0,
        viewportClip = null,
      ) {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          const packed = packMapsTileDraws(
            tileDraws,
            placements,
            renderCamera,
            surfaceMargin,
            viewportClip,
          );
          tileDraws = packed.buffer;
          renderer.setFrameTime(performance.now());
          const rasters = prepareRasters(applicationFrame);
          const objectFrame = applicationFrame ? applicationObjectFrame(applicationFrame) : null;
          return renderer.renderPacked(
            packed.draws,
            objectFrame && rasters.length ? { ...objectFrame, rasters } : objectFrame,
            applicationFrame?.circleData ?? EMPTY_CIRCLES,
            applicationFrame?.order ?? EMPTY_ORDER,
          );
        });
      },
      setRetainedPoints(group, lonLat, paint) {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          return renderer.setRetainedPoints(group, lonLat, paint);
        });
      },
      updateRetainedPoints(group, indices, lonLat, paint) {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          return renderer.updateRetainedPoints(group, indices, lonLat, paint);
        });
      },
      evictRetainedPoints(group) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.evictRetainedPoints(group);
        });
      },
      setRetainedPolygons(
        group,
        ringCounts,
        pointCounts,
        lonLat,
        paint,
        dashCounts,
        dashes,
        patterns,
      ) {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          return renderer.setRetainedPolygons(
            group,
            ringCounts,
            pointCounts,
            lonLat,
            paint,
            dashCounts,
            dashes,
            patterns,
          );
        });
      },
      updateRetainedPolygons(
        group,
        indices,
        ringCounts,
        pointCounts,
        lonLat,
        paint,
        dashCounts,
        dashes,
        patterns,
      ) {
        return runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          return renderer.updateRetainedPolygons(
            group,
            indices,
            ringCounts,
            pointCounts,
            lonLat,
            paint,
            dashCounts,
            dashes,
            patterns,
          );
        });
      },
      evictRetainedPolygons(group) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.evictRetainedPolygons(group);
        });
      },
      resize(width, height) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.resize(width, height);
        });
      },
      setVectorSource(source) {
        assertLive(disposed);
        renderer.setVectorSource(source);
      },
      evictVectorSourceTile(source, tile) {
        assertLive(disposed);
        renderer.evictVectorSourceTile(source, tile.z, tile.x, tile.y);
      },
      setVectorMaxZoom(maxZoom) {
        assertLive(disposed);
        renderer.setVectorMaxZoom(maxZoom);
      },
      setMapMaxZoom(maxZoom) {
        assertLive(disposed);
        renderer.setMapMaxZoom(maxZoom);
      },
      setVectorStyle(table) {
        assertLive(disposed);
        renderer.setVectorStyle(table);
      },
      setVectorLayers(layers) {
        assertLive(disposed);
        renderer.setVectorLayers(layers);
      },
      addSprite(json, rgba, width, height) {
        // Data errors (a malformed sprite) are the caller's; they must not hide the canvas.
        assertLive(disposed);
        return renderer.addSprite(json, rgba, width, height);
      },
      isCrossFading() {
        assertLive(disposed);
        return renderer.isCrossFading();
      },
      setReliefStyle(style) {
        // Style errors are the caller's; they must not hide the canvas.
        assertLive(disposed);
        renderer.setReliefStyle(style);
      },
      setFrameBackground(color) {
        assertLive(disposed);
        if (!color) {
          renderer.setFrameBackground(NO_FRAME_EFFECT);
          return;
        }
        frameBackground.set(color);
        renderer.setFrameBackground(frameBackground);
      },
      setFrameSky(sky) {
        assertLive(disposed);
        if (!sky) {
          renderer.setFrameSky(NO_FRAME_EFFECT);
          return;
        }
        skyBand.set([sky.horizonY, sky.horizonBlend, ...sky.skyColor, ...sky.horizonColor]);
        renderer.setFrameSky(skyBand);
      },
      setFrameFog(fog) {
        assertLive(disposed);
        if (!fog) {
          renderer.setFrameFog(NO_FRAME_EFFECT);
          return;
        }
        frameFog.set([
          fog.centerY,
          fog.farY,
          fog.groundBlend,
          fog.horizonBlend,
          fog.opacity,
          ...fog.fogColor,
          ...fog.horizonColor,
        ]);
        renderer.setFrameFog(frameFog);
      },
      setReliefCamera(camera) {
        assertLive(disposed);
        renderer.setReliefCamera(
          camera.center[0],
          camera.center[1],
          camera.zoom,
          camera.bearing,
          camera.pitch,
          camera.width,
          camera.height,
        );
      },
      unprojectOnTerrain(x, y) {
        assertLive(disposed);
        const [longitude, latitude] = renderer.unprojectOnTerrain(x, y);
        return longitude === undefined || latitude === undefined ? null : [longitude, latitude];
      },
      holdTerrainElevation(held) {
        assertLive(disposed);
        renderer.holdTerrainElevation(held);
      },
      terrainAnchorHeight(x, y) {
        assertLive(disposed);
        return renderer.terrainAnchorHeight(x, y);
      },
      recenterOnTerrain(zoomDelta, maxZoom) {
        assertLive(disposed);
        const [longitude, latitude, zoom] = renderer.recenterOnTerrain(zoomDelta, maxZoom);
        return longitude === undefined || latitude === undefined || zoom === undefined
          ? null
          : { center: [longitude, latitude], zoom };
      },
      projectOnTerrain(coordinates) {
        assertLive(disposed);
        return renderer.projectOnTerrain(coordinates);
      },
      groundRelief() {
        assertLive(disposed);
        return renderer.groundRelief();
      },
      reliefRequests() {
        assertLive(disposed);
        return renderer.reliefRequests();
      },
      uploadDemTile(source, tile, size, rgba) {
        assertLive(disposed);
        renderer.uploadDemTile(source, tile.z, tile.x, tile.y, size, rgba);
      },
      uploadReliefRaster(tile, image) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.uploadReliefRaster(tile.z, tile.x, tile.y, image);
        });
      },
      addGlyphs(stack, start, bytes) {
        assertLive(disposed);
        renderer.addGlyphs(stack, start, bytes);
      },
      missingGlyphRanges() {
        assertLive(disposed);
        return renderer.missingGlyphRanges();
      },
      takeStyleRelayout() {
        assertLive(disposed);
        return renderer.takeStyleRelayout();
      },
      queryRenderedFeatures(point, layers) {
        assertLive(disposed);
        return JSON.parse(
          renderer.queryRenderedFeatures(point.x, point.y, [...layers]),
        ) as MapsTilesetFeature[];
      },
      uploadTile(tile, image) {
        runRendererOperation(canvas, owner, () => {
          assertLive(disposed);
          renderer.uploadTile(tile.z, tile.x, tile.y, image);
        });
      },
      uploadVectorTile(tile, bytes) {
        // Data errors (malformed MVT) are the caller's; they must not hide the canvas.
        assertLive(disposed);
        return renderer.uploadVectorTile(tile.z, tile.x, tile.y, bytes);
      },
    };
  } catch (error) {
    if (rendererOwners.get(canvas) === owner) canvas.style.opacity = "0";
    throw error;
  }
}

function runRendererOperation<T>(canvas: HTMLCanvasElement, owner: object, operation: () => T): T {
  try {
    if (rendererOwners.get(canvas) !== owner) {
      throw new Error("Maps wgpu base-map renderer has been superseded.");
    }
    return operation();
  } catch (error) {
    if (rendererOwners.get(canvas) === owner) canvas.style.opacity = "0";
    throw error;
  }
}

function assertLive(disposed: boolean) {
  if (disposed) {
    throw new Error("Maps wgpu base-map renderer has been disposed.");
  }
}

/** The application frame without its typed arrays, which cross WASM as typed slices. */
type MapsWgpuApplicationObjectFrame = Pick<
  MapsWgpuApplicationFrame,
  "directionMarkers" | "height" | "lines" | "polygons" | "width"
> & { rasters?: { id: number; opacity: number; vertices: number[] }[] };

const EMPTY_CIRCLES = new Float32Array(0);
const NO_FRAME_EFFECT = new Float32Array(0);
const EMPTY_ORDER = new Uint32Array(0);
// Camera-only frames re-render the same application frame; keep its object part stable.
const applicationObjectFrames = new WeakMap<
  MapsWgpuApplicationFrame,
  MapsWgpuApplicationObjectFrame
>();

function applicationObjectFrame(frame: MapsWgpuApplicationFrame) {
  let objectFrame = applicationObjectFrames.get(frame);
  if (!objectFrame) {
    objectFrame = {
      directionMarkers: frame.directionMarkers,
      height: frame.height,
      lines: frame.lines,
      polygons: frame.polygons,
      width: frame.width,
    };
    applicationObjectFrames.set(frame, objectFrame);
  }
  return objectFrame;
}
