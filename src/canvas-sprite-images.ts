import type { CanvasMapPatternImage, CanvasMapPatterns } from "./canvas-map-renderer";

/** A decoded style sprite: its JSON index and straight-alpha RGBA sheet (#323). */
export type CanvasSpriteSheet = {
  height: number;
  json: string;
  rgba: Uint8Array;
  width: number;
};

/** A sprite's images by id; `null` for an image it lacks. */
export type CanvasMapPatternImages = (id: string) => CanvasMapPatternImage | null;

/** What the Map View gives Canvas patterns; the overlay adds the camera. */
export type CanvasMapPatternSource = Pick<CanvasMapPatterns, "images" | "linePieces">;

type SpriteIndexEntry = {
  height: number;
  pixelRatio?: number;
  sdf?: boolean;
  width: number;
  x: number;
  y: number;
};

function isIndexEntry(value: unknown): value is SpriteIndexEntry {
  const entry = value as Partial<SpriteIndexEntry> | null;
  return (
    typeof entry === "object" &&
    entry !== null &&
    [entry.x, entry.y, entry.width, entry.height].every(
      (field) => typeof field === "number" && Number.isFinite(field),
    )
  );
}

function createImageCanvas(width: number, height: number) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * The style images of a sprite for the Canvas fallback's `fill-pattern` and `line-pattern`
 * (#350), cut from its sheet on first use. An id the sprite lacks, or whose rectangle lies
 * outside the sheet, is `null`, as a missing image draws nothing in MapLibre.
 */
export function createCanvasSpriteImages(
  sheet: CanvasSpriteSheet,
): CanvasMapPatternImages {
  const index = JSON.parse(sheet.json) as Record<string, unknown>;
  const images = new Map<string, CanvasMapPatternImage | null>();
  return (id) => {
    const cached = images.get(id);
    if (cached !== undefined) return cached;
    const image = cutImage(sheet, index[id]);
    images.set(id, image);
    return image;
  };
}

function cutImage(sheet: CanvasSpriteSheet, entry: unknown): CanvasMapPatternImage | null {
  if (!isIndexEntry(entry)) return null;
  const { height, width, x, y } = entry;
  if (width <= 0 || height <= 0 || x < 0 || y < 0) return null;
  if (x + width > sheet.width || y + height > sheet.height) return null;
  const cut = (padding: number) => cutPixels(sheet, { height, width, x, y }, padding);
  const source = cut(0);
  if (!source) return null;
  let lineSource: CanvasImageSource | null = null;
  return {
    height,
    get lineSource() {
      return (lineSource ??= cut(1) ?? source);
    },
    pixelRatio: entry.pixelRatio ?? 1,
    sdf: entry.sdf === true,
    source,
    width,
  };
}

/** The image with `padding` texels around it that wrap, as MapLibre's atlas pads patterns. */
function cutPixels(
  sheet: CanvasSpriteSheet,
  { height, width, x, y }: { height: number; width: number; x: number; y: number },
  padding: number,
) {
  const outer = { height: height + 2 * padding, width: width + 2 * padding };
  const canvas = createImageCanvas(outer.width, outer.height);
  const context = canvas.getContext("2d") as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!context) return null;
  const pixels = new Uint8ClampedArray(outer.width * outer.height * 4);
  for (let row = 0; row < outer.height; row += 1) {
    const sourceRow = y + ((row - padding + height) % height);
    for (let column = 0; column < outer.width; column += 1) {
      const start = (sourceRow * sheet.width + x + ((column - padding + width) % width)) * 4;
      pixels.set(sheet.rgba.subarray(start, start + 4), (row * outer.width + column) * 4);
    }
  }
  context.putImageData(new ImageData(pixels, outer.width, outer.height), 0, 0);
  return canvas;
}
