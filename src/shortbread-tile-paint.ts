// Canvas2D painting of the Tileset basemap, from the same decoded tiles and class styles as the
// WebGPU backend (`vector_basemap.wgsl`): fills in paint order, then building outlines, then
// linework in protobuf order, with widths in CSS px on the map plane, clipped to the tile.
import type { CanvasRasterScreenPoint, TileProjection } from "./canvas-raster-projective";
import { clipToGround, clipToPiece, projectTile } from "./canvas-raster-projective";
import type { MapsRasterRenderCamera, MapsRasterTilePlacement } from "./flat-runtime-wasm";
import { POLYGON_PAINT_ORDER } from "./shortbread-style";
import type { ShortbreadTilePixels, TilePixel } from "./shortbread-tile-pixels";
import type { MapsVectorBasemapStyle } from "./maps-tileset-style";
import { resolveTilesetClassStyle } from "./maps-tileset-style";
import type { MapsVectorBasemapStyleClass } from "./vector-basemap";

/** Decoded tile coordinates run over this many units, and Maps tiles over as many CSS px. */
const SIZE = 512;
const BACKGROUND = "#f9f4ee";

type Shape = { closed: boolean; points: readonly TilePixel[] };
type PaintRun = { path?: Path2D; shapes: Shape[]; styleClass: MapsVectorBasemapStyleClass };
type PaintPlan = { fills: PaintRun[]; lines: PaintRun[]; vertices: number };
type PaintContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const plans = new WeakMap<ShortbreadTilePixels, PaintPlan>();

/**
 * The tile's geometry as one run per stretch of consecutive same-class features: a frame paints
 * a few paths, and no feature moves past one of another class.
 */
function paintPlan(tile: ShortbreadTilePixels): PaintPlan {
  const known = plans.get(tile);
  if (known) return known;
  const fills: PaintRun[] = [];
  const outlines: PaintRun[] = [];
  const lines: PaintRun[] = [];
  const append = (runs: PaintRun[], styleClass: MapsVectorBasemapStyleClass) => {
    const last = runs.at(-1);
    if (last?.styleClass === styleClass) return last.shapes;
    const shapes: Shape[] = [];
    runs.push({ shapes, styleClass });
    return shapes;
  };
  for (const kind of POLYGON_PAINT_ORDER) {
    for (const polygon of tile.polygons) {
      if (polygon.kind !== kind) continue;
      const fill = append(fills, polygonClass(kind, polygon.sourceKind));
      polygon.rings.forEach((ring, index) => {
        addRing(fill, ring, index === 0);
        if (kind === "building") addOutline(append(outlines, "building-outline"), ring);
      });
    }
  }
  for (const line of tile.lines) {
    if (line.coordinates.length === 0) continue;
    append(lines, line.kind === "water" ? "water-line" : line.kind).push({
      closed: false,
      points: line.coordinates,
    });
  }
  const count = (paths: readonly (readonly TilePixel[])[]) =>
    paths.reduce((sum, path) => sum + path.length, 0);
  const vertices =
    count(tile.lines.map((line) => line.coordinates)) +
    tile.polygons.reduce((sum, polygon) => sum + count(polygon.rings), 0);
  const plan = { fills, lines: [...outlines, ...lines], vertices };
  plans.set(tile, plan);
  return plan;
}

function polygonClass(
  kind: ShortbreadTilePixels["polygons"][number]["kind"],
  sourceKind: string | null,
): MapsVectorBasemapStyleClass {
  if (kind === "land" && sourceKind === "forest") return "land-forest";
  if (kind === "water" && sourceKind === "glacier") return "water-glacier";
  return kind;
}

/**
 * Exterior rings wind one way and holes the other, so a nonzero fill of many polygons at once
 * keeps every hole and unites overlaps.
 */
function addRing(shapes: Shape[], ring: readonly TilePixel[], exterior: boolean) {
  if (ring.length < 3) return;
  let area = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const point = ring[index]!;
    const next = ring[(index + 1) % ring.length]!;
    area += point.x * next.y - next.x * point.y;
  }
  const points = overlapEdges(ring);
  shapes.push({ closed: true, points: area >= 0 === exterior ? points : points.reverse() });
}

/** How far a polygon that a tile cut reaches past the edge, in tile units: beyond every clip. */
const EDGE_OVERLAP = 4;

/**
 * Carries a ring over each tile edge it lies on. A turned or pitched edge is antialiased, and
 * two neighbours that both end on it would let the background through as a hairline.
 */
function overlapEdges(ring: readonly TilePixel[]): TilePixel[] {
  const outside = (value: number) =>
    value <= 0 ? value - EDGE_OVERLAP : value >= SIZE ? value + EDGE_OVERLAP : value;
  const carry = ({ x, y }: TilePixel) => ({ x: outside(x), y: outside(y) });
  return ring.flatMap((point, index) => {
    const next = ring[(index + 1) % ring.length]!;
    return onSameTileEdge(point, next) ? [point, carry(point), carry(next)] : [point];
  });
}

const onSameTileEdge = (a: TilePixel, b: TilePixel) =>
  (a.x === b.x && (a.x === 0 || a.x === SIZE)) || (a.y === b.y && (a.y === 0 || a.y === SIZE));

/** A ring's outline without the edges a tile cut makes: the polygon continues next door. */
function addOutline(shapes: Shape[], ring: readonly TilePixel[]) {
  let points: TilePixel[] | null = null;
  for (let index = 0; index < ring.length; index += 1) {
    const point = ring[index]!;
    const next = ring[(index + 1) % ring.length]!;
    if (onSameTileEdge(point, next)) {
      points = null;
      continue;
    }
    if (!points) {
      points = [point];
      shapes.push({ closed: false, points });
    }
    points.push(next);
  }
}

type PathTarget = Pick<Path2D, "closePath" | "lineTo" | "moveTo">;

function trace(path: PathTarget, { closed, points }: Shape) {
  points.forEach((point, index) => {
    if (index === 0) path.moveTo(point.x, point.y);
    else path.lineTo(point.x, point.y);
  });
  if (closed) path.closePath();
}

function runPath(run: PaintRun) {
  if (!run.path) {
    run.path = new Path2D();
    for (const shape of run.shapes) trace(run.path, shape);
  }
  return run.path;
}

/**
 * Vertices a frame may stroke and fill while the camera moves: about 7 ms in software-rendered
 * Chromium, where copying the same tiles' bitmaps takes 5 ms whatever they hold. Under pitch,
 * where bitmaps are warped, the two break even at about half as many.
 */
const MOTION_VERTEX_BUDGET = 60_000;
const PITCHED_MOTION_VERTEX_BUDGET = 30_000;

/**
 * Whether these tiles are too detailed to draw as geometry in every frame of a moving camera.
 * Their bitmaps stand in until it rests, with lines scaled by at most the zoom fraction.
 */
export function needsShortbreadBitmaps(
  tiles: readonly ShortbreadTilePixels[],
  pitched: boolean,
): boolean {
  const budget = pitched ? PITCHED_MOTION_VERTEX_BUDGET : MOTION_VERTEX_BUDGET;
  let vertices = 0;
  for (const tile of tiles) {
    vertices += paintPlan(tile).vertices;
    if (vertices > budget) return true;
  }
  return false;
}

/** How a run reaches the canvas, in the current fill or stroke color. Widths are in CSS px. */
type RunPainter = { fill(run: PaintRun): void; stroke(run: PaintRun, width: number): void };

function paint(
  context: PaintContext,
  tile: ShortbreadTilePixels,
  painter: RunPainter,
  overrides?: MapsVectorBasemapStyle,
) {
  const { fills, lines } = paintPlan(tile);
  for (const run of fills) {
    const { color, opacity = 1 } = resolveTilesetClassStyle(run.styleClass, overrides);
    if (opacity <= 0) continue;
    context.fillStyle = color;
    context.globalAlpha = opacity;
    painter.fill(run);
  }
  for (const run of lines) {
    const { color, opacity = 1, width = 0 } = resolveTilesetClassStyle(run.styleClass, overrides);
    if (opacity <= 0 || width <= 0) continue;
    context.fillStyle = color;
    context.strokeStyle = color;
    context.globalAlpha = opacity;
    painter.stroke(run, width);
  }
}

/** Paints in tile units; `unitsPerPx` keeps line widths in CSS px. */
function paintFlat(
  context: PaintContext,
  tile: ShortbreadTilePixels,
  unitsPerPx: number,
  overrides?: MapsVectorBasemapStyle,
) {
  context.fillStyle = BACKGROUND;
  context.globalAlpha = 1;
  context.fillRect(0, 0, SIZE, SIZE);
  context.lineCap = "round";
  context.lineJoin = "round";
  const painter: RunPainter = {
    fill: (run) => context.fill(runPath(run)),
    stroke(run, width) {
      context.lineWidth = width * unitsPerPx;
      context.stroke(runPath(run));
    },
  };
  paint(context, tile, painter, overrides);
}

/**
 * The tile as a bitmap, for a moving camera over dense tiles and for a fading tile (which needs
 * one opacity over the whole tile). Widths are right at the tile's own zoom.
 */
export function paintShortbreadTile(
  tile: ShortbreadTilePixels,
  overrides?: MapsVectorBasemapStyle,
): ImageBitmap {
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Shortbread tile Canvas context is unavailable.");
  }
  paintFlat(context, tile, 1, overrides);
  return canvas.transferToImageBitmap();
}

/**
 * Draws the tile's geometry straight into the frame under a camera without pitch, so lines
 * keep their CSS px width and stay sharp at every zoom. Corners are in CSS px.
 */
export function drawShortbreadTile(
  context: CanvasRenderingContext2D,
  tile: ShortbreadTilePixels,
  corners: {
    bottomLeft: CanvasRasterScreenPoint;
    topLeft: CanvasRasterScreenPoint;
    topRight: CanvasRasterScreenPoint;
  },
  devicePixelRatio: number,
  overrides?: MapsVectorBasemapStyle,
): boolean {
  const { bottomLeft, topLeft, topRight } = corners;
  const a = (topRight.x - topLeft.x) / SIZE;
  const b = (topRight.y - topLeft.y) / SIZE;
  const c = (bottomLeft.x - topLeft.x) / SIZE;
  const d = (bottomLeft.y - topLeft.y) / SIZE;
  const scale = Math.hypot(a, b);
  if (![a, b, c, d, topLeft.x, topLeft.y].every(Number.isFinite) || scale <= 0) return false;

  context.save();
  context.beginPath();
  if (Math.abs(b) < 1e-9 && Math.abs(c) < 1e-9) {
    // Neighbours share whole device pixels: no seam and no pixel painted twice.
    const snap = (value: number) => Math.round(value * devicePixelRatio) / devicePixelRatio;
    const x = snap(topLeft.x);
    const y = snap(topLeft.y);
    context.rect(x, y, snap(topRight.x) - x, snap(bottomLeft.y) - y);
    context.clip();
  }
  context.setTransform(
    devicePixelRatio * a,
    devicePixelRatio * b,
    devicePixelRatio * c,
    devicePixelRatio * d,
    devicePixelRatio * topLeft.x,
    devicePixelRatio * topLeft.y,
  );
  if (Math.abs(b) >= 1e-9 || Math.abs(c) >= 1e-9) {
    // A turned edge is antialiased: overlap by half a pixel instead of showing the base.
    const overlap = 0.5 / (scale * devicePixelRatio);
    context.rect(-overlap, -overlap, SIZE + 2 * overlap, SIZE + 2 * overlap);
    context.clip();
  }
  paintFlat(context, tile, 1 / scale, overrides);
  context.restore();
  return true;
}

/**
 * Draws the tile's geometry into the frame of a pitched camera. Line widths are CSS px on the
 * map plane.
 */
export function drawPitchedShortbreadTile(
  context: CanvasRenderingContext2D,
  tile: ShortbreadTilePixels,
  placement: MapsRasterTilePlacement,
  renderCamera: MapsRasterRenderCamera,
  viewport: { height: number; width: number },
  devicePixelRatio: number,
  overrides?: MapsVectorBasemapStyle,
): boolean {
  const projection = projectTile(placement, renderCamera, viewport, SIZE);
  const [ground] = projection?.clip(TILE_CORNERS, true) ?? [];
  if (!projection || !ground) return false;

  context.save();
  clipToGround(context, renderCamera, viewport, devicePixelRatio);
  clipToPiece(
    context,
    ground.map(({ x, y }) => projection.project(x, y)),
    devicePixelRatio,
  );
  // The background ends on the edge; the tile's polygons reach over it.
  context.fillStyle = BACKGROUND;
  context.globalAlpha = 1;
  context.beginPath();
  traceProjected(context, projection, ground);
  context.fill();
  context.lineCap = "round";
  context.lineJoin = "round";
  const painter: RunPainter = {
    fill({ shapes }) {
      context.beginPath();
      for (const { closed, points } of shapes) {
        for (const piece of projection.clip(points, closed)) {
          traceProjected(context, projection, piece);
        }
      }
      context.fill();
    },
    stroke({ shapes }, width) {
      strokeProjected(
        context,
        projection,
        shapes.flatMap(({ closed, points }) => projection.clip(points, closed)),
        width * (SIZE / placement.localSize),
        devicePixelRatio,
      );
    },
  };
  paint(context, tile, painter, overrides);
  context.restore();
  return true;
}

const TILE_CORNERS: readonly TilePixel[] = [
  { x: 0, y: 0 },
  { x: SIZE, y: 0 },
  { x: SIZE, y: SIZE },
  { x: 0, y: SIZE },
];

function traceProjected(
  path: PathTarget,
  { project }: TileProjection,
  points: readonly TilePixel[],
) {
  points.forEach(({ x, y }, index) => {
    const point = project(x, y);
    if (index === 0) path.moveTo(point.x, point.y);
    else path.lineTo(point.x, point.y);
  });
  path.closePath();
}

/** Cells per tile edge: across one, the scale of the ground changes by a few percent. */
const STROKE_CELLS = 4;
const CELL = SIZE / STROKE_CELLS;

/**
 * Strokes lines of `width` tile units on the ground. Every point is projected exactly; the width
 * follows the ground's linear map around each cell of the tile, so that the browser's own stroke
 * draws it. One filled outline of the whole run costs seconds in dense tiles.
 */
function strokeProjected(
  context: CanvasRenderingContext2D,
  projection: TileProjection,
  lines: readonly (readonly TilePixel[])[],
  width: number,
  devicePixelRatio: number,
) {
  const cells = new Map<number, TilePixel[][]>();
  const cellAt = (value: number) =>
    Math.min(STROKE_CELLS - 1, Math.max(0, Math.floor(value / CELL)));
  for (const line of lines) {
    let current = -1;
    for (let index = 0; index + 1 < line.length; index += 1) {
      const from = line[index]!;
      const to = line[index + 1]!;
      const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / CELL) || 1;
      const at = (step: number) => ({
        x: from.x + ((to.x - from.x) * step) / steps,
        y: from.y + ((to.y - from.y) * step) / steps,
      });
      for (let step = 0; step < steps; step += 1) {
        const middle = at(step + 0.5);
        const cell = cellAt(middle.y) * STROKE_CELLS + cellAt(middle.x);
        let pieces = cells.get(cell);
        if (!pieces) cells.set(cell, (pieces = []));
        if (cell !== current) pieces.push([at(step)]);
        pieces.at(-1)!.push(at(step + 1));
        current = cell;
      }
    }
  }
  context.lineWidth = width;
  for (const [cell, pieces] of cells) {
    const linear =
      projection.linearAt(
        ((cell % STROKE_CELLS) + 0.5) * CELL,
        (Math.floor(cell / STROKE_CELLS) + 0.5) * CELL,
      ) ?? projection.linearAt(pieces[0]![0]!.x, pieces[0]![0]!.y);
    if (!linear) continue;
    const [a, b, c, d] = linear;
    const determinant = a * d - b * c;
    if (!(Math.abs(determinant) > 1e-12)) continue;
    const ratio = devicePixelRatio;
    if (width * ratio * Math.max(Math.hypot(a, b), Math.hypot(c, d)) <= 1) {
      fillThinLines(context, projection, pieces, linear, width / 2);
      continue;
    }
    context.setTransform(a * ratio, b * ratio, c * ratio, d * ratio, 0, 0);
    context.beginPath();
    for (const piece of pieces) {
      piece.forEach(({ x, y }, index) => {
        const point = projection.project(x, y);
        const localX = (d * point.x - c * point.y) / determinant;
        const localY = (a * point.y - b * point.x) / determinant;
        if (index === 0) context.moveTo(localX, localY);
        else context.lineTo(localX, localY);
      });
    }
    context.stroke();
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  }
}

/** Segments per fill: overlapping pieces of one path cost more than linearly. */
const THIN_LINE_BATCH = 64;

/**
 * Lines thinner than a device pixel as a filled strip per segment, too thin to show joins. A
 * browser strokes them as hairlines of the transform's average scale, which leaves lines across
 * the view too dark where the ground is foreshortened.
 */
function fillThinLines(
  context: CanvasRenderingContext2D,
  { project }: TileProjection,
  lines: readonly (readonly TilePixel[])[],
  [a, b, c, d]: readonly [number, number, number, number],
  halfWidth: number,
) {
  let count = 0;
  context.beginPath();
  for (const line of lines) {
    let from = line[0]!;
    let start = project(from.x, from.y);
    for (let index = 1; index < line.length; index += 1) {
      const to = line[index]!;
      const end = project(to.x, to.y);
      const scale = halfWidth / (Math.hypot(to.x - from.x, to.y - from.y) || 1);
      const sideX = (from.y - to.y) * scale;
      const sideY = (to.x - from.x) * scale;
      const x = a * sideX + c * sideY;
      const y = b * sideX + d * sideY;
      context.moveTo(start.x + x, start.y + y);
      context.lineTo(end.x + x, end.y + y);
      context.lineTo(end.x - x, end.y - y);
      context.lineTo(start.x - x, start.y - y);
      context.closePath();
      count += 1;
      if (count % THIN_LINE_BATCH === 0) {
        context.fill();
        context.beginPath();
      }
      from = to;
      start = end;
    }
  }
  context.fill();
}
