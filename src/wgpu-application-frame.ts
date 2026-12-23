import type {
  MapRenderCircle,
  MapRenderDirectionMarker,
  MapRenderLine,
  MapRenderPolygon,
  MapVectorRenderFrame,
} from "./map-render-frame";
import type {
  MapScreenInteractionState,
  MapScreenRaster,
  MapScreenRenderFrame,
} from "./map-screen-render-frame";

export type MapsWgpuColor = [red: number, green: number, blue: number, alpha: number];

export type MapsWgpuApplicationPoint = {
  x: number;
  y: number;
};

export type MapsWgpuApplicationCircle = {
  fillColor: MapsWgpuColor;
  radius: number;
  strokeColor: MapsWgpuColor;
  strokeWidth: number;
  x: number;
  y: number;
};

export type MapsWgpuApplicationDirectionMarker = {
  angle: number;
  color: MapsWgpuColor;
  size: number;
  x: number;
  y: number;
};

export type MapsWgpuApplicationLine = {
  color: MapsWgpuColor;
  /** `MAPS_RETAINED_POLYGON_PAINT_STRIDE` cap, join and limits; absent means round. */
  lineLayout?: readonly [cap: number, join: number, miterLimit: number, roundLimit: number];
  /** MapLibre's `line-pattern` image (#350); `color` is then white at its opacity. */
  linePattern?: string;
  /**
   * The whole line's `[longitude, latitude]` pairs: its tile pieces and distances are measured
   * on these, while `points` holds only the part in front of a pitched camera.
   */
  linePatternPath?: readonly (readonly [number, number])[];
  points: readonly MapsWgpuApplicationPoint[];
  strokeWidth: number;
};

export type MapsWgpuApplicationPolygon = {
  fillColor: MapsWgpuColor;
  /** MapLibre's `fill-pattern` image (#350); `fillColor` is then white at its opacity. */
  fillPattern?: string;
  /** Even-odd rings, as Canvas fills them; the renderer tessellates through its stencil. */
  rings: readonly (readonly MapsWgpuApplicationPoint[])[];
  strokeColor: MapsWgpuColor;
  strokeWidth: number;
};

export const MAPS_WGPU_APPLICATION_CIRCLE = 0;
export const MAPS_WGPU_APPLICATION_LINE = 1;
export const MAPS_WGPU_APPLICATION_DIRECTION_MARKER = 2;
export const MAPS_WGPU_APPLICATION_POLYGON = 3;
/** Painter-order run `(kind, group, 1)` drawing a GPU-retained point group (#155). */
export const MAPS_WGPU_APPLICATION_RETAINED_POINTS = 4;
/**
 * Painter-order run `(kind, group, 1)` drawing a GPU-retained shape group: polygons (#196),
 * lines and flow direction markers (#195).
 */
export const MAPS_WGPU_APPLICATION_RETAINED_POLYGONS = 5;

/**
 * Retained point paint record shared with `maps-wasm` (`RETAINED_POINT_PAINT_LENGTH`):
 * radius, stroke width (CSS px), fill RGBA, stroke RGBA (encoded sRGB).
 */
export const MAPS_RETAINED_POINT_PAINT_STRIDE = 10;

/** Geographic application points for the GPU-retained path; projection stays in Rust. */
export type MapsRetainedApplicationPoints = {
  count: number;
  /** `[longitude, latitude]` per point, lowered once by Rust. */
  lonLat: Float64Array;
  /** `MAPS_RETAINED_POINT_PAINT_STRIDE` values per point, interaction deltas applied. */
  paint: Float32Array;
};

/**
 * Retained shape paint record shared with `maps-wasm` (`RETAINED_POLYGON_PAINT_LENGTH`):
 * fill RGBA, stroke RGBA (encoded sRGB), stroke width or marker size (CSS px), shape kind,
 * circle radius (CSS px), then a line's cap (0 butt, 1 round, 2 square), join (0 bevel,
 * 1 round, 2 miter), miter limit and round limit.
 */
export const MAPS_RETAINED_POLYGON_PAINT_STRIDE = 15;
/** Shape kinds of a retained shape group, shared with `maps-wasm` (`RETAINED_SHAPE_*`). */
export const MAPS_RETAINED_SHAPE_POLYGON = 0;
export const MAPS_RETAINED_SHAPE_LINE = 1;
/** One ring `[previous, anchor]`; the marker points along the projected heading. */
export const MAPS_RETAINED_SHAPE_DIRECTION_MARKER = 2;
/** One ring `[center]`. */
export const MAPS_RETAINED_SHAPE_CIRCLE = 3;

/** Geographic application shapes for the GPU-retained path; projection stays in Rust. */
export type MapsRetainedApplicationPolygons = {
  count: number;
  /** Ring count of each shape (one for lines and markers). */
  ringCounts: Uint32Array;
  /** Point count of each ring, in shape order. */
  pointCounts: Uint32Array;
  /** `[longitude, latitude]` per ring point, lowered once by Rust. */
  lonLat: Float64Array;
  /** `MAPS_RETAINED_POLYGON_PAINT_STRIDE` values per shape, interaction deltas applied. */
  paint: Float32Array;
  /** `line-dasharray` length per shape (0 solid), then the concatenated arrays (#322). */
  dashCounts: Uint32Array;
  dashes: Float32Array;
  /**
   * `fill-pattern` image per polygon and `line-pattern` image per line (`""` for none), empty
   * when nothing is patterned (#323, #349). A patterned polygon's fill paint is white at its
   * `fill-opacity`, a patterned line's stroke paint white at its `line-opacity`.
   */
  patterns: string[];
};

/**
 * Circle runs at least this long between shapes become instanced point groups; shorter
 * ones, such as a flow's endpoints, join the shape group around them.
 */
export const MAPS_RETAINED_POINT_RUN_MIN = 16;

/** One retained group of a frame: consecutive points, or consecutive shapes. */
export type MapsRetainedApplicationRun =
  | { kind: "points"; points: MapsRetainedApplicationPoints }
  | { kind: "polygons"; polygons: MapsRetainedApplicationPolygons };

/**
 * Most retained groups one frame may split into; a frame that alternates kinds more often
 * stays on the projected path rather than paying a draw per tiny group.
 */
export const MAPS_RETAINED_APPLICATION_MAX_RUNS = 32;

/**
 * Packed circle record shared with `maps-wasm` (`APPLICATION_CIRCLE_RECORD_LENGTH`): x, y,
 * radius, stroke width (viewport CSS px), fill RGBA, stroke RGBA (encoded sRGB).
 */
export const MAPS_WGPU_APPLICATION_CIRCLE_STRIDE = 12;
/** Painter-order runs: (kind, first index, count) per run of consecutive same-kind entries. */
export const MAPS_WGPU_APPLICATION_ORDER_STRIDE = 3;

export type MapsWgpuApplicationFrame = {
  rasters?: MapScreenRaster[];
  /** `circleCount` packed circle records; a view into the packer's reused buffer. */
  circleData: Float32Array;
  circleCount: number;
  directionMarkers: MapsWgpuApplicationDirectionMarker[];
  height: number;
  lines: MapsWgpuApplicationLine[];
  /** Painter-order runs over all kinds; a view into the packer's reused buffer. */
  order: Uint32Array;
  polygons: MapsWgpuApplicationPolygon[];
  width: number;
};

/** Deterministic work and bridge counters of one packer, for transport evidence. */
export type MapsWgpuApplicationTransportStats = {
  /** Frames packed. */
  frames: number;
  /** Circles packed into typed records (no per-circle transport objects). */
  circles: number;
  /** CSS colors parsed; repeated paint values reuse the cached RGBA. */
  paintParses: number;
  /** Typed bytes handed to the WASM bridge for circles and painter order. */
  transportBytes: number;
  /** Typed-buffer (re)allocations; steady frames reuse the grown buffers. */
  bufferAllocations: number;
};

export type MapsWgpuApplicationFramePacker = {
  pack(
    frame: MapScreenRenderFrame<unknown>,
    interaction?: MapScreenInteractionState,
  ): MapsWgpuApplicationFrame | null;
  stats(): MapsWgpuApplicationTransportStats;
};

const PAINT_CACHE_LIMIT = 4096;

/**
 * Packs first-party application geometry for the existing Rust/wgpu backend.
 *
 * Projection has already happened through the Maps-owned runtime. This transport only resolves
 * renderer-side colors and interaction stroke widths. Circles, the dense case, cross the WASM
 * boundary as one reused `Float32Array` of fixed records rather than one object per circle, and
 * painter order as run-length `Uint32Array` runs; resolved paint is cached by CSS value, so
 * camera-only frames do not reparse colors. Lines, polygons and direction markers keep the
 * object transport until their retained representation (#155) replaces it. Maps remains
 * authoritative for geographic projection, ring semantics, identity and interaction state;
 * the renderer only fills rings even-odd, as Canvas does. Labels remain a thin
 * Canvas annotation pass above wgpu geometry.
 *
 * A packed frame's typed arrays are views into the packer's buffers: they stay valid until the
 * next `pack` call, which is when the host replaces its current frame.
 */
export function createMapsWgpuApplicationFramePacker(): MapsWgpuApplicationFramePacker {
  let circleBuffer = new Float32Array(0);
  let orderBuffer = new Uint32Array(0);
  const paintCache = new Map<string, MapsWgpuColor | null>();
  const stats: MapsWgpuApplicationTransportStats = {
    bufferAllocations: 0,
    circles: 0,
    frames: 0,
    paintParses: 0,
    transportBytes: 0,
  };

  const paint = (value: string, opacity: number) => {
    const key = `${value}\u0000${opacity}`;
    let color = paintCache.get(key);
    if (color === undefined) {
      if (paintCache.size >= PAINT_CACHE_LIMIT) paintCache.clear();
      color = parseSupportedCssColor(value, opacity);
      paintCache.set(key, color);
      stats.paintParses += 1;
    }
    return color;
  };

  return {
    pack(frame, interaction = {}) {
      if (
        !Number.isFinite(frame.width) ||
        !Number.isFinite(frame.height) ||
        frame.width <= 0 ||
        frame.height <= 0
      ) {
        return null;
      }

      const circleCapacity = frame.primitives.length * MAPS_WGPU_APPLICATION_CIRCLE_STRIDE;
      if (circleBuffer.length < circleCapacity) {
        circleBuffer = new Float32Array(Math.max(circleCapacity, circleBuffer.length * 2));
        stats.bufferAllocations += 1;
      }
      const orderCapacity =
        (frame.primitives.length + (frame.rasters?.length ?? 0)) *
        MAPS_WGPU_APPLICATION_ORDER_STRIDE;
      if (orderBuffer.length < orderCapacity) {
        orderBuffer = new Uint32Array(Math.max(orderCapacity, orderBuffer.length * 2));
        stats.bufferAllocations += 1;
      }

      let circleCount = 0;
      let orderLength = 0;
      const directionMarkers: MapsWgpuApplicationDirectionMarker[] = [];
      const lines: MapsWgpuApplicationLine[] = [];
      const polygons: MapsWgpuApplicationPolygon[] = [];
      const pushOrder = (kind: number, index: number) => {
        if (
          orderLength > 0 &&
          orderBuffer[orderLength - 3] === kind &&
          orderBuffer[orderLength - 2]! + orderBuffer[orderLength - 1]! === index
        ) {
          orderBuffer[orderLength - 1]! += 1;
          return;
        }
        orderBuffer[orderLength] = kind;
        orderBuffer[orderLength + 1] = index;
        orderBuffer[orderLength + 2] = 1;
        orderLength += MAPS_WGPU_APPLICATION_ORDER_STRIDE;
      };

      let primitiveIndex = 0;
      let rasterIndex = 0;
      const insertRasters = () => {
        while (
          rasterIndex < (frame.rasters?.length ?? 0) &&
          frame.rasters![rasterIndex]!.before === primitiveIndex
        ) {
          pushOrder(6, rasterIndex++);
        }
      };
      for (const scenePrimitive of frame.primitives) {
        insertRasters();
        primitiveIndex += 1;
        switch (scenePrimitive.kind) {
          case "circle": {
            const primitive = scenePrimitive.renderPrimitive as MapRenderCircle<unknown>;
            const fillColor = paint(primitive.fillColor, primitive.fillOpacity);
            const strokeColor = paint(primitive.strokeColor, primitive.strokeOpacity);
            const strokeWidth = resolveStrokeWidth(
              primitive.strokeWidth,
              primitive.primitiveId,
              interaction,
            );

            if (
              !fillColor ||
              !strokeColor ||
              !Number.isFinite(scenePrimitive.x) ||
              !Number.isFinite(scenePrimitive.y) ||
              !Number.isFinite(primitive.radius) ||
              primitive.radius < 0 ||
              !Number.isFinite(strokeWidth)
            ) {
              return null;
            }

            pushOrder(MAPS_WGPU_APPLICATION_CIRCLE, circleCount);
            const offset = circleCount * MAPS_WGPU_APPLICATION_CIRCLE_STRIDE;
            circleBuffer[offset] = scenePrimitive.x;
            circleBuffer[offset + 1] = scenePrimitive.y;
            circleBuffer[offset + 2] = primitive.radius;
            circleBuffer[offset + 3] = strokeWidth;
            circleBuffer.set(fillColor, offset + 4);
            circleBuffer.set(strokeColor, offset + 8);
            circleCount += 1;
            break;
          }
          case "direction-marker": {
            const primitive = scenePrimitive.renderPrimitive as MapRenderDirectionMarker<unknown>;
            const color = paint(primitive.color, primitive.opacity);
            if (
              !color ||
              !Number.isFinite(scenePrimitive.x) ||
              !Number.isFinite(scenePrimitive.y) ||
              !Number.isFinite(scenePrimitive.angle) ||
              !Number.isFinite(primitive.size) ||
              primitive.size < 0
            ) {
              return null;
            }

            pushOrder(MAPS_WGPU_APPLICATION_DIRECTION_MARKER, directionMarkers.length);
            directionMarkers.push({
              angle: scenePrimitive.angle,
              color,
              size: primitive.size,
              x: scenePrimitive.x,
              y: scenePrimitive.y,
            });
            break;
          }
          case "line": {
            const primitive = scenePrimitive.renderPrimitive as MapRenderLine<unknown>;
            // MapLibre's `line-pattern` ignores `line-color` and `line-dasharray` (#349, #350).
            const color = primitive.linePattern
              ? patternPaint(primitive.strokeOpacity)
              : paint(primitive.strokeColor, primitive.strokeOpacity);
            const strokeWidth = resolveStrokeWidth(
              primitive.strokeWidth,
              primitive.primitiveId,
              interaction,
            );
            const points = scenePrimitive.points;

            if (
              !color ||
              points.length < 2 ||
              !allFinitePoints(points) ||
              !hasNonDegenerateSegment(points) ||
              !Number.isFinite(strokeWidth)
            ) {
              return null;
            }

            const lineLayout = encodeLineLayout(primitive);
            // Dashes need the retained path's GeoJSON tiles; Canvas draws them otherwise.
            if (
              !lineLayout ||
              (!primitive.linePattern && (primitive.lineDasharray?.length ?? 0) > 0)
            ) {
              return null;
            }

            pushOrder(MAPS_WGPU_APPLICATION_LINE, lines.length);
            lines.push({
              color,
              lineLayout,
              ...(primitive.linePattern
                ? { linePattern: primitive.linePattern, linePatternPath: primitive.coordinates }
                : {}),
              points,
              strokeWidth,
            });
            break;
          }
          case "polygon": {
            const primitive = scenePrimitive.renderPrimitive as MapRenderPolygon<unknown>;
            // MapLibre's `fill-pattern` ignores `fill-color` and keeps `fill-opacity` (#323, #350).
            const fillColor = primitive.fillPattern
              ? patternPaint(primitive.fillOpacity)
              : paint(primitive.fillColor, primitive.fillOpacity);
            const strokeColor = paint(primitive.strokeColor, primitive.strokeOpacity);
            const strokeWidth = resolveStrokeWidth(
              primitive.strokeWidth,
              primitive.primitiveId,
              interaction,
            );
            const rings = preparePolygonRings(scenePrimitive.rings);

            if (!fillColor || !strokeColor || !Number.isFinite(strokeWidth) || !rings) {
              return null;
            }
            // Every ring collapsed to a point: Canvas draws nothing for it either.
            if (rings.length === 0) break;

            pushOrder(MAPS_WGPU_APPLICATION_POLYGON, polygons.length);
            polygons.push({
              fillColor,
              ...(primitive.fillPattern ? { fillPattern: primitive.fillPattern } : {}),
              rings,
              strokeColor,
              strokeWidth,
            });
            break;
          }
        }
      }

      insertRasters();
      const circleData = circleBuffer.subarray(
        0,
        circleCount * MAPS_WGPU_APPLICATION_CIRCLE_STRIDE,
      );
      const order = orderBuffer.subarray(0, orderLength);
      stats.frames += 1;
      stats.circles += circleCount;
      stats.transportBytes += circleData.byteLength + order.byteLength;
      return {
        ...(frame.rasters ? { rasters: frame.rasters } : {}),
        circleCount,
        circleData,
        directionMarkers,
        height: frame.height,
        lines,
        order,
        polygons,
        width: frame.width,
      };
    },
    stats() {
      return { ...stats };
    },
  };
}

/** One-off packing with a fresh packer (tests and probes); hosts keep one packer. */
export function createMapsWgpuApplicationFrame(
  frame: MapScreenRenderFrame<unknown>,
  interaction: MapScreenInteractionState = {},
): MapsWgpuApplicationFrame | null {
  return createMapsWgpuApplicationFramePacker().pack(frame, interaction);
}

/** Decodes the packed circle records (tests and diagnostics). */
export function readMapsWgpuApplicationCircles(
  frame: MapsWgpuApplicationFrame,
): MapsWgpuApplicationCircle[] {
  return Array.from({ length: frame.circleCount }, (_, index) => {
    const offset = index * MAPS_WGPU_APPLICATION_CIRCLE_STRIDE;
    const data = frame.circleData;
    return {
      fillColor: [data[offset + 4]!, data[offset + 5]!, data[offset + 6]!, data[offset + 7]!],
      radius: data[offset + 2]!,
      strokeColor: [data[offset + 8]!, data[offset + 9]!, data[offset + 10]!, data[offset + 11]!],
      strokeWidth: data[offset + 3]!,
      x: data[offset]!,
      y: data[offset + 1]!,
    };
  });
}

function allFinitePoints(points: readonly MapsWgpuApplicationPoint[]) {
  return points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
}

function hasNonDegenerateSegment(points: readonly MapsWgpuApplicationPoint[]) {
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    if (previous.x !== point.x || previous.y !== point.y) return true;
  }
  return false;
}

/** Rings without repeated points; `null` (Canvas fallback) for non-finite geometry. */
function preparePolygonRings(
  sourceRings: readonly (readonly MapsWgpuApplicationPoint[])[],
): MapsWgpuApplicationPoint[][] | null {
  if (sourceRings.length === 0) return null;
  const rings: MapsWgpuApplicationPoint[][] = [];
  for (const source of sourceRings) {
    const ring = normalizePolygonRing(source);
    if (!allFinitePoints(ring)) return null;
    // Fewer than two distinct points draw nothing on Canvas either.
    if (ring.length >= 2) rings.push(ring);
  }
  return rings;
}

function normalizePolygonRing(
  source: readonly MapsWgpuApplicationPoint[],
): MapsWgpuApplicationPoint[] {
  const ring: MapsWgpuApplicationPoint[] = [];
  for (const point of source) {
    const previous = ring.at(-1);
    if (previous?.x === point.x && previous.y === point.y) continue;
    ring.push(point);
  }

  const first = ring[0];
  const last = ring.at(-1);
  if (ring.length > 1 && first && last && first.x === last.x && first.y === last.y) {
    ring.pop();
  }
  return ring;
}

function resolveStrokeWidth(
  base: number,
  primitiveId: string,
  interaction: MapScreenInteractionState,
) {
  return Math.max(
    0,
    base +
      (interaction.selectedPrimitiveIds?.has(primitiveId)
        ? 1.5
        : interaction.hoveredPrimitiveIds?.has(primitiveId)
          ? 1
          : 0),
  );
}

/**
 * Parses a hex/rgb(a) CSS color into encoded sRGB RGBA. The wgpu surface blends in encoded
 * sRGB, as Canvas does, so translucent paint composites the same on both backends.
 */
export function parseMapsWgpuCssColor(value: string, opacity = 1): MapsWgpuColor | null {
  return parseSupportedCssColor(value, opacity);
}

function parseSupportedCssColor(value: string, opacity: number): MapsWgpuColor | null {
  if (!Number.isFinite(opacity)) return null;
  const normalizedOpacity = clamp01(opacity);
  const text = value.trim().toLowerCase();
  let rgba: MapsWgpuColor | null = null;

  if (text.startsWith("#")) {
    rgba = parseHexColor(text.slice(1));
  } else {
    const match =
      /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(text);
    if (match) {
      const red = Number(match[1]);
      const green = Number(match[2]);
      const blue = Number(match[3]);
      const alpha = match[4] === undefined ? 1 : Number(match[4]);
      if ([red, green, blue, alpha].every(Number.isFinite)) {
        rgba = [clamp01(red / 255), clamp01(green / 255), clamp01(blue / 255), clamp01(alpha)];
      }
    }
  }

  if (!rgba) return null;
  return [rgba[0], rgba[1], rgba[2], rgba[3] * normalizedOpacity];
}

function parseHexColor(hex: string): MapsWgpuColor | null {
  if (![3, 4, 6, 8].includes(hex.length) || !/^[0-9a-f]+$/.test(hex)) return null;
  const expanded =
    hex.length <= 4
      ? hex
          .split("")
          .map((digit) => `${digit}${digit}`)
          .join("")
      : hex;
  const withAlpha = expanded.length === 6 ? `${expanded}ff` : expanded;
  const parts = [0, 2, 4, 6].map((offset) =>
    Number.parseInt(withAlpha.slice(offset, offset + 2), 16),
  );
  return [parts[0]! / 255, parts[1]! / 255, parts[2]! / 255, parts[3]! / 255];
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

type RetainedColor = (value: string, opacity: number) => MapsWgpuColor | null;

function createRetainedColorCache(): RetainedColor {
  const colors = new Map<string, MapsWgpuColor | null>();
  return (value, opacity) => {
    const key = `${value}\u0000${opacity}`;
    let resolved = colors.get(key);
    if (resolved === undefined) {
      resolved = parseSupportedCssColor(value, opacity);
      colors.set(key, resolved);
    }
    return resolved;
  };
}

/** Points of a retained point group replaced in place (`updateRetainedPoints`, #189). */
export type MapsRetainedPointChanges = {
  /** Strictly increasing indices of the changed points. */
  indices: Uint32Array;
  /** `[longitude, latitude]` per changed point. */
  lonLat: Float64Array;
  /** `MAPS_RETAINED_POINT_PAINT_STRIDE` values per changed point. */
  paint: Float32Array;
};

/**
 * The points of `next` that differ from `previous` in position or paint, for an in-place
 * update of the retained group built from `previous`. `null` when the groups differ in
 * size, or when more than half of the points changed, where replacing the group is no
 * more work than updating it.
 */
export function diffMapsRetainedPoints(
  previous: MapsRetainedApplicationPoints,
  next: MapsRetainedApplicationPoints,
): MapsRetainedPointChanges | null {
  if (previous.count !== next.count) return null;
  const stride = MAPS_RETAINED_POINT_PAINT_STRIDE;
  const changed: number[] = [];
  for (let index = 0; index < next.count; index += 1) {
    let differs =
      previous.lonLat[index * 2] !== next.lonLat[index * 2] ||
      previous.lonLat[index * 2 + 1] !== next.lonLat[index * 2 + 1];
    for (let value = index * stride; !differs && value < (index + 1) * stride; value += 1) {
      differs = previous.paint[value] !== next.paint[value];
    }
    if (differs) {
      changed.push(index);
      if (changed.length * 2 > next.count) return null;
    }
  }
  const indices = Uint32Array.from(changed);
  const lonLat = new Float64Array(changed.length * 2);
  const paint = new Float32Array(changed.length * stride);
  changed.forEach((index, position) => {
    lonLat.set(next.lonLat.subarray(index * 2, index * 2 + 2), position * 2);
    paint.set(next.paint.subarray(index * stride, (index + 1) * stride), position * stride);
  });
  return { indices, lonLat, paint };
}

/** Shapes of a retained shape group replaced in place (`updateRetainedPolygons`, #189). */
export type MapsRetainedPolygonChanges = {
  /** Strictly increasing indices of the changed shapes. */
  indices: Uint32Array;
  /** The changed shapes, as `setRetainedPolygons` takes a group. */
  polygons: MapsRetainedApplicationPolygons;
};

/** Where each shape's rings, points and dashes start in a shape group's arrays. */
function retainedShapeOffsets(group: MapsRetainedApplicationPolygons) {
  const rings = new Uint32Array(group.count + 1);
  const points = new Uint32Array(group.count + 1);
  const dashes = new Uint32Array(group.count + 1);
  let ring = 0;
  for (let shape = 0; shape < group.count; shape += 1) {
    let shapePoints = 0;
    for (let end = ring + group.ringCounts[shape]!; ring < end; ring += 1) {
      shapePoints += group.pointCounts[ring]!;
    }
    rings[shape + 1] = ring;
    points[shape + 1] = points[shape]! + shapePoints;
    dashes[shape + 1] = dashes[shape]! + (group.dashCounts[shape] ?? 0);
  }
  return { dashes, points, rings };
}

function sameRange(
  left: ArrayLike<number>,
  leftStart: number,
  right: ArrayLike<number>,
  rightStart: number,
  length: number,
) {
  for (let index = 0; index < length; index += 1) {
    if (left[leftStart + index] !== right[rightStart + index]) return false;
  }
  return true;
}

/**
 * The shapes of `next` that differ from `previous` in rings, paint, dashes or pattern, for an
 * in-place update of the retained group built from `previous`. `null` when the groups differ
 * in size, or when more than half of the shapes changed, where replacing the group is no
 * more work than updating it.
 */
export function diffMapsRetainedPolygons(
  previous: MapsRetainedApplicationPolygons,
  next: MapsRetainedApplicationPolygons,
): MapsRetainedPolygonChanges | null {
  if (previous.count !== next.count) return null;
  const stride = MAPS_RETAINED_POLYGON_PAINT_STRIDE;
  const before = retainedShapeOffsets(previous);
  const after = retainedShapeOffsets(next);
  const pattern = (group: MapsRetainedApplicationPolygons, shape: number) =>
    group.patterns[shape] ?? "";
  const changed: number[] = [];
  for (let shape = 0; shape < next.count; shape += 1) {
    const rings = next.ringCounts[shape]!;
    const points = after.points[shape + 1]! - after.points[shape]!;
    const dashes = next.dashCounts[shape] ?? 0;
    const same =
      previous.ringCounts[shape] === rings &&
      before.points[shape + 1]! - before.points[shape]! === points &&
      (previous.dashCounts[shape] ?? 0) === dashes &&
      pattern(previous, shape) === pattern(next, shape) &&
      sameRange(
        previous.pointCounts,
        before.rings[shape]!,
        next.pointCounts,
        after.rings[shape]!,
        rings,
      ) &&
      sameRange(
        previous.lonLat,
        before.points[shape]! * 2,
        next.lonLat,
        after.points[shape]! * 2,
        points * 2,
      ) &&
      sameRange(previous.paint, shape * stride, next.paint, shape * stride, stride) &&
      sameRange(previous.dashes, before.dashes[shape]!, next.dashes, after.dashes[shape]!, dashes);
    if (!same) {
      changed.push(shape);
      if (changed.length * 2 > next.count) return null;
    }
  }

  const sum = (offsets: Uint32Array) =>
    changed.reduce((total, shape) => total + offsets[shape + 1]! - offsets[shape]!, 0);
  const polygons: MapsRetainedApplicationPolygons = {
    count: changed.length,
    ringCounts: new Uint32Array(changed.length),
    pointCounts: new Uint32Array(sum(after.rings)),
    lonLat: new Float64Array(sum(after.points) * 2),
    paint: new Float32Array(changed.length * stride),
    dashCounts: new Uint32Array(changed.length),
    dashes: new Float32Array(sum(after.dashes)),
    patterns: changed.some((shape) => pattern(next, shape) !== "")
      ? changed.map((shape) => pattern(next, shape))
      : [],
  };
  let [ring, point, dash] = [0, 0, 0];
  changed.forEach((shape, position) => {
    const range = (offsets: Uint32Array, scale = 1) =>
      [offsets[shape]! * scale, offsets[shape + 1]! * scale] as const;
    polygons.ringCounts[position] = next.ringCounts[shape]!;
    polygons.dashCounts[position] = next.dashCounts[shape] ?? 0;
    polygons.paint.set(
      next.paint.subarray(shape * stride, (shape + 1) * stride),
      position * stride,
    );
    const rings = next.pointCounts.subarray(...range(after.rings));
    polygons.pointCounts.set(rings, ring);
    ring += rings.length;
    const lonLat = next.lonLat.subarray(...range(after.points, 2));
    polygons.lonLat.set(lonLat, point);
    point += lonLat.length;
    const dashes = next.dashes.subarray(...range(after.dashes));
    polygons.dashes.set(dashes, dash);
    dash += dashes.length;
  });
  return { indices: Uint32Array.from(changed), polygons };
}

/**
 * The retained form of a vector frame: its primitives split, in painter order, into runs of
 * consecutive circles (point groups) and consecutive polygons, lines, direction markers and
 * short circle runs (shape groups; see `MAPS_RETAINED_POINT_RUN_MIN`). Labeled circles are
 * retained like any other (#204): only their label text needs a screen position, which the
 * host's Canvas annotation pass projects for the labeled circles alone. `null` when a
 * primitive cannot be lowered, or the frame splits into more than
 * `MAPS_RETAINED_APPLICATION_MAX_RUNS` runs. Under a `pitched` camera only lines join shape
 * groups (see `isMapsRetainedRunPitchSafe`); a frame with other shapes stays on the projected
 * path. With `draped`, shape groups are drawn on 3D terrain, so circles, which are not, always
 * form point groups. Paint is resolved here with the screen transport's hover/selection deltas.
 */
export function createMapsRetainedApplicationRuns(
  frame: MapVectorRenderFrame<unknown>,
  interaction: MapScreenInteractionState = {},
  { draped = false, pitched = false }: { draped?: boolean; pitched?: boolean } = {},
): MapsRetainedApplicationRun[] | null {
  const primitives = frame.primitives;
  if (primitives.length === 0) return null;
  const color = createRetainedColorCache();
  const groups = retainedGroupKinds(primitives, draped);
  const runs: MapsRetainedApplicationRun[] = [];
  let start = 0;
  while (start < primitives.length) {
    const points = groups[start] === "points";
    let end = start + 1;
    while (end < primitives.length && groups[end] === groups[start]) end += 1;
    if (runs.length === MAPS_RETAINED_APPLICATION_MAX_RUNS) return null;
    const slice = primitives.slice(start, end);
    if (pitched && !points && !slice.every((primitive) => primitive.kind === "line")) return null;
    if (points) {
      const lowered = createRetainedPoints(slice, interaction, color);
      if (!lowered) return null;
      runs.push({ kind: "points", points: lowered });
    } else {
      const lowered = createRetainedShapes(slice, interaction, color);
      if (!lowered) return null;
      runs.push({ kind: "polygons", polygons: lowered });
    }
    start = end;
  }
  return runs;
}

/**
 * Whether a retained group draws as the projected path does under a pitched camera (#387).
 * Point groups scale with depth like the projected circles, and line strips extrude on the
 * map plane through the camera's view-projection, cut into the same GeoJSON tile pieces, so
 * camera frames only rewrite the frame uniform. Polygons stay projected: a vertex behind the
 * camera would draw the rest of the fill, which projected picking and Canvas drop; direction
 * markers and shape circles keep their screen-space size.
 */
export function isMapsRetainedRunPitchSafe(run: MapsRetainedApplicationRun): boolean {
  if (run.kind === "points") return true;
  const { count, paint } = run.polygons;
  for (let index = 0; index < count; index += 1) {
    if (paint[index * MAPS_RETAINED_POLYGON_PAINT_STRIDE + 9] !== MAPS_RETAINED_SHAPE_LINE) {
      return false;
    }
  }
  return true;
}

/** Each primitive's group kind: long circle runs (or an all-circle frame) are points. */
function retainedGroupKinds(
  primitives: readonly MapVectorRenderFrame<unknown>["primitives"][number][],
  circlesApart: boolean,
): MapsRetainedApplicationRun["kind"][] {
  const kinds: MapsRetainedApplicationRun["kind"][] = [];
  const allCircles = primitives.every((primitive) => primitive.kind === "circle");
  let start = 0;
  while (start < primitives.length) {
    const circles = primitives[start]!.kind === "circle";
    let end = start + 1;
    while (end < primitives.length && (primitives[end]!.kind === "circle") === circles) end += 1;
    const kind =
      circles && (circlesApart || allCircles || end - start >= MAPS_RETAINED_POINT_RUN_MIN)
        ? "points"
        : "polygons";
    for (let index = start; index < end; index += 1) kinds.push(kind);
    start = end;
  }
  return kinds;
}

function createRetainedPoints(
  primitives: readonly MapVectorRenderFrame<unknown>["primitives"][number][],
  interaction: MapScreenInteractionState,
  color: RetainedColor,
): MapsRetainedApplicationPoints | null {
  const count = primitives.length;
  const lonLat = new Float64Array(count * 2);
  const paint = new Float32Array(count * MAPS_RETAINED_POINT_PAINT_STRIDE);

  for (let index = 0; index < count; index += 1) {
    const primitive = primitives[index]!;
    if (primitive.kind !== "circle") return null;
    const fillColor = color(primitive.fillColor, primitive.fillOpacity);
    const strokeColor = color(primitive.strokeColor, primitive.strokeOpacity);
    const strokeWidth = resolveStrokeWidth(
      primitive.strokeWidth,
      primitive.primitiveId,
      interaction,
    );
    const [longitude, latitude] = primitive.center;
    if (
      !fillColor ||
      !strokeColor ||
      !Number.isFinite(longitude) ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(primitive.radius) ||
      primitive.radius < 0 ||
      !Number.isFinite(strokeWidth)
    ) {
      return null;
    }
    lonLat[index * 2] = longitude;
    lonLat[index * 2 + 1] = latitude;
    const offset = index * MAPS_RETAINED_POINT_PAINT_STRIDE;
    paint[offset] = primitive.radius;
    paint[offset + 1] = strokeWidth;
    paint.set(fillColor, offset + 2);
    paint.set(strokeColor, offset + 6);
  }
  return { count, lonLat, paint };
}

const TRANSPARENT: MapsWgpuColor = [0, 0, 0, 0];

/** A patterned shape's paint (#323, #349, #350): white at its opacity, `null` when not finite. */
function patternPaint(opacity: number): MapsWgpuColor | null {
  return Number.isFinite(opacity) ? [1, 1, 1, Math.min(Math.max(opacity, 0), 1)] : null;
}

function createRetainedShapes(
  primitives: readonly MapVectorRenderFrame<unknown>["primitives"][number][],
  interaction: MapScreenInteractionState,
  color: RetainedColor,
): MapsRetainedApplicationPolygons | null {
  const count = primitives.length;
  const ringCounts = new Uint32Array(count);
  const pointCounts: number[] = [];
  const lonLat: number[] = [];
  const paint = new Float32Array(count * MAPS_RETAINED_POLYGON_PAINT_STRIDE);
  const dashCounts = new Uint32Array(count);
  const dashes: number[] = [];
  let dashed = false;
  const patterns: string[] = Array.from({ length: count }, () => "");
  let patterned = false;
  // Non-finite geometry stays on the projected path, which fails closed to Canvas.
  const pushRing = (ring: readonly (readonly [number, number])[]) => {
    pointCounts.push(ring.length);
    for (const [longitude, latitude] of ring) {
      if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return false;
      lonLat.push(longitude, latitude);
    }
    return true;
  };

  for (let index = 0; index < count; index += 1) {
    const primitive = primitives[index]!;
    const offset = index * MAPS_RETAINED_POLYGON_PAINT_STRIDE;
    let fillColor: MapsWgpuColor | null = TRANSPARENT;
    let strokeColor: MapsWgpuColor | null;
    let strokeWidth: number;
    let shape: number;
    let radius = 0;
    switch (primitive.kind) {
      case "circle": {
        fillColor = color(primitive.fillColor, primitive.fillOpacity);
        strokeColor = color(primitive.strokeColor, primitive.strokeOpacity);
        strokeWidth = resolveStrokeWidth(primitive.strokeWidth, primitive.primitiveId, interaction);
        shape = MAPS_RETAINED_SHAPE_CIRCLE;
        radius = primitive.radius;
        if (!Number.isFinite(radius) || radius < 0) return null;
        ringCounts[index] = 1;
        if (!pushRing([primitive.center])) return null;
        break;
      }
      case "polygon": {
        if (primitive.fillPattern) {
          // MapLibre's `fill-pattern` ignores `fill-color`.
          const opacity = primitive.fillOpacity;
          if (!Number.isFinite(opacity)) return null;
          fillColor = [1, 1, 1, Math.min(Math.max(opacity, 0), 1)];
          patterns[index] = primitive.fillPattern;
          patterned = true;
        } else {
          fillColor = color(primitive.fillColor, primitive.fillOpacity);
        }
        strokeColor = color(primitive.strokeColor, primitive.strokeOpacity);
        strokeWidth = resolveStrokeWidth(primitive.strokeWidth, primitive.primitiveId, interaction);
        shape = MAPS_RETAINED_SHAPE_POLYGON;
        ringCounts[index] = primitive.rings.length;
        for (const ring of primitive.rings) if (!pushRing(ring)) return null;
        break;
      }
      case "line": {
        if (primitive.linePattern) {
          // MapLibre's `line-pattern` ignores `line-color` and `line-dasharray` (#349).
          const opacity = primitive.strokeOpacity;
          if (!Number.isFinite(opacity)) return null;
          strokeColor = [1, 1, 1, Math.min(Math.max(opacity, 0), 1)];
          patterns[index] = primitive.linePattern;
          patterned = true;
        } else {
          strokeColor = color(primitive.strokeColor, primitive.strokeOpacity);
        }
        strokeWidth = resolveStrokeWidth(primitive.strokeWidth, primitive.primitiveId, interaction);
        shape = MAPS_RETAINED_SHAPE_LINE;
        // The screen transport rejects lines without a segment; keep the same fallback.
        if (!hasDistinctCoordinates(primitive.coordinates)) return null;
        ringCounts[index] = 1;
        if (!pushRing(primitive.coordinates)) return null;
        const layout = encodeLineLayout(primitive);
        if (!layout) return null;
        paint.set(layout, offset + 11);
        const dasharray = primitive.lineDasharray ?? [];
        if (!dasharray.every((value) => Number.isFinite(value) && value >= 0)) return null;
        dashCounts[index] = dasharray.length;
        dashes.push(...dasharray);
        dashed ||= dasharray.length > 0;
        break;
      }
      case "direction-marker": {
        strokeColor = color(primitive.color, primitive.opacity);
        strokeWidth = primitive.size;
        shape = MAPS_RETAINED_SHAPE_DIRECTION_MARKER;
        if (!Number.isFinite(strokeWidth) || strokeWidth < 0) return null;
        ringCounts[index] = 1;
        if (!pushRing([primitive.previous, primitive.anchor])) return null;
        break;
      }
    }
    if (!fillColor || !strokeColor || !Number.isFinite(strokeWidth)) return null;
    paint.set(fillColor, offset);
    paint.set(strokeColor, offset + 4);
    paint[offset + 8] = strokeWidth;
    paint[offset + 9] = shape;
    paint[offset + 10] = radius;
  }
  return {
    count,
    dashCounts: dashed ? dashCounts : new Uint32Array(0),
    dashes: Float32Array.from(dashes),
    lonLat: Float64Array.from(lonLat),
    paint,
    patterns: patterned ? patterns : [],
    pointCounts: Uint32Array.from(pointCounts),
    ringCounts,
  };
}

function hasDistinctCoordinates(coordinates: readonly (readonly [number, number])[]) {
  const first = coordinates[0];
  return (
    first !== undefined &&
    coordinates.some((coordinate) => coordinate[0] !== first[0] || coordinate[1] !== first[1])
  );
}

/** An application frame that only draws retained groups `1..=runs.length`, in order. */
export function createMapsWgpuRetainedFrame(
  runs: readonly MapsRetainedApplicationRun["kind"][],
  width: number,
  height: number,
): MapsWgpuApplicationFrame {
  const order = new Uint32Array(runs.length * MAPS_WGPU_APPLICATION_ORDER_STRIDE);
  runs.forEach((kind, index) => {
    order.set(
      [
        kind === "points"
          ? MAPS_WGPU_APPLICATION_RETAINED_POINTS
          : MAPS_WGPU_APPLICATION_RETAINED_POLYGONS,
        index + 1,
        1,
      ],
      index * MAPS_WGPU_APPLICATION_ORDER_STRIDE,
    );
  });
  return {
    circleCount: 0,
    circleData: new Float32Array(0),
    directionMarkers: [],
    height,
    lines: [],
    order,
    polygons: [],
    width,
  };
}

const LINE_CAPS = { butt: 0, round: 1, square: 2 } as const;
const LINE_JOINS = { bevel: 0, round: 1, miter: 2 } as const;

/** A line's cap, join and limits as the retained paint record holds them; null if invalid. */
function encodeLineLayout(
  line: MapRenderLine<unknown>,
): [cap: number, join: number, miterLimit: number, roundLimit: number] | null {
  const cap = LINE_CAPS[line.lineCap ?? "round"];
  const join = LINE_JOINS[line.lineJoin ?? "round"];
  const miterLimit = line.lineMiterLimit ?? 2;
  const roundLimit = line.lineRoundLimit ?? 1.05;
  if (
    cap === undefined ||
    join === undefined ||
    !Number.isFinite(miterLimit) ||
    !Number.isFinite(roundLimit)
  ) {
    return null;
  }
  return [cap, join, miterLimit, roundLimit];
}
