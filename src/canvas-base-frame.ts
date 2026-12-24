// One frame of the Canvas2D base-map fallback: background, sky, tiles, relief and fog.
import {
  alignRasterPlacement,
  drawCanvasRasterTile,
  projectAffineTile,
} from "./canvas-raster-projective";
import { drawCanvasFog, drawCanvasSky, premultipliedCssColor } from "./canvas-sky";
import type { MapsFlatRasterFrame } from "./flat-runtime-wasm";
import type { MapsVectorBasemapStyle } from "./maps-tileset-style";
import {
  drawPitchedShortbreadTile,
  drawShortbreadTile,
  needsShortbreadBitmaps,
} from "./shortbread-tile-paint";
import type { ShortbreadTilePixels } from "./shortbread-tile-pixels";

const CANVAS_PROJECTIVE_SUBDIVISIONS = 8;
const MAP_BACKGROUND = "#f9f4ee";

/** Returns the number of tiles drawn. */
export function drawCanvasFrame(
  canvas: HTMLCanvasElement,
  images: ReadonlyMap<string, ImageBitmap>,
  frame: MapsFlatRasterFrame,
  margin: number,
  viewportOnly: boolean,
  basemap: {
    style: MapsVectorBasemapStyle | undefined;
    tile(key: string): ShortbreadTilePixels | null;
  },
  drawRelief: (
    context: CanvasRenderingContext2D,
    devicePixelRatio: number,
    subdivisions: number,
  ) => void,
) {
  const context = canvas.getContext("2d");
  if (!context) return 0;

  const ratio = Math.max(1, window.devicePixelRatio || 1);
  // The render camera maps into the whole surface: the viewport grown by `margin`.
  const viewport = {
    height: frame.camera.height + 2 * margin,
    width: frame.camera.width + 2 * margin,
  };
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  // A translucent background must not accumulate over the previous frame.
  if (frame.background) context.clearRect(0, 0, viewport.width, viewport.height);
  context.fillStyle = frame.background ? premultipliedCssColor(frame.background) : MAP_BACKGROUND;
  context.fillRect(0, 0, viewport.width, viewport.height);
  if (frame.sky) drawCanvasSky(context, frame.sky, viewport.width, margin);

  const subdivisions = frame.camera.pitch === 0 ? 1 : CANVAS_PROJECTIVE_SUBDIVISIONS;
  let drawnTiles = 0;
  // The settled frame after a motion is not `viewportOnly` and draws every tile's geometry.
  const bitmapsOnly =
    viewportOnly &&
    needsShortbreadBitmaps(
      frame.placements.flatMap((placement) =>
        placement.visible === false ? [] : (basemap.tile(placement.tile.key) ?? []),
      ),
      frame.camera.pitch !== 0,
    );
  for (const placement of frame.placements) {
    // Margin-only tiles exist for translation; a viewport-only render skips them.
    if (viewportOnly && placement.visible === false) continue;
    const image = images.get(placement.tile.key);
    if (!image) continue;
    // A decoded basemap tile draws its geometry; a fading one uses its bitmap.
    const vectorTile =
      !bitmapsOnly && (placement.opacity ?? 1) === 1 ? basemap.tile(placement.tile.key) : null;
    const corners =
      vectorTile && frame.camera.pitch === 0
        ? projectAffineTile(placement, frame.renderCamera, viewport)
        : null;
    if (
      vectorTile &&
      (corners
        ? drawShortbreadTile(context, vectorTile, corners, ratio, basemap.style)
        : drawPitchedShortbreadTile(
            context,
            vectorTile,
            placement,
            frame.renderCamera,
            viewport,
            ratio,
            basemap.style,
          ))
    ) {
      drawnTiles += 1;
      continue;
    }
    context.globalAlpha = placement.opacity ?? 1;
    if (
      drawCanvasRasterTile(
        context,
        image,
        // As on WebGPU: only raster tiles, and only at rest, snap to the pixel grid.
        viewportOnly || basemap.tile(placement.tile.key)
          ? placement
          : alignRasterPlacement(placement, frame.renderCamera),
        frame.renderCamera,
        viewport,
        ratio,
        subdivisions,
      )
    ) {
      drawnTiles += 1;
    }
    context.globalAlpha = 1;
  }
  drawRelief(context, ratio, subdivisions);
  // Layers above the basemap have their own canvas on top, so the fog does not reach them.
  if (frame.fog) drawCanvasFog(context, frame.fog, viewport.width, margin);

  return drawnTiles;
}
