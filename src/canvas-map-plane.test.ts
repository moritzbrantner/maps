import { describe, expect, test } from "vitest";

import { createCanvasMapPlane, planeStrokeOffset, tracePlaneStroke } from "./canvas-map-plane";

const SIZE = { height: 480, width: 720 };

/**
 * A pitched, turned pinhole camera over the ground, and its `mapPlaneScale` as Rust takes it:
 * a central difference of the screen-to-ground ray.
 */
function pitchedCamera(pitchDegrees: number, bearingDegrees: number) {
  const [pitch, bearing] = [pitchDegrees, bearingDegrees].map((value) => (value * Math.PI) / 180);
  const focal = 720;
  const ground = (x: number, y: number) => {
    const [dx, dy] = [x - SIZE.width / 2, y - SIZE.height / 2];
    // The camera looks down by `pitch` from `focal` px away; +v is towards the viewer.
    const along = (dy * focal) / (focal * Math.cos(pitch!) + dy * Math.sin(pitch!));
    const depth = (focal - along * Math.sin(pitch!)) / focal;
    const across = dx * depth;
    return {
      x: across * Math.cos(bearing!) - along * Math.sin(bearing!),
      y: across * Math.sin(bearing!) + along * Math.cos(bearing!),
    };
  };
  const scaleAt = (x: number, y: number) => {
    const [left, right, up, down] = [
      ground(x - 0.5, y),
      ground(x + 0.5, y),
      ground(x, y - 0.5),
      ground(x, y + 0.5),
    ];
    return [right!.x - left!.x, down!.x - up!.x, right!.y - left!.y, down!.y - up!.y] as const;
  };
  return { ground, scaleAt };
}

describe("Canvas map plane under pitch (#470)", () => {
  test("extends two samples to the whole view as Rust measures it", () => {
    const { scaleAt } = pitchedCamera(50, -25);
    const plane = createCanvasMapPlane(scaleAt, SIZE)!;
    expect(plane.scale(SIZE.height / 2)).toBeCloseTo(1, 4);
    expect(plane.scale(400)).toBeGreaterThan(1.1);
    expect(plane.scale(40)).toBeLessThan(0.9);
    for (const at of [
      { x: 60, y: 90 },
      { x: 360, y: 240 },
      { x: 650, y: 430 },
    ]) {
      const [a, b, c, d] = scaleAt(at.x, at.y);
      for (const offset of [
        { x: 1, y: 0 },
        { x: 0, y: 1 },
        { x: 0.6, y: -0.8 },
      ]) {
        // Lengths on the plane agree; the plane leaves the bearing out.
        const expected = Math.hypot(a * offset.x + b * offset.y, c * offset.x + d * offset.y);
        const actual = plane.toPlane(at, offset);
        expect(Math.hypot(actual.x, actual.y)).toBeCloseTo(expected, 3);
        const back = plane.toScreen(at, actual);
        expect(back.x).toBeCloseTo(offset.x, 9);
        expect(back.y).toBeCloseTo(offset.y, 9);
      }
    }
  });

  test("is absent without pitch", () => {
    expect(createCanvasMapPlane(() => null, SIZE)).toBeNull();
    expect(createCanvasMapPlane(undefined, SIZE)).toBeNull();
    expect(createCanvasMapPlane(pitchedCamera(50, 0).scaleAt, { height: 0, width: 0 })).toBeNull();
  });

  test("keeps a stroke's width on the ground, so it narrows with distance", () => {
    const { ground, scaleAt } = pitchedCamera(55, 30);
    const plane = createCanvasMapPlane(scaleAt, SIZE)!;
    const [from, to] = [
      { x: 120, y: 420 },
      { x: 560, y: 80 },
    ];
    const start = ground(from.x, from.y);
    const end = ground(to.x, to.y);
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    const sides = [from, to].map((at) => {
      const offset = planeStrokeOffset(plane, at, from, to, 2);
      const side = ground(at.x + offset.x, at.y + offset.y);
      // Distance of the side from the ground line.
      const distance =
        ((end.x - start.x) * (side.y - start.y) - (end.y - start.y) * (side.x - start.x)) / length;
      expect(Math.abs(distance)).toBeCloseTo(2, 1);
      return Math.hypot(offset.x, offset.y);
    });
    expect(sides[1]).toBeLessThan(sides[0]! * 0.7);
  });

  test("traces every piece with one winding, and discs only where the caps ask for them", () => {
    const plane = createCanvasMapPlane(pitchedCamera(50, 0).scaleAt, SIZE)!;
    const trace = (closed: boolean, roundCaps: boolean) => {
      const pieces: [number, number][][] = [];
      const context = {
        beginPath() {},
        closePath() {},
        lineTo: (x: number, y: number) => pieces.at(-1)!.push([x, y]),
        moveTo: (x: number, y: number) => pieces.push([[x, y]]),
      };
      const line = [
        { x: 100, y: 100 },
        { x: 300, y: 100 },
        { x: 300, y: 300 },
      ];
      tracePlaneStroke(context as never, plane, [line], 6, { closed, roundCaps });
      return pieces;
    };
    const area = (piece: [number, number][]) =>
      piece.reduce((sum, [x, y], index) => {
        const [nextX, nextY] = piece[(index + 1) % piece.length]!;
        return sum + x * nextY - nextX * y;
      }, 0);
    // Two strips and the join; two more discs for round caps; a closed ring has three of each.
    expect(trace(false, false)).toHaveLength(3);
    expect(trace(false, true)).toHaveLength(5);
    expect(trace(true, true)).toHaveLength(6);
    expect(trace(true, true).every((piece) => area(piece) > 0)).toBe(true);
  });
});
