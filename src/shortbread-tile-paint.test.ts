import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { drawShortbreadTile, needsShortbreadBitmaps, paintShortbreadTile } from "./shortbread-tile-paint";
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
    expect(needsShortbreadBitmaps([])).toBe(false);
    expect(needsShortbreadBitmaps([tile(1_000), tile(1_000)])).toBe(false);
    // Each tile alone fits; together they pass 60,000 vertices.
    expect(needsShortbreadBitmaps([tile(16_000)])).toBe(false);
    expect(needsShortbreadBitmaps([tile(16_000), tile(16_000)])).toBe(true);
  });

  test("refuses a tile without a finite place on screen", () => {
    expect(draw({ lines: [], polygons: [] }, Number.NaN).drawn).toBe(false);
    expect(draw({ lines: [], polygons: [] }, 0).drawn).toBe(false);
  });
});
