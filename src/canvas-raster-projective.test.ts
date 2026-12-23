import { describe, expect, test } from "vitest";

import type {
  MapsRasterRenderCamera,
  MapsRasterTilePlacement,
} from "./flat-runtime-wasm";
import {
  alignRasterPlacement,
  buildCanvasRasterTriangles,
  projectAffineTile,
  projectRasterLocalPoint,
} from "./canvas-raster-projective";

const IDENTITY_CAMERA: MapsRasterRenderCamera = {
  viewProjection: [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ],
};

const PLACEMENT: MapsRasterTilePlacement = {
  tile: { key: "0/0/0", x: 0, y: 0, z: 0 },
  worldCopy: 0,
  localWest: -1,
  localNorth: 1,
  localSize: 2,
  screenX: 999,
  screenY: 999,
  screenWidth: 1,
  screenHeight: 1,
};

describe("Canvas raster canonical camera consumption", () => {
  test("projects Maps local coordinates through the supplied column-major camera", () => {
    expect(projectRasterLocalPoint(IDENTITY_CAMERA, { width: 200, height: 100 }, 0, 0)).toEqual({
      x: 100,
      y: 50,
    });
    expect(projectRasterLocalPoint(IDENTITY_CAMERA, { width: 200, height: 100 }, -1, 1)).toEqual({
      x: 0,
      y: 0,
    });
    expect(projectRasterLocalPoint(IDENTITY_CAMERA, { width: 200, height: 100 }, 1, -1)).toEqual({
      x: 200,
      y: 100,
    });
  });

  test("builds tile triangles from local placement rather than legacy screen rectangles", () => {
    const triangles = buildCanvasRasterTriangles(
      256,
      256,
      PLACEMENT,
      IDENTITY_CAMERA,
      { width: 200, height: 100 },
      1,
    );

    expect(triangles).toHaveLength(2);
    expect(triangles[0]).toEqual([
      { x: 0, y: 0, sourceX: 0, sourceY: 0 },
      { x: 0, y: 100, sourceX: 0, sourceY: 256 },
      { x: 200, y: 0, sourceX: 256, sourceY: 0 },
    ]);
    expect(triangles[1]).toEqual([
      { x: 200, y: 0, sourceX: 256, sourceY: 0 },
      { x: 0, y: 100, sourceX: 0, sourceY: 256 },
      { x: 200, y: 100, sourceX: 256, sourceY: 256 },
    ]);
  });

  test("subdivides a perspective tile deterministically", () => {
    const camera: MapsRasterRenderCamera = {
      viewProjection: [
        1, 0, 0, 0,
        0, 1, 0, 0.25,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
    };

    const triangles = buildCanvasRasterTriangles(
      256,
      256,
      PLACEMENT,
      camera,
      { width: 200, height: 100 },
      2,
    );

    expect(triangles).toHaveLength(8);
    expect(triangles.every((triangle) => triangle.every((vertex) => Number.isFinite(vertex.x)))).toBe(
      true,
    );
  });

  test("moves a tile onto the pixel grid by the camera's raster alignment", () => {
    const viewport = { height: 100, width: 200 };
    const corner = (placement: MapsRasterTilePlacement) =>
      projectAffineTile(placement, IDENTITY_CAMERA, viewport)!.topLeft;
    const aligned = alignRasterPlacement(PLACEMENT, {
      ...IDENTITY_CAMERA,
      rasterAlignment: [0.005, -0.01],
    });
    // +x east and +y north on the local plane, over a clip space 2 units wide and high.
    expect(corner(aligned).x - corner(PLACEMENT).x).toBeCloseTo(0.5, 9);
    expect(corner(aligned).y - corner(PLACEMENT).y).toBeCloseTo(0.5, 9);
    expect(alignRasterPlacement(PLACEMENT, IDENTITY_CAMERA)).toBe(PLACEMENT);
  });

  test("fails closed for geometry behind the homogeneous camera", () => {
    const behindCamera: MapsRasterRenderCamera = {
      viewProjection: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, -1,
      ],
    };

    expect(projectRasterLocalPoint(behindCamera, { width: 200, height: 100 }, 0, 0)).toBeNull();
  });
});
