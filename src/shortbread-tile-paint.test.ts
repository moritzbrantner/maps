import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  drawPitchedShortbreadTile,
  drawShortbreadTile,
  needsShortbreadBitmaps,
  paintShortbreadTile,
} from "./shortbread-tile-paint";
import type { ShortbreadTilePixels, TilePixel } from "./shortbread-tile-pixels";
import { getShortbreadClassStyle } from "./maps-tileset-style";

type Subpath = { closed: boolean; points: [number, number][] };
class RecordedPath {
  subpaths: Subpath[] = [];
  moveTo(x: number, y: number) {
    this.subpaths.push({ closed: false, points: [[x, y]] });
  }
  lineTo(x: number, y: number) {
    this.subpaths.at(-1)!.points.push([x, y]);
  }
  closePath() {
    this.subpaths.at(-1)!.closed = true;
  }
}
type Paint = { color: string; path: RecordedPath; width?: number };

function recordingContext() {
  const paints: Paint[] = [];
  const clips: number[][] = [];
  let rect: number[] = [];
  let transform = [1, 0, 0, 1, 0, 0];
  const context = {
    beginPath() {},
    clip: () => clips.push(rect),
    fill: (path: RecordedPath) => paints.push({ color: context.fillStyle, path }),
    fillRect() {},
    fillStyle: "",
    globalAlpha: 1,
    lineCap: "",
    lineJoin: "",
    lineWidth: 0,
    rect: (...values: number[]) => (rect = values),
    restore() {},
    save() {},
    setTransform: (...values: number[]) => (transform = values),
    stroke: (path: RecordedPath) =>
      paints.push({ color: context.strokeStyle, path, width: context.lineWidth }),
    strokeStyle: "",
  };
  return { clips, context, paints, transform: () => transform };
}

const ring = (...points: [number, number][]): TilePixel[] => points.map(([x, y]) => ({ x, y }));
const square = (x: number, y: number, size: number) =>
  ring([x, y], [x + size, y], [x + size, y + size], [x, y + size]);
const signedArea = ({ points }: Subpath) =>
  points.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = points[(index + 1) % points.length]!;
    return sum + x * nextY - nextX * y;
  }, 0);
const street = (y: number) => ({
  coordinates: [
    { x: 0, y },
    { x: 512, y },
  ],
  kind: "street" as const,
});

/** North-up corners of a tile drawn `size` CSS px wide. */
const corners = (size: number, x = 0, y = 0) => ({
  bottomLeft: { x, y: y + size },
  topLeft: { x, y },
  topRight: { x: x + size, y },
});
const draw = (tile: ShortbreadTilePixels, size: number, ratio = 1) => {
  const recorded = recordingContext();
  const drawn = drawShortbreadTile(recorded.context as never, tile, corners(size), ratio);
  return { ...recorded, drawn };
};

beforeEach(() => vi.stubGlobal("Path2D", RecordedPath));
afterEach(() => vi.unstubAllGlobals());

describe("Canvas Tileset basemap painting", () => {
  test.each([512, 700, 1023])("keeps line widths in CSS px on a %i px tile", (size) => {
    const { paints, transform } = draw({ lines: [street(10)], polygons: [] }, size);
    const width = getShortbreadClassStyle("street").width!;
    expect(paints).toHaveLength(1);
    expect(paints[0]!.width! * transform()[0]!).toBeCloseTo(width, 6);
  });

  test("paints a bitmap tile at one unit per CSS px", () => {
    const { context, paints } = recordingContext();
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => context;
        transferToImageBitmap = () => ({});
      },
    );
    paintShortbreadTile({ lines: [street(10)], polygons: [] });
    expect(paints[0]!.width).toBe(getShortbreadClassStyle("street").width);
  });

  test("batches consecutive features of a class without moving any past another class", () => {
    const boundary = { ...street(30), kind: "boundary" as const };
    const { paints } = draw(
      {
        lines: [street(10), street(20), boundary, street(40)],
        polygons: [
          { kind: "water", rings: [square(0, 0, 10)], sourceKind: null },
          { kind: "land", rings: [square(0, 0, 20)], sourceKind: null },
          { kind: "land", rings: [square(0, 0, 30)], sourceKind: "forest" },
        ],
      },
      512,
    );
    const color = (name: Parameters<typeof getShortbreadClassStyle>[0]) =>
      getShortbreadClassStyle(name).color;
    expect(paints.map((paint) => [paint.color, paint.path.subpaths.length])).toEqual([
      [color("land"), 1],
      [color("land-forest"), 1],
      [color("water"), 1],
      [color("street"), 2],
      [color("boundary"), 1],
      [color("street"), 1],
    ]);
  });

  test("winds every exterior one way and every hole the other for one nonzero fill", () => {
    const { paints } = draw(
      {
        lines: [],
        polygons: [
          { kind: "land", rings: [square(0, 0, 100), square(20, 20, 10)], sourceKind: null },
          { kind: "land", rings: [square(50, 50, 100).reverse()], sourceKind: null },
        ],
      },
      512,
    );
    expect(paints[0]!.path.subpaths.map((path) => Math.sign(signedArea(path)))).toEqual([1, -1, 1]);
  });

  test("leaves the edge a tile cut made out of a building outline", () => {
    const { paints } = draw(
      { lines: [], polygons: [{ kind: "building", rings: [square(0, 100, 50)], sourceKind: null }] },
      512,
    );
    const outline = paints.find((paint) => paint.width !== undefined)!;
    const edges = outline.path.subpaths.flatMap(({ points }) =>
      points.slice(1).map((point, index) => [points[index]!, point]),
    );
    expect(edges).toHaveLength(3);
    expect(edges.some(([from, to]) => from![0] === 0 && to![0] === 0)).toBe(false);
  });

  test("clips neighbouring tiles to the same device pixel", () => {
    const tile: ShortbreadTilePixels = { lines: [], polygons: [] };
    const clip = (x: number) => {
      const { clips, context } = recordingContext();
      drawShortbreadTile(context as never, tile, corners(600.3, x), 2);
      return clips[0]!;
    };
    const [leftX, , leftWidth] = clip(-210.17);
    const [rightX] = clip(-210.17 + 600.3);
    expect(leftX! + leftWidth!).toBeCloseTo(rightX!, 9);
    expect(rightX! * 2).toBeCloseTo(Math.round(rightX! * 2), 9);
  });

  test("asks for bitmaps in motion once the visible tiles hold too much geometry", () => {
    const tile = (lines: number): ShortbreadTilePixels => ({
      lines: Array.from({ length: lines }, (_, index) => street(index)),
      polygons: [{ kind: "land", rings: [square(0, 0, 10)], sourceKind: null }],
    });
    expect(needsShortbreadBitmaps([], false)).toBe(false);
    expect(needsShortbreadBitmaps([tile(1_000), tile(1_000)], true)).toBe(false);
    // Each tile alone fits; together they pass 60,000 vertices.
    expect(needsShortbreadBitmaps([tile(16_000)], false)).toBe(false);
    expect(needsShortbreadBitmaps([tile(16_000), tile(16_000)], false)).toBe(true);
    // Projecting costs more: half as many are too much under pitch.
    expect(needsShortbreadBitmaps([tile(16_000)], true)).toBe(true);
  });

  test("refuses a tile without a finite place on screen", () => {
    expect(draw({ lines: [], polygons: [] }, Number.NaN).drawn).toBe(false);
    expect(draw({ lines: [], polygons: [] }, 0).drawn).toBe(false);
  });

  describe("under a pitched camera", () => {
    const viewport = { height: 400, width: 400 };
    // Local y points up. The ground recedes upwards: w grows from 1 at y = 0 to 2 at y = 200.
    const camera = (near: readonly [number, number] = [0, 0.5]) => ({
      rasterAlignment: undefined,
      viewProjection: [
        ...[1 / 200, 0, 0, 0],
        ...[0, 1 / 200, near[0], 1 / 200],
        ...[0, 0, 1, 0],
        ...[0, 0, near[1], 1],
      ],
    });
    const placement = { localNorth: 100, localSize: 200, localWest: -100 };
    const drawPitched = (
      tile: ShortbreadTilePixels,
      renderCamera = camera(),
      width = 8,
    ) => {
      const pieces: { color: string; path: RecordedPath }[] = [];
      const strokes: { path: RecordedPath; transform: number[]; width: number }[] = [];
      let path = new RecordedPath();
      let transform = [1, 0, 0, 1, 0, 0];
      const onScreen = (x: number, y: number): [number, number] => {
        const [a, b, c, d, e, f] = transform;
        return [a! * x + c! * y + e!, b! * x + d! * y + f!];
      };
      const context = {
        beginPath: () => (path = new RecordedPath()),
        clip() {},
        closePath: () => path.closePath(),
        fill: () => pieces.push({ color: context.fillStyle, path }),
        fillRect() {},
        fillStyle: "",
        // As a canvas does: a point takes the transform in force when it is added.
        lineTo: (x: number, y: number) => path.lineTo(...onScreen(x, y)),
        lineWidth: 0,
        moveTo: (x: number, y: number) => path.moveTo(...onScreen(x, y)),
        rect() {},
        restore() {},
        save() {},
        setTransform: (...values: number[]) => (transform = values),
        stroke: () => strokes.push({ path, transform, width: context.lineWidth }),
      };
      const drawn = drawPitchedShortbreadTile(
        context as never,
        tile,
        placement as never,
        renderCamera as never,
        viewport,
        1,
        { street: { color: "#000000", width } },
      );
      return { drawn, pieces, strokes };
    };

    test("lays line widths out on the ground, so a far line is thinner", () => {
      const heights = [100, 400].map((y) => {
        const { drawn, strokes } = drawPitched({ lines: [street(y)], polygons: [] });
        expect(drawn).toBe(true);
        // A stroke along x is as high as its transform makes a unit of y.
        return strokes[0]!.width * strokes[0]!.transform[3]!;
      });
      expect(heights[0]).toBeGreaterThan(0);
      expect(heights[0]).toBeLessThan(heights[1]! * 0.7);
    });

    test("fills lines under a device pixel as strips of their width on the ground", () => {
      const tile = { lines: [street(100)], polygons: [] };
      const wide = drawPitched(tile, camera(), 8).strokes[0]!;
      const { pieces, strokes } = drawPitched(tile, camera(), 0.5);
      expect(strokes).toHaveLength(0);
      const ys = pieces.at(-1)!.path.subpaths[0]!.points.map(([, y]) => y);
      const height = Math.max(...ys) - Math.min(...ys);
      expect(height).toBeCloseTo((wide.width * wide.transform[3]!) / 16, 6);
    });

    test("strokes through the exactly projected points, whatever the cell", () => {
      const { strokes } = drawPitched({ lines: [street(100)], polygons: [] });
      expect(strokes).toHaveLength(4);
      const onScreen = strokes.flatMap(({ path }) => path.subpaths.flatMap(({ points }) => points));
      // Local y is 100 - 100 * 200 / 512 there, and w is 1 + y / 200.
      const local = 100 - (100 * 200) / 512;
      const w = 1 + local / 200;
      for (const [, y] of onScreen) expect(y).toBeCloseTo(200 - local / w, 6);
      expect(Math.min(...onScreen.map(([x]) => x))).toBeCloseTo(200 - 100 / w, 6);
      expect(Math.max(...onScreen.map(([x]) => x))).toBeCloseTo(200 + 100 / w, 6);
    });

    test("carries land over the tile edge that cuts it, but not the background", () => {
      const land = { kind: "land" as const, rings: [square(0, 0, 512)], sourceKind: null };
      const { pieces } = drawPitched({ lines: [], polygons: [land] });
      const width = ({ path }: (typeof pieces)[number]) => {
        const xs = path.subpaths[0]!.points.map(([x]) => x);
        return Math.max(...xs) - Math.min(...xs);
      };
      expect(pieces).toHaveLength(2);
      expect(width(pieces[1]!)).toBeGreaterThan(width(pieces[0]!) + 1);
    });

    test("cuts geometry behind the camera instead of folding it over", () => {
      // The near plane crosses the tile at local y = 0; the ground below it is behind.
      const cut = camera([1 / 200, 0]);
      const { pieces } = drawPitched(
        {
          lines: [{ coordinates: ring([256, 0], [256, 512]), kind: "street" }],
          polygons: [{ kind: "land", rings: [square(0, 0, 512)], sourceKind: null }],
        },
        cut,
      );
      for (const { path } of pieces) {
        for (const { points } of path.subpaths) {
          for (const [, y] of points) expect(y).toBeLessThan(210);
        }
      }
      expect(drawPitched({ lines: [], polygons: [] }, camera([0, -1])).drawn).toBe(false);
    });
  });
});
