// Pan, zoom and rotate gestures over 3D terrain (#352). Rust owns the maths: the renderer's
// relief planner knows the ground, the flat runtime moves the camera. As in MapLibre, a gesture
// holds the elevation of the camera center, so the camera does not bob over hills, and moves on
// the plane of the point it grabbed; its end puts the center back on the ground.
import type { MapsFlatRasterRuntime } from "./flat-runtime-wasm";
import type { MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

type Point = { x: number; y: number };
type TerrainRenderer = Pick<
  MapsWgpuBaseMapRenderer,
  "holdTerrainElevation" | "recenterOnTerrain" | "terrainAnchorHeight"
>;

export type MapsTerrainGesture = {
  /**
   * Before a gesture moves the camera: grabs the height of the ground under `point`, once. As in
   * MapLibre, that is where the pointer has got to on the gesture's first frame.
   */
  grab(point: Point): void;
  /**
   * Before a scroll frame zooms by `delta` about `point`: a zoom in first follows the ground the
   * camera looks at, so that it slows down in front of a mountain.
   */
  zoom(point: Point, delta: number, maxZoom: number): void;
  /** Ends the gesture, once its last frame was drawn. */
  end(): void;
  /** Ends it without moving the camera, which something else has placed. */
  abandon(): void;
  active(): boolean;
};

export function createMapsTerrainGesture({
  orientation,
  renderer,
  runtime,
}: {
  orientation(): { bearing?: number; pitch?: number };
  /** The renderer while it draws 3D terrain. */
  renderer(): TerrainRenderer | null;
  runtime(): Pick<MapsFlatRasterRuntime, "setAnchorHeight" | "setViewState"> | null;
}): MapsTerrainGesture {
  /** The renderer whose center elevation is held. */
  let held: TerrainRenderer | null = null;

  function recenter(current: TerrainRenderer, zoomDelta: number, maxZoom: number) {
    const view = current.recenterOnTerrain?.(zoomDelta, maxZoom);
    if (view) runtime()?.setViewState({ ...orientation(), ...view });
    return Boolean(view);
  }
  function anchor(current: TerrainRenderer, { x, y }: Point) {
    runtime()?.setAnchorHeight?.(current.terrainAnchorHeight?.(x, y) ?? 0);
  }
  function grab(point: Point) {
    const current = renderer();
    if (held === current) return;
    // Terrain came, went or changed its renderer during the gesture.
    release();
    if (!current) return;
    held = current;
    current.holdTerrainElevation?.(true);
    anchor(current, point);
  }
  function release() {
    if (!held) return;
    held = null;
    runtime()?.setAnchorHeight?.(0);
  }

  return {
    abandon() {
      // A lost renderer took its hold with it.
      if (held && held === renderer()) held.holdTerrainElevation?.(false);
      release();
    },
    active: () => held !== null,
    end() {
      const current = held;
      release();
      if (!current || current !== renderer()) return;
      recenter(current, 0, 0);
      current.holdTerrainElevation?.(false);
    },
    grab,
    zoom(point, delta, maxZoom) {
      const inFlight = held !== null && held === renderer();
      grab(point);
      // The held elevation changed with the center: grab the same ground from there.
      if (inFlight && held && delta > 0 && recenter(held, delta, maxZoom)) anchor(held, point);
    },
  };
}
