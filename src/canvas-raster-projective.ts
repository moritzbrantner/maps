import type {
  MapsRasterRenderCamera,
  MapsRasterTilePlacement,
} from "./flat-runtime-wasm";

const HOMOGENEOUS_EPSILON = 1e-7;
const CLIP_DEPTH_EPSILON = 1e-6;
const AFFINE_QUAD_EPSILON = 1e-5;

export type CanvasRasterScreenPoint = {
  x: number;
  y: number;
};

/** A tile's square in the local axes of its camera: x east, y north. */
export type RasterSquare = Pick<
  MapsRasterTilePlacement,
  "localNorth" | "localSize" | "localWest"
>;

export type CanvasRasterVertex = CanvasRasterScreenPoint & {
  sourceX: number;
  sourceY: number;
};

export type CanvasRasterTriangle = readonly [
  CanvasRasterVertex,
  CanvasRasterVertex,
  CanvasRasterVertex,
];

type TileContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

type CanvasViewport = {
  height: number;
  width: number;
};

export function projectRasterLocalPoint(
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
  localX: number,
  localY: number,
  /** A tile corner may lie past the far plane while the rest of its triangle is in view. */
  beyondFarPlane = false,
): CanvasRasterScreenPoint | null {
  const matrix = renderCamera.viewProjection;
  const clipX = matrix[0] * localX + matrix[4] * localY + matrix[12];
  const clipY = matrix[1] * localX + matrix[5] * localY + matrix[13];
  const clipZ = matrix[2] * localX + matrix[6] * localY + matrix[14];
  const clipW = matrix[3] * localX + matrix[7] * localY + matrix[15];

  if (
    !Number.isFinite(clipX) ||
    !Number.isFinite(clipY) ||
    !Number.isFinite(clipZ) ||
    !Number.isFinite(clipW) ||
    clipW <= HOMOGENEOUS_EPSILON ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }

  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;
  const ndcZ = clipZ / clipW;
  if (
    !Number.isFinite(ndcX) ||
    !Number.isFinite(ndcY) ||
    !Number.isFinite(ndcZ) ||
    ndcZ < -CLIP_DEPTH_EPSILON ||
    (!beyondFarPlane && ndcZ > 1 + CLIP_DEPTH_EPSILON)
  ) {
    return null;
  }

  const x = (ndcX + 1) * viewport.width * 0.5;
  const y = (1 - ndcY) * viewport.height * 0.5;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function buildCanvasRasterTriangles(
  imageWidth: number,
  imageHeight: number,
  placement: RasterSquare,
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
  subdivisions: number,
): CanvasRasterTriangle[] {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !Number.isInteger(subdivisions) ||
    subdivisions < 1 ||
    subdivisions > 32 ||
    !Number.isFinite(placement.localWest) ||
    !Number.isFinite(placement.localNorth) ||
    !Number.isFinite(placement.localSize) ||
    placement.localSize <= 0
  ) {
    return [];
  }

  const rowLength = subdivisions + 1;
  const vertices: Array<CanvasRasterVertex | null> = new Array(rowLength * rowLength);

  for (let row = 0; row <= subdivisions; row += 1) {
    const v = row / subdivisions;
    const localY = placement.localNorth - placement.localSize * v;
    for (let column = 0; column <= subdivisions; column += 1) {
      const u = column / subdivisions;
      const localX = placement.localWest + placement.localSize * u;
      const screen = projectRasterLocalPoint(renderCamera, viewport, localX, localY, true);
      vertices[row * rowLength + column] = screen
        ? {
            ...screen,
            sourceX: imageWidth * u,
            sourceY: imageHeight * v,
          }
        : null;
    }
  }

  const triangles: CanvasRasterTriangle[] = [];
  for (let row = 0; row < subdivisions; row += 1) {
    for (let column = 0; column < subdivisions; column += 1) {
      const topLeft = vertices[row * rowLength + column];
      const topRight = vertices[row * rowLength + column + 1];
      const bottomLeft = vertices[(row + 1) * rowLength + column];
      const bottomRight = vertices[(row + 1) * rowLength + column + 1];

      if (topLeft && bottomLeft && topRight) {
        triangles.push([topLeft, bottomLeft, topRight]);
      }
      if (topRight && bottomLeft && bottomRight) {
        triangles.push([topRight, bottomLeft, bottomRight]);
      }
    }
  }

  return triangles;
}

/** The placement moved onto the pixel grid by Rust's `rasterAlignment`, as MapLibre draws it. */
export function alignRasterPlacement(
  placement: MapsRasterTilePlacement,
  { rasterAlignment }: MapsRasterRenderCamera,
): MapsRasterTilePlacement {
  if (!rasterAlignment) return placement;
  const [x, y] = rasterAlignment;
  return {
    ...placement,
    localNorth: placement.localNorth + y,
    localWest: placement.localWest + x,
  };
}

/** The tile's screen corners when the camera maps it without perspective, else `null`. */
export function projectAffineTile(
  placement: RasterSquare,
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
) {
  const topLeft = projectRasterLocalPoint(
    renderCamera,
    viewport,
    placement.localWest,
    placement.localNorth,
  );
  const topRight = projectRasterLocalPoint(
    renderCamera,
    viewport,
    placement.localWest + placement.localSize,
    placement.localNorth,
  );
  const bottomLeft = projectRasterLocalPoint(
    renderCamera,
    viewport,
    placement.localWest,
    placement.localNorth - placement.localSize,
  );
  const bottomRight = projectRasterLocalPoint(
    renderCamera,
    viewport,
    placement.localWest + placement.localSize,
    placement.localNorth - placement.localSize,
  );

  return topLeft &&
    topRight &&
    bottomLeft &&
    bottomRight &&
    isAffineQuad(topLeft, topRight, bottomLeft, bottomRight)
    ? { bottomLeft, topLeft, topRight }
    : null;
}

/** A tile under a pitched camera: square tile units, `0` to `size` from its top left corner. */
export type TileProjection = {
  /** The part of the points in front of the camera; a cut line can fall into several pieces. */
  clip(points: readonly CanvasRasterScreenPoint[], closed: boolean): CanvasRasterScreenPoint[][];
  /**
   * The projection's linear part near a point, as `[a, b, c, d]` of a canvas transform: screen
   * CSS px per tile unit. `null` behind the camera.
   */
  linearAt(x: number, y: number): readonly [number, number, number, number] | null;
  /** Screen CSS px of a point in front of the camera. */
  project(x: number, y: number): CanvasRasterScreenPoint;
};

/** The camera over one tile as a homography, or `null` when no part of it is in front. */
export function projectTile(
  placement: RasterSquare,
  { viewProjection: m }: MapsRasterRenderCamera,
  viewport: CanvasViewport,
  size: number,
): TileProjection | null {
  const unit = placement.localSize / size;
  // Each clip coordinate is linear over the tile: along x, along y (down), and at the corner.
  const clipAxis = (row: 0 | 1 | 2 | 3) =>
    [
      m[row]! * unit,
      -m[row + 4]! * unit,
      m[row]! * placement.localWest + m[row + 4]! * placement.localNorth + m[row + 12]!,
    ] as const;
  const [clipX, clipY, near, w] = [clipAxis(0), clipAxis(1), clipAxis(2), clipAxis(3)];
  if (![...clipX, ...clipY, ...near, ...w].every(Number.isFinite)) return null;
  const depth = ({ x, y }: CanvasRasterScreenPoint) => near[0] * x + near[1] * y + near[2];
  const cut = (from: CanvasRasterScreenPoint, to: CanvasRasterScreenPoint) => {
    const t = depth(from) / (depth(from) - depth(to));
    return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
  };
  const corners = [
    { x: 0, y: 0 },
    { x: size, y: 0 },
    { x: size, y: size },
    { x: 0, y: size },
  ].map(depth);
  if (corners.every((value) => value < 0)) return null;
  // Tile geometry reaches a little over its edge; only a tile well in front skips the cut.
  const inFront = Math.min(...corners) > (Math.max(...corners) - Math.min(...corners)) / 4;
  return {
    clip(points, closed) {
      if (inFront) return [points as CanvasRasterScreenPoint[]];
      const pieces: CanvasRasterScreenPoint[][] = [[]];
      points.forEach((point, index) => {
        const before = points[index - 1] ?? (closed ? points.at(-1) : undefined);
        const visible = depth(point) >= 0;
        if (before && visible !== depth(before) >= 0) {
          // An open line starts a new piece where it comes back; a ring stays one.
          if (visible && !closed) pieces.push([]);
          pieces.at(-1)!.push(cut(before, point));
        }
        if (visible) pieces.at(-1)!.push(point);
      });
      return pieces.filter((piece) => piece.length >= (closed ? 3 : 2));
    },
    linearAt(x, y) {
      const at = w[0] * x + w[1] * y + w[2];
      if (at <= HOMOGENEOUS_EPSILON) return null;
      const [ndcX, ndcY] = [clipX, clipY].map(
        (axis) => (axis[0] * x + axis[1] * y + axis[2]) / at,
      ) as [number, number];
      const [halfWidth, halfHeight] = [viewport.width / 2 / at, viewport.height / 2 / at];
      return [
        (clipX[0] - ndcX * w[0]) * halfWidth,
        -(clipY[0] - ndcY * w[0]) * halfHeight,
        (clipX[1] - ndcX * w[1]) * halfWidth,
        -(clipY[1] - ndcY * w[1]) * halfHeight,
      ];
    },
    project(x, y) {
      const scale = 1 / (w[0] * x + w[1] * y + w[2]);
      return {
        x: ((clipX[0] * x + clipX[1] * y + clipX[2]) * scale + 1) * viewport.width * 0.5,
        y: (1 - (clipY[0] * x + clipY[1] * y + clipY[2]) * scale) * viewport.height * 0.5,
      };
    },
  };
}

/** Clips to the ground: a GPU cuts it at the far plane, on whole pixels. */
export function clipToGround(
  context: TileContext,
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
  devicePixelRatio: number,
) {
  const farY = farPlaneScreenY(renderCamera, viewport);
  if (farY === null) return;
  const top = Math.round(farY * devicePixelRatio) / devicePixelRatio;
  context.beginPath();
  context.rect(0, top, viewport.width, viewport.height - top);
  context.clip();
}

/** Clips to a convex piece of the ground, reaching over its neighbours' antialiased edges. */
export function clipToPiece(
  context: TileContext,
  points: readonly CanvasRasterScreenPoint[],
  devicePixelRatio: number,
) {
  clipTo(context, expandConvexPolygon(points, SEAM_OVERLAP / devicePixelRatio));
}

export function drawCanvasRasterTile(
  context: TileContext,
  image: CanvasImageSource & { height: number; width: number },
  placement: RasterSquare,
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
  devicePixelRatio: number,
  subdivisions: number,
  /**
   * For a translucent image on a canvas of its own: pieces and tiles overlap at their edges, and
   * there each replaces what it covers instead of adding to it.
   */
  replace = false,
): boolean {
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) return false;

  const corners = projectAffineTile(placement, renderCamera, viewport);
  if (corners) {
    return drawAffineRasterTile(
      context,
      image,
      corners.topLeft,
      corners.topRight,
      corners.bottomLeft,
      devicePixelRatio,
      replace,
    );
  }

  const triangles = buildCanvasRasterTriangles(
    image.width,
    image.height,
    placement,
    renderCamera,
    viewport,
    subdivisions,
  );
  if (triangles.length === 0) return false;
  const source = clampedTile(image);
  let drawn = false;
  context.save();
  if (replace) context.globalCompositeOperation = "copy";
  clipToGround(context, renderCamera, viewport, devicePixelRatio);
  for (const triangle of triangles) {
    drawn = drawRasterTriangle(context, source, triangle, devicePixelRatio) || drawn;
  }
  context.restore();
  return drawn;
}

/**
 * The screen height (CSS px) of the line where the camera's far plane meets the map plane, or
 * `null` when it is not in view. The camera never rolls, so the line is horizontal.
 */
export function farPlaneScreenY(
  renderCamera: MapsRasterRenderCamera,
  viewport: CanvasViewport,
): number | null {
  const m = renderCamera.viewProjection;
  // clip z = clip w on the plane: a x + b y + c = 0. Its point nearest the origin is enough.
  const a = m[2] - m[3];
  const b = m[6] - m[7];
  const c = m[14] - m[15];
  const squared = a * a + b * b;
  if (!Number.isFinite(squared) || squared <= 1e-18) return null;
  const point = projectRasterLocalPoint(
    renderCamera,
    viewport,
    (-a * c) / squared,
    (-b * c) / squared,
    true,
  );
  return point && point.y > 0 && point.y < viewport.height ? point.y : null;
}

/** Texels of repeated edge around a clamped tile: enough for the overlap of a minified tile. */
const CLAMP_TEXELS = 4;
/** How far a piece reaches over its neighbours, in device px: past the antialiased edge. */
const SEAM_OVERLAP = 0.75;

type ClampedTile = { image: CanvasImageSource; offset: number };
const clampedTiles = new WeakMap<object, ClampedTile>();

/**
 * The tile with its edge texels repeated outwards, as a GPU sampler clamps them. Pieces drawn
 * from it can overlap instead of blending two antialiased edges with what lies below, which
 * shows every tile and triangle edge as a hairline.
 */
function clampedTile(
  image: CanvasImageSource & { height: number; width: number },
): ClampedTile {
  const known = clampedTiles.get(image);
  if (known) return known;
  const { height, width } = image;
  const pad = CLAMP_TEXELS;
  const context =
    typeof OffscreenCanvas === "undefined"
      ? null
      : new OffscreenCanvas(width + 2 * pad, height + 2 * pad).getContext("2d");
  let tile: ClampedTile = { image, offset: 0 };
  if (context) {
    const columns = [
      [0, 1, 0, pad],
      [0, width, pad, width],
      [width - 1, 1, pad + width, pad],
    ] as const;
    const rows = [
      [0, 1, 0, pad],
      [0, height, pad, height],
      [height - 1, 1, pad + height, pad],
    ] as const;
    for (const [sourceX, sourceWidth, x, w] of columns) {
      for (const [sourceY, sourceHeight, y, h] of rows) {
        context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, x, y, w, h);
      }
    }
    tile = { image: context.canvas, offset: -pad };
  }
  clampedTiles.set(image, tile);
  return tile;
}

/**
 * The convex polygon with every edge moved outwards by `distance`. A corner moves at most four
 * times as far, so slivers near the horizon do not grow spikes.
 */
export function expandConvexPolygon(
  points: readonly CanvasRasterScreenPoint[],
  distance: number,
): CanvasRasterScreenPoint[] {
  const area = points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length]!;
    return sum + point.x * next.y - next.x * point.y;
  }, 0);
  const outward = area >= 0 ? 1 : -1;
  const normal = (from: CanvasRasterScreenPoint, to: CanvasRasterScreenPoint) => {
    const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    return {
      x: (outward * (to.y - from.y)) / length,
      y: (-outward * (to.x - from.x)) / length,
    };
  };
  return points.map((point, index) => {
    const before = normal(points[(index + points.length - 1) % points.length]!, point);
    const after = normal(point, points[(index + 1) % points.length]!);
    // The mitre of two unit normals; its length is distance / cos(half the turn).
    const sum = { x: before.x + after.x, y: before.y + after.y };
    const length = Math.max(Math.hypot(sum.x, sum.y), 1e-9);
    const scale = distance * Math.min(2 / length ** 2, 4 / length);
    return { x: point.x + sum.x * scale, y: point.y + sum.y * scale };
  });
}

function clipTo(context: TileContext, points: readonly CanvasRasterScreenPoint[]) {
  context.beginPath();
  points.forEach((point, index) => {
    if (index === 0) context.moveTo(point.x, point.y);
    else context.lineTo(point.x, point.y);
  });
  context.closePath();
  context.clip();
}

function isAffineQuad(
  topLeft: CanvasRasterScreenPoint,
  topRight: CanvasRasterScreenPoint,
  bottomLeft: CanvasRasterScreenPoint,
  bottomRight: CanvasRasterScreenPoint,
) {
  const expectedX = topRight.x + bottomLeft.x - topLeft.x;
  const expectedY = topRight.y + bottomLeft.y - topLeft.y;
  const scale = Math.max(
    1,
    Math.abs(topLeft.x),
    Math.abs(topLeft.y),
    Math.abs(topRight.x),
    Math.abs(topRight.y),
    Math.abs(bottomLeft.x),
    Math.abs(bottomLeft.y),
    Math.abs(bottomRight.x),
    Math.abs(bottomRight.y),
  );
  const tolerance = AFFINE_QUAD_EPSILON * scale;
  return Math.abs(bottomRight.x - expectedX) <= tolerance && Math.abs(bottomRight.y - expectedY) <= tolerance;
}

function drawAffineRasterTile(
  context: TileContext,
  image: CanvasImageSource & { height: number; width: number },
  topLeft: CanvasRasterScreenPoint,
  topRight: CanvasRasterScreenPoint,
  bottomLeft: CanvasRasterScreenPoint,
  devicePixelRatio: number,
  replace: boolean,
) {
  if (image.width <= 0 || image.height <= 0) return false;

  const a = (topRight.x - topLeft.x) / image.width;
  const b = (topRight.y - topLeft.y) / image.width;
  const c = (bottomLeft.x - topLeft.x) / image.height;
  const d = (bottomLeft.y - topLeft.y) / image.height;
  if (![a, b, c, d, topLeft.x, topLeft.y].every(Number.isFinite)) return false;

  // A turned tile's edges are antialiased across pixels; north-up ones follow the pixel grid.
  const overlaps = replace || Math.abs(b) > 1e-9 || Math.abs(c) > 1e-9;
  const source = overlaps ? clampedTile(image) : { image, offset: 0 };
  context.save();
  if (replace) context.globalCompositeOperation = "copy";
  if (overlaps) {
    const bottomRight = {
      x: topRight.x + bottomLeft.x - topLeft.x,
      y: topRight.y + bottomLeft.y - topLeft.y,
    };
    clipToPiece(context, [topLeft, topRight, bottomRight, bottomLeft], devicePixelRatio);
  }
  context.setTransform(
    devicePixelRatio * a,
    devicePixelRatio * b,
    devicePixelRatio * c,
    devicePixelRatio * d,
    devicePixelRatio * topLeft.x,
    devicePixelRatio * topLeft.y,
  );
  context.drawImage(source.image, source.offset, source.offset);
  context.restore();
  return true;
}

function drawRasterTriangle(
  context: TileContext,
  source: ClampedTile,
  triangle: CanvasRasterTriangle,
  devicePixelRatio: number,
) {
  const transform = triangleTransform(triangle);
  if (!transform) return false;

  context.save();
  clipToPiece(context, triangle, devicePixelRatio);
  context.setTransform(
    devicePixelRatio * transform.a,
    devicePixelRatio * transform.b,
    devicePixelRatio * transform.c,
    devicePixelRatio * transform.d,
    devicePixelRatio * transform.e,
    devicePixelRatio * transform.f,
  );
  context.drawImage(source.image, source.offset, source.offset);
  context.restore();
  return true;
}

function triangleTransform(triangle: CanvasRasterTriangle) {
  const [first, second, third] = triangle;
  const determinant =
    first.sourceX * (second.sourceY - third.sourceY) +
    second.sourceX * (third.sourceY - first.sourceY) +
    third.sourceX * (first.sourceY - second.sourceY);
  if (!Number.isFinite(determinant) || Math.abs(determinant) <= HOMOGENEOUS_EPSILON) {
    return null;
  }

  const a =
    (first.x * (second.sourceY - third.sourceY) +
      second.x * (third.sourceY - first.sourceY) +
      third.x * (first.sourceY - second.sourceY)) /
    determinant;
  const c =
    (first.x * (third.sourceX - second.sourceX) +
      second.x * (first.sourceX - third.sourceX) +
      third.x * (second.sourceX - first.sourceX)) /
    determinant;
  const e =
    (first.x * (second.sourceX * third.sourceY - third.sourceX * second.sourceY) +
      second.x * (third.sourceX * first.sourceY - first.sourceX * third.sourceY) +
      third.x * (first.sourceX * second.sourceY - second.sourceX * first.sourceY)) /
    determinant;
  const b =
    (first.y * (second.sourceY - third.sourceY) +
      second.y * (third.sourceY - first.sourceY) +
      third.y * (first.sourceY - second.sourceY)) /
    determinant;
  const d =
    (first.y * (third.sourceX - second.sourceX) +
      second.y * (first.sourceX - third.sourceX) +
      third.y * (second.sourceX - first.sourceX)) /
    determinant;
  const f =
    (first.y * (second.sourceX * third.sourceY - third.sourceX * second.sourceY) +
      second.y * (third.sourceX * first.sourceY - first.sourceX * third.sourceY) +
      third.y * (first.sourceX * second.sourceY - second.sourceX * first.sourceY)) /
    determinant;

  return [a, b, c, d, e, f].every(Number.isFinite) ? { a, b, c, d, e, f } : null;
}
