// Browser I/O of the map's image resources: raster and raster-dem tiles and style sprites.
import type { MapsRasterTileId } from "./flat-runtime-wasm";

const RASTER_TILE_ACCEPT = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

export async function loadRasterTile(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: {
      Accept: RASTER_TILE_ACCEPT,
    },
    signal,
  });
  if (!response.ok) {
    throw new Error(`raster tile request failed with HTTP ${response.status}: ${url}`);
  }

  return createImageBitmap(await response.blob());
}

/**
 * A `raster-dem` tile's pixels as MapLibre's `RasterDEMTileSource` reads them: decoded without
 * color-space conversion or premultiplication, then read back through a 2D canvas.
 */
export async function loadDemTile(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { Accept: RASTER_TILE_ACCEPT }, signal });
  if (!response.ok) {
    throw new Error(`raster-dem tile request failed with HTTP ${response.status}: ${url}`);
  }
  const image = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  try {
    if (image.width !== image.height) throw new Error(`raster-dem tile is not square: ${url}`);
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("raster-dem: no 2D canvas to read the tile");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    return {
      rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      size: image.width,
    };
  } finally {
    image.close();
  }
}

/**
 * MapLibre's `loadSprite` for one sprite URL: `<url>@2x` on high-density screens, its `.json`
 * index and its `.png` sheet read back as straight-alpha RGBA through a 2D canvas, as
 * MapLibre reads sprite pixels.
 */
export async function fetchMapsSprite(url: string) {
  const format = (globalThis.devicePixelRatio || 1) > 1 ? "@2x" : "";
  const resource = (extension: string) => {
    const parsed = new URL(url, globalThis.location?.href);
    parsed.pathname += `${format}${extension}`;
    return parsed.toString();
  };
  const [index, sheet] = await Promise.all([fetch(resource(".json")), fetch(resource(".png"))]);
  if (!index.ok) throw new Error(`sprite ${resource(".json")}: HTTP ${index.status}`);
  if (!sheet.ok) throw new Error(`sprite ${resource(".png")}: HTTP ${sheet.status}`);
  const json = await index.text();
  const bitmap = await createImageBitmap(await sheet.blob());
  try {
    const { height, width } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d", {
      willReadFrequently: true,
    });
    if (!context) throw new Error("sprite: no 2D canvas to read the sheet");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    return {
      height,
      json,
      rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      width,
    };
  } finally {
    bitmap.close();
  }
}

export function buildRasterTileUrl(url: string, tile: MapsRasterTileId) {
  return url
    .replaceAll("{z}", String(tile.z))
    .replaceAll("{x}", String(tile.x))
    .replaceAll("{y}", String(tile.y))
    .replaceAll("{s}", "a");
}
