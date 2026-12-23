// Canvas2D painting of the Tileset basemap, from the same decoded tiles and class styles as the
// WebGPU backend (`vector_basemap.wgsl`): fills in paint order, then building outlines, then
// linework in protobuf order, with widths in CSS px on the map plane, clipped to the tile.
import type { CanvasRasterScreenPoint } from "./canvas-raster-projective";
import { POLYGON_PAINT_ORDER } from "./shortbread-style";
import type { ShortbreadTilePixels, TilePixel } from "./shortbread-tile-pixels";
import type { MapsVectorBasemapStyle } from "./maps-tileset-style";
import { resolveTilesetClassStyle } from "./maps-tileset-style";
import type { MapsVectorBasemapStyleClass } from "./vector-basemap";

/** Decoded tile coordinates run over this many units, and Maps tiles over as many CSS px. */
const SIZE = 512;
const BACKGROUND = "#f9f4ee";

type PaintRun = { path: Path2D; styleClass: MapsVectorBasemapStyleClass };
type PaintPlan = { fills: PaintRun[]; lines: PaintRun[]; vertices: number };
type PaintContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const plans = new WeakMap<ShortbreadTilePixels, PaintPlan>();

/**
 * The tile's geometry as one path per run of consecutive same-class features: a frame paints a
 * few paths, and no feature moves past one of another class.
 */
function paintPlan(tile: ShortbreadTilePixels): PaintPlan {
  const known = plans.get(tile);
  if (known) return known;
  const fills: PaintRun[] = [];
  const outlines: PaintRun[] = [];
  const lines: PaintRun[] = [];
  const append = (runs: PaintRun[], styleClass: MapsVectorBasemapStyleClass) => {
    const last = runs.at(-1);
    if (last?.styleClass === styleClass) return last.path;
    const path = new Path2D();
    runs.push({ path, styleClass });
    return path;
  };
  for (const kind of POLYGON_PAINT_ORDER) {
    for (const polygon of tile.polygons) {
      if (polygon.kind !== kind) continue;
      const fill = append(fills, polygonClass(kind, polygon.sourceKind));
      polygon.rings.forEach((ring, index) => {
        traceRing(fill, ring, index === 0);
        if (kind === "building") traceOutline(append(outlines, "building-outline"), ring);
      });
    }
  }
  for (const line of tile.lines) {
    const [first, ...rest] = line.coordinates;
    if (!first) continue;
    const path = append(lines, line.kind === "water" ? "water-line" : line.kind);
    path.moveTo(first.x, first.y);
    for (const point of rest) path.lineTo(point.x, point.y);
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
function traceRing(path: Path2D, ring: readonly TilePixel[], exterior: boolean) {
  if (ring.length < 3) return;
  let area = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const point = ring[index]!;
    const next = ring[(index + 1) % ring.length]!;
    area += point.x * next.y - next.x * point.y;
  }
  const points = area >= 0 === exterior ? ring : [...ring].reverse();
  path.moveTo(points[0]!.x, points[0]!.y);
  for (let index = 1; index < points.length; index += 1) {
    path.lineTo(points[index]!.x, points[index]!.y);
  }
  path.closePath();
}

/** A ring's outline without the edges a tile cut makes: the polygon continues next door. */
function traceOutline(path: Path2D, ring: readonly TilePixel[]) {
  const onSameTileEdge = (a: TilePixel, b: TilePixel) =>
    (a.x === b.x && (a.x === 0 || a.x === SIZE)) || (a.y === b.y && (a.y === 0 || a.y === SIZE));
  let drawing = false;
  for (let index = 0; index < ring.length; index += 1) {
    const point = ring[index]!;
    const next = ring[(index + 1) % ring.length]!;
    if (onSameTileEdge(point, next)) {
      drawing = false;
      continue;
    }
    if (!drawing) path.moveTo(point.x, point.y);
    path.lineTo(next.x, next.y);
    drawing = true;
  }
}

/**
 * Vertices a frame may stroke and fill while the camera moves: about 7 ms in software-rendered
 * Chromium, where copying the same tiles' bitmaps takes 5 ms whatever they hold.
 */
const MOTION_VERTEX_BUDGET = 60_000;

/**
 * Whether these tiles are too detailed to draw as geometry in every frame of a moving camera.
 * Their bitmaps stand in until it rests, with lines scaled by at most the zoom fraction.
 */
export function needsShortbreadBitmaps(tiles: readonly ShortbreadTilePixels[]): boolean {
  let vertices = 0;
  for (const tile of tiles) {
    vertices += paintPlan(tile).vertices;
    if (vertices > MOTION_VERTEX_BUDGET) return true;
  }
  return false;
}

/** Paints in tile units; `unitsPerPx` keeps line widths in CSS px. */
function paint(
  context: PaintContext,
  tile: ShortbreadTilePixels,
  unitsPerPx: number,
  overrides?: MapsVectorBasemapStyle,
) {
  const { fills, lines } = paintPlan(tile);
  context.fillStyle = BACKGROUND;
  context.globalAlpha = 1;
  context.fillRect(0, 0, SIZE, SIZE);
  for (const { path, styleClass } of fills) {
    const { color, opacity = 1 } = resolveTilesetClassStyle(styleClass, overrides);
    if (opacity <= 0) continue;
    context.fillStyle = color;
    context.globalAlpha = opacity;
    context.fill(path);
  }
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const { path, styleClass } of lines) {
    const { color, opacity = 1, width = 0 } = resolveTilesetClassStyle(styleClass, overrides);
    if (opacity <= 0 || width <= 0) continue;
    context.strokeStyle = color;
    context.globalAlpha = opacity;
    context.lineWidth = width * unitsPerPx;
    context.stroke(path);
  }
}

/**
 * The tile as a bitmap, for a pitched camera (which warps it) and for a fading tile (which
 * needs one opacity over the whole tile). Widths are right at the tile's own zoom.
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
  paint(context, tile, 1, overrides);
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
  paint(context, tile, 1 / scale, overrides);
  context.restore();
  return true;
}
