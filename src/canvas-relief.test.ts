import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createCanvasRelief } from "./canvas-relief";

const camera = { bearing: 0, center: [9, 47] as [number, number], height: 400, pitch: 0, width: 400, zoom: 8 };
/** A tile's draw: layer, z, x, y, revision, light rotation, and a north-up matrix. */
const draw = (x: number, { revision = 1, rotation = 0 } = {}) => [
  ...[0, 8, x, 90, revision, rotation],
  ...[1 / 8192, 0, 0, 0, 0, 1 / 8192, 0, 0, 0, 0, 1, 0, 0, 0, 0.5, 1],
];

function setup() {
  let now = 0;
  let plan: number[][] = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const frames = {
    plan: vi.fn(() => new Float64Array(plan.flat())),
    reliefRequests: () => [],
    setReliefStyle: vi.fn(),
    // Shading a tile takes 10 ms here.
    shade: vi.fn((..._tile: number[]) => {
      now += 10;
      return new Uint8Array(512 * 512 * 4);
    }),
    uploadDemTile: vi.fn(),
  };
  const context = {
    canvas: { height: 420, width: 420 },
    drawImage: vi.fn(),
    restore() {},
    save() {},
    setTransform() {},
  };
  const relief = createCanvasRelief(frames);
  const render = (tiles: number[][], moving = false) => {
    plan = tiles;
    context.drawImage.mockClear();
    replaced.length = 0;
    frames.shade.mockClear();
    const pending = relief.draw(context as never, {
      camera,
      devicePixelRatio: 1,
      margin: 10,
      moving,
      subdivisions: 8,
    });
    return {
      composited: context.drawImage.mock.calls.length,
      drawn: replaced.filter((operation) => operation === "copy").length,
      pending,
      shaded: frames.shade.mock.calls.map(([, , x]) => x),
    };
  };
  return { frames, relief, render };
}

/** The composite operation of every image drawn on an offscreen canvas. */
const replaced: string[] = [];

beforeEach(() => {
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        const saved: string[] = [];
        const context = {
          beginPath() {},
          canvas: this,
          clearRect() {},
          clip() {},
          closePath() {},
          drawImage: () => replaced.push(context.globalCompositeOperation),
          globalCompositeOperation: "source-over",
          lineTo() {},
          moveTo() {},
          putImageData() {},
          restore: () => (context.globalCompositeOperation = saved.pop()!),
          save: () => saved.push(context.globalCompositeOperation),
          scale() {},
          setTransform() {},
        };
        return context;
      }
    },
  );
  vi.stubGlobal("ImageData", class {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Canvas relief (#470)", () => {
  test("shades a tile once and draws it again from its pixels", () => {
    const { frames, render } = setup();
    expect(render([draw(1)])).toEqual({ composited: 1, drawn: 1, pending: false, shaded: [1] });
    expect(frames.plan).toHaveBeenCalledWith(9, 47, 8, 0, 0, 400, 400, 10);
    expect(render([draw(1)])).toEqual({ composited: 1, drawn: 1, pending: false, shaded: [] });
  });

  test("assembles each layer on its own canvas, so overlaps do not add up", () => {
    const { render } = setup();
    const second = draw(1);
    second[0] = 1;
    expect(render([draw(1), second])).toMatchObject({ composited: 2, drawn: 2 });
    expect(render([draw(1), draw(1)])).toMatchObject({ composited: 1, drawn: 2 });
  });

  test("spreads many tiles over frames and asks for the next one", () => {
    const { render } = setup();
    const tiles = [1, 2, 3, 4].map((x) => draw(x));
    expect(render(tiles)).toEqual({ composited: 1, drawn: 2, pending: true, shaded: [1, 2] });
    expect(render(tiles)).toEqual({ composited: 1, drawn: 4, pending: false, shaded: [3, 4] });
  });

  test("keeps a tile's old pixels while it waits to be shaded again", () => {
    const { render } = setup();
    const tiles = (revision: number) => [1, 2, 3].map((x) => draw(x, { revision }));
    render(tiles(1));
    render(tiles(1));
    expect(render(tiles(2))).toEqual({ composited: 1, drawn: 3, pending: true, shaded: [1, 2] });
  });

  test("turns the light only once the camera rests", () => {
    const { render } = setup();
    render([draw(1)]);
    expect(render([draw(1, { rotation: 0.5 })], true).shaded).toEqual([]);
    expect(render([draw(1, { rotation: 0.5 })]).shaded).toEqual([1]);
  });

  test("starts over with a new style", () => {
    const { relief, render } = setup();
    render([draw(1)]);
    relief.setReliefStyle("{}");
    expect(render([draw(1)]).shaded).toEqual([1]);
  });
});
