// Geometry of the two base canvases: the margin they extend beyond the viewport, their backing
// stores, and the compositor translation that presents a retained frame during a pan.

/**
 * Default overscan of the base canvases beyond the viewport, CSS px per side. Pure pans
 * within it are presented by compositor translation of the retained frame.
 */
const DEFAULT_RENDER_MARGIN = 128;

export function normalizeRenderMargin(margin: number | undefined) {
  if (margin === undefined) return DEFAULT_RENDER_MARGIN;
  if (!Number.isFinite(margin) || margin < 0 || margin > 1024) {
    throw new Error("Maps renderMargin must be a finite CSS-pixel value in [0, 1024].");
  }
  return Math.round(margin);
}

export type MapsBaseSurface = ReturnType<typeof createMapsBaseSurface>;

/** Takes over the canvases' inline geometry until `restore`. */
export function createMapsBaseSurface(
  canvas: HTMLCanvasElement,
  fallbackCanvas: HTMLCanvasElement,
  margin: number,
) {
  const translation = { x: 0, y: 0 };
  const restore = applySurfaceGeometry([canvas, fallbackCanvas], margin);

  return {
    margin,
    restore,
    /** Presents the retained base frame shifted by (x, y) CSS px; compositor-only. */
    setTranslation(x: number, y: number) {
      if (translation.x === x && translation.y === y) return;
      translation.x = x;
      translation.y = y;
      const transform = x === 0 && y === 0 ? "" : `translate(${x}px, ${y}px)`;
      canvas.style.transform = transform;
      fallbackCanvas.style.transform = transform;
    },
    viewportSize() {
      const surface = getCanvasCssSize(canvas);
      return {
        height: Math.max(1, surface.height - 2 * margin),
        width: Math.max(1, surface.width - 2 * margin),
      };
    },
    /** The viewport point (CSS px) of a client point. */
    pointerPosition(clientX: number, clientY: number) {
      // The canvas box starts `margin` before the viewport and may be translated.
      const rect = canvas.getBoundingClientRect();
      return {
        x: clientX - rect.left + translation.x - margin,
        y: clientY - rect.top + translation.y - margin,
      };
    },
    /**
     * Sizes both backing stores to their CSS box. Assigning a canvas size clears it, so each
     * flag says whether that canvas lost its pixels.
     */
    resizeBackingStores() {
      return {
        base: resizeCanvasBackingStore(canvas),
        fallback: resizeCanvasBackingStore(fallbackCanvas),
      };
    },
  };
}

/**
 * Grows the base canvases by `margin` on every side (centered on the viewport) and
 * clips their parent. Returns a function restoring the previous inline styles.
 */
function applySurfaceGeometry(targets: HTMLCanvasElement[], margin: number) {
  if (margin === 0) return () => {};
  const properties = ["position", "left", "top", "right", "bottom", "width", "height"] as const;
  const restores: Array<() => void> = [];
  for (const target of targets) {
    const previous = properties.map((property) => target.style[property]);
    const previousTransform = target.style.transform;
    target.style.position = "absolute";
    target.style.left = `-${margin}px`;
    target.style.top = `-${margin}px`;
    target.style.right = "auto";
    target.style.bottom = "auto";
    target.style.width = `calc(100% + ${2 * margin}px)`;
    target.style.height = `calc(100% + ${2 * margin}px)`;
    restores.push(() => {
      properties.forEach((property, index) => {
        target.style[property] = previous[index]!;
      });
      target.style.transform = previousTransform;
    });
  }
  const parent = targets[0]?.parentElement;
  if (parent && getComputedStyle(parent).overflow === "visible") {
    const previousOverflow = parent.style.overflow;
    parent.style.overflow = "hidden";
    restores.push(() => {
      parent.style.overflow = previousOverflow;
    });
  }
  return () => {
    for (const restore of restores) restore();
  };
}

/** Sizes the backing store to the CSS box; returns whether it changed (and was cleared). */
function resizeCanvasBackingStore(canvas: HTMLCanvasElement) {
  const size = getCanvasCssSize(canvas);
  const ratio = Math.max(1, window.devicePixelRatio || 1);
  const width = Math.max(1, Math.round(size.width * ratio));
  const height = Math.max(1, Math.round(size.height * ratio));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

function getCanvasCssSize(canvas: HTMLCanvasElement) {
  const rect = canvas.getBoundingClientRect();
  return {
    height: Math.max(1, Math.round(rect.height || canvas.clientHeight || 1)),
    width: Math.max(1, Math.round(rect.width || canvas.clientWidth || 1)),
  };
}
