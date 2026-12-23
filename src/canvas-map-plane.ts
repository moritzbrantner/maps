// Circle radii and stroke widths on the map plane of a pitched camera, for the Canvas fallback
// (#470). MapLibre and the WebGPU path extrude them on the ground, so they shrink with distance.
import type { MapScreenMapPlaneScale, MapScreenPoint } from "./map-screen-render-frame";

type Vector = { x: number; y: number };

/** The map plane as seen from the screen; bearing is left out, since widths do not depend on it. */
export type CanvasMapPlane = {
  /** Screen px per map-plane px across the view at a screen height: MapLibre's circle scale. */
  scale(y: number): number;
  /** A screen offset at a point as a map-plane offset. */
  toPlane(at: MapScreenPoint, offset: Vector): Vector;
  /** A map-plane offset at a point as a screen offset. */
  toScreen(at: MapScreenPoint, offset: Vector): Vector;
};

/**
 * The plane of the current camera from Rust's local `mapPlaneScale`, or `null` without pitch.
 *
 * The camera never rolls, so the scale is linear in the screen height and two samples give it
 * everywhere; asking Rust per vertex would cost a WASM call each.
 */
export function createCanvasMapPlane(
  scaleAt: ((x: number, y: number) => MapScreenMapPlaneScale | null) | undefined,
  { height, width }: { height: number; width: number },
): CanvasMapPlane | null {
  if (!scaleAt || height <= 0 || width <= 0) return null;
  // The lower half always shows ground.
  const [nearY, farY] = [height, height * 0.6];
  const near = scaleAt(width / 2, nearY);
  const far = scaleAt(width / 2, farY);
  if (!near || !far) return null;
  const across = ([a, , c]: MapScreenMapPlaneScale) => 1 / Math.hypot(a, c);
  const slope = (across(near) - across(far)) / (nearY - farY);
  const scale = (y: number) => across(near) + slope * (y - nearY);
  // Screen to plane without bearing is [[1 / s, lean], [0, depth / s²]]: the determinant gives
  // `depth`, and the lean, zero on the camera's axis, gives where that axis is.
  const [a, b, c, d] = near;
  const s = across(near);
  const depth = Math.abs(a * d - b * c) * s ** 3;
  const leanPerPx = (y: number) => -slope / scale(y) ** 2;
  const lean = (a * b + c * d) * s;
  const axisX = width / 2 - (slope === 0 ? 0 : lean / leanPerPx(nearY));
  if (![slope, s, depth, axisX].every(Number.isFinite) || s <= 0 || depth <= 0) return null;
  return {
    scale,
    toPlane({ x, y }, offset) {
      return {
        x: offset.x / scale(y) + (x - axisX) * leanPerPx(y) * offset.y,
        y: (depth / scale(y) ** 2) * offset.y,
      };
    },
    toScreen({ x, y }, offset) {
      const dy = (offset.y * scale(y) ** 2) / depth;
      return { x: scale(y) * (offset.x - (x - axisX) * leanPerPx(y) * dy), y: dy };
    },
  };
}

/** Half the width of a stroke from `from` to `to`, as the screen offset to its side at `at`. */
export function planeStrokeOffset(
  plane: CanvasMapPlane,
  at: MapScreenPoint,
  from: MapScreenPoint,
  to: MapScreenPoint,
  halfWidth: number,
): Vector {
  const along = plane.toPlane(at, { x: to.x - from.x, y: to.y - from.y });
  const length = Math.hypot(along.x, along.y) || 1;
  return plane.toScreen(at, {
    x: (-along.y / length) * halfWidth,
    y: (along.x / length) * halfWidth,
  });
}

const ROUND_SEGMENTS = 16;

/**
 * Traces a stroke of `width` map-plane px as one path to fill (nonzero): a tapering strip per
 * segment and a foreshortened disc at every join, and at both ends for round caps. Miter and
 * bevel joins are drawn round.
 */
export function tracePlaneStroke(
  context: CanvasRenderingContext2D,
  plane: CanvasMapPlane,
  lines: readonly (readonly MapScreenPoint[])[],
  width: number,
  { closed, roundCaps }: { closed: boolean; roundCaps: boolean },
) {
  const halfWidth = width / 2;
  const add = (points: readonly Vector[]) => {
    let area = 0;
    points.forEach((point, index) => {
      const next = points[(index + 1) % points.length]!;
      area += point.x * next.y - next.x * point.y;
    });
    // One winding for every piece, so overlaps unite instead of cutting holes.
    const ordered = area >= 0 ? points : [...points].reverse();
    ordered.forEach((point, index) => {
      if (index === 0) context.moveTo(point.x, point.y);
      else context.lineTo(point.x, point.y);
    });
    context.closePath();
  };
  context.beginPath();
  for (const line of lines) {
    const last = line.length - 1;
    const segments = closed ? line.length : last;
    for (let index = 0; index < segments; index += 1) {
      const from = line[index]!;
      const to = line[(index + 1) % line.length]!;
      if (from.x === to.x && from.y === to.y) continue;
      const start = planeStrokeOffset(plane, from, from, to, halfWidth);
      const end = planeStrokeOffset(plane, to, from, to, halfWidth);
      add([
        { x: from.x + start.x, y: from.y + start.y },
        { x: to.x + end.x, y: to.y + end.y },
        { x: to.x - end.x, y: to.y - end.y },
        { x: from.x - start.x, y: from.y - start.y },
      ]);
    }
    line.forEach((point, index) => {
      if (!closed && !roundCaps && (index === 0 || index === last)) return;
      add(
        Array.from({ length: ROUND_SEGMENTS }, (_, step) => {
          const angle = (step / ROUND_SEGMENTS) * 2 * Math.PI;
          const offset = plane.toScreen(point, {
            x: Math.cos(angle) * halfWidth,
            y: Math.sin(angle) * halfWidth,
          });
          return { x: point.x + offset.x, y: point.y + offset.y };
        }),
      );
    });
  }
}
