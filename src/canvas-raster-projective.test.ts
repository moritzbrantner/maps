import { describe, expect, test } from "vitest";

import type {
  MapsRasterRenderCamera,
  MapsRasterTilePlacement,
} from "./flat-runtime-wasm";
import {
  alignRasterPlacement,
  buildCanvasRasterTriangles,
  expandConvexPolygon,
  farPlaneScreenY,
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

  test("moves every edge of a piece outwards, whichever way it winds", () => {
    const square = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    const rounded = (points: { x: number; y: number }[]) =>
      points.map(({ x, y }) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]);
    const grown = [
      [-1, -1],
      [11, -1],
      [11, 11],
      [-1, 11],
    ];
    expect(rounded(expandConvexPolygon(square, 1))).toEqual(grown);
    expect(rounded(expandConvexPolygon([...square].reverse(), 1))).toEqual([...grown].reverse());
    // A sliver near the horizon grows by a bounded amount.
    const sliver = [
      { x: 0, y: 0 },
      { x: 1000, y: 0.01 },
      { x: 1000, y: 0 },
    ];
    expandConvexPolygon(sliver, 1).forEach((point, index) => {
      expect(Math.hypot(point.x - sliver[index]!.x, point.y - sliver[index]!.y)).toBeLessThan(4.01);
    });
  });

  test("cuts the ground at the far plane and keeps the triangles that reach past it", () => {
    // Depth grows with +y: clip w = 1 + y, clip z = 2 y, so the far plane is at y = 1.
    const camera: MapsRasterRenderCamera = {
      viewProjection: [
        1, 0, 0, 0,
        0, 1, 2, 1,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
    };
    const viewport = { height: 100, width: 200 };
    expect(farPlaneScreenY(camera, viewport)).toBeCloseTo(25, 6);
    expect(farPlaneScreenY(IDENTITY_CAMERA, viewport)).toBeNull();
    expect(projectRasterLocalPoint(camera, viewport, 0, 1.5)).toBeNull();
    expect(projectRasterLocalPoint(camera, viewport, 0, 1.5, true)).not.toBeNull();
    const tile = { ...PLACEMENT, localNorth: 1.5, localSize: 1, localWest: 0 };
    expect(buildCanvasRasterTriangles(256, 256, tile, camera, viewport, 1)).toHaveLength(2);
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
