// Pointer, wheel and context-menu input of the base canvas, turned into camera commands.
import { createMapsPointerGesture } from "./canvas-flat-gesture";
import { createMapsPanVelocityTracker } from "./canvas-flat-inertia";
import type { MapsFlatRasterRuntime } from "./flat-runtime-wasm";
import type { MapsBaseSurface } from "./maps-base-surface";
import type { MapsCameraMotion } from "./maps-camera-motion";
import type { MapsTerrainGesture } from "./maps-terrain-gesture";

/** Degrees of bearing per CSS pixel of horizontal mouse-rotate drag (MapLibre-compatible). */
const MOUSE_ROTATE_DEGREES_PER_PX = 0.8;
/** Pointer travel before a right-drag counts as rotation instead of a context-menu click. */
const MOUSE_ROTATE_CLICK_TOLERANCE_PX = 3;
/** A contextmenu arriving this soon after a rotate drag belongs to that drag (Windows order). */
const CONTEXT_MENU_AFTER_ROTATE_MS = 250;

/** Keyboard steps of a focused Map View (MapLibre-compatible). */
const KEYBOARD_PAN_PX = 100;
const KEYBOARD_ROTATE_DEGREES = 15;

type ScreenPoint = { x: number; y: number };

type MouseRotation = {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  moved: boolean;
  /** Linux/macOS fire contextmenu on press; deliver it on release unless rotated (client px). */
  pendingContextMenu: ScreenPoint | null;
};

/** Listens on `canvas` until `dispose`. */
export function createMapsCameraInput({
  canRotate,
  canvas,
  maxZoom,
  motion,
  onContextMenu,
  onError,
  presenting,
  runtime: activeRuntime,
  surface,
  terrainGesture,
}: {
  canRotate: boolean;
  canvas: HTMLCanvasElement;
  maxZoom(): number;
  motion: MapsCameraMotion;
  /** A context menu at a client point that is not part of a rotate drag. */
  onContextMenu(client: ScreenPoint): void;
  onError(error: unknown): void;
  /** Whether frames are drawn: the camera may be loaded before its renderer is. */
  presenting(): boolean;
  runtime(): MapsFlatRasterRuntime | null;
  surface: MapsBaseSurface;
  terrainGesture: MapsTerrainGesture;
}) {
  const gesture = createMapsPointerGesture();
  const velocityTracker = createMapsPanVelocityTracker();
  const pointerTimes = new Map<number, number>();
  let mouseRotation: MouseRotation | null = null;
  let lastRotationEnd: { moved: boolean; time: number } | null = null;

  function handleWheel(event: WheelEvent) {
    event.preventDefault();
    motion.interrupt();
    velocityTracker.clear();
    if (!activeRuntime() || !presenting()) return;
    const position = surface.pointerPosition(event.clientX, event.clientY);
    motion.wheel({
      deltaMode: event.deltaMode,
      deltaY: event.deltaY,
      shiftKey: event.shiftKey,
      x: position.x,
      y: position.y,
    });
  }

  function handleContextMenu(event: MouseEvent) {
    event.preventDefault();
    motion.interrupt();
    const client = { x: event.clientX, y: event.clientY };
    if (mouseRotation) {
      mouseRotation.pendingContextMenu = client;
      return;
    }
    if (
      lastRotationEnd?.moved &&
      performance.now() - lastRotationEnd.time <= CONTEXT_MENU_AFTER_ROTATE_MS
    ) {
      return;
    }
    onContextMenu(client);
  }

  function isMouseRotateStart(event: PointerEvent) {
    return (
      event.pointerType === "mouse" &&
      (event.button === 2 || (event.button === 0 && event.ctrlKey)) &&
      // Bounded cameras are north-up by contract (Rust rejects rotation there).
      canRotate
    );
  }

  function handlePointerDown(event: PointerEvent) {
    if (!activeRuntime()) return;
    if (isMouseRotateStart(event)) {
      if (mouseRotation || gesture.pointerCount() > 0) return;
      motion.interrupt();
      velocityTracker.clear();
      const position = surface.pointerPosition(event.clientX, event.clientY);
      mouseRotation = {
        pointerId: event.pointerId,
        startX: position.x,
        startY: position.y,
        lastX: position.x,
        moved: false,
        pendingContextMenu: null,
      };
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) return;
    motion.interrupt();
    motion.endTerrainGesture("pan");
    velocityTracker.clear();
    pointerTimes.set(event.pointerId, event.timeStamp);
    gesture.pointerDown(event.pointerId, surface.pointerPosition(event.clientX, event.clientY));
    canvas.setPointerCapture(event.pointerId);
  }

  function handleMouseRotateMove(rotation: MouseRotation, event: PointerEvent) {
    const runtime = activeRuntime();
    if (!runtime) return;
    const position = surface.pointerPosition(event.clientX, event.clientY);
    if (
      !rotation.moved &&
      Math.hypot(position.x - rotation.startX, position.y - rotation.startY) <
        MOUSE_ROTATE_CLICK_TOLERANCE_PX
    ) {
      return;
    }
    rotation.moved = true;
    const deltaX = position.x - rotation.lastX;
    rotation.lastX = position.x;
    if (deltaX === 0) return;
    const size = surface.viewportSize();
    // Rotate about the viewport center; dragging above it turns the other way,
    // so the map follows the pointer like a turned disc.
    const direction = position.y < size.height / 2 ? -1 : 1;
    const deltaBearing = deltaX * MOUSE_ROTATE_DEGREES_PER_PX * direction;
    motion.schedule("rotate", () => {
      runtime.rotateAbout(deltaBearing, size.width / 2, size.height / 2);
    });
  }

  function endMouseRotation(event: PointerEvent, cancelled: boolean) {
    // Clock is performance.now(): contextmenu and pointer event timestamps are
    // not guaranteed to share a time origin across synthetic/trusted input.
    const rotation = mouseRotation;
    if (!rotation || rotation.pointerId !== event.pointerId) return false;
    mouseRotation = null;
    lastRotationEnd = { moved: rotation.moved, time: performance.now() };
    if (!cancelled && !rotation.moved && rotation.pendingContextMenu) {
      onContextMenu(rotation.pendingContextMenu);
    }
    return true;
  }

  function handlePointerMove(event: PointerEvent) {
    if (mouseRotation?.pointerId === event.pointerId) {
      handleMouseRotateMove(mouseRotation, event);
      return;
    }
    if (!pointerTimes.has(event.pointerId)) return;
    const runtime = activeRuntime();
    if (!runtime || !presenting()) return;

    const previousTime = pointerTimes.get(event.pointerId);
    pointerTimes.set(event.pointerId, event.timeStamp);
    const delta = gesture.pointerMove(
      event.pointerId,
      surface.pointerPosition(event.clientX, event.clientY),
    );
    if (!delta) return;

    try {
      if (delta.type === "pan") {
        if (previousTime !== undefined) {
          velocityTracker.record(delta.deltaX, delta.deltaY, event.timeStamp - previousTime);
        }
        motion.schedule("pan", () => {
          terrainGesture.grab(delta);
          runtime.panBetween(delta.previousX, delta.previousY, delta.x, delta.y);
        });
        return;
      }

      velocityTracker.clear();
      const effectiveMaxZoom = maxZoom();
      const deltaBearing = canRotate ? delta.deltaBearing : 0;
      const reason = delta.deltaZoom !== 0 ? "zoom" : deltaBearing !== 0 ? "rotate" : "pan";
      motion.schedule(reason, () => {
        terrainGesture.grab(delta);
        if (delta.deltaX !== 0 || delta.deltaY !== 0) {
          runtime.panBetween(delta.previousX, delta.previousY, delta.x, delta.y);
        }
        if (delta.deltaZoom !== 0) {
          runtime.zoomAbout(delta.deltaZoom, delta.x, delta.y, 0, effectiveMaxZoom);
        }
        if (deltaBearing !== 0) {
          runtime.rotateAbout(deltaBearing, delta.x, delta.y);
        }
      });
    } catch (error) {
      velocityTracker.clear();
      onError(error);
    }
  }

  function handlePointerUp(event: PointerEvent) {
    if (endMouseRotation(event, false)) return;
    if (!pointerTimes.has(event.pointerId)) return;
    const lastMoveTime = pointerTimes.get(event.pointerId);
    pointerTimes.delete(event.pointerId);
    gesture.pointerUp(event.pointerId);

    if (gesture.pointerCount() === 0) {
      const velocity = velocityTracker.release(
        lastMoveTime === undefined ? Number.POSITIVE_INFINITY : event.timeStamp - lastMoveTime,
      );
      if (velocity) {
        motion.startKineticPan(velocity, surface.pointerPosition(event.clientX, event.clientY));
      }
      if (!motion.isCoasting()) motion.endTerrainGesture("pan");
    } else {
      velocityTracker.clear();
    }
  }

  function handlePointerCancel(event: PointerEvent) {
    if (endMouseRotation(event, true)) return;
    if (!pointerTimes.has(event.pointerId)) return;
    pointerTimes.delete(event.pointerId);
    gesture.pointerUp(event.pointerId);
    velocityTracker.clear();
    motion.cancelKineticPan();
    if (gesture.pointerCount() === 0) motion.endTerrainGesture("pan");
  }

  /**
   * Arrow keys pan, `+` and `-` zoom, Shift with left or right rotates. Only while the Map View
   * itself has focus: keys pressed in its controls or while the page has focus are not the map's.
   */
  function handleKeyDown(event: KeyboardEvent) {
    if (event.target !== event.currentTarget || event.defaultPrevented) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const runtime = activeRuntime();
    if (!runtime || !presenting()) return;
    const horizontal = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    const vertical = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const zoom = event.key === "+" || event.key === "=" ? 1 : event.key === "-" ? -1 : 0;
    const rotates = event.shiftKey && horizontal !== 0;
    if ((!horizontal && !vertical && !zoom) || (rotates && !canRotate)) return;

    event.preventDefault();
    motion.interrupt();
    velocityTracker.clear();
    const size = surface.viewportSize();
    const x = size.width / 2;
    const y = size.height / 2;
    const effectiveMaxZoom = maxZoom();
    motion.schedule(zoom ? "zoom" : rotates ? "rotate" : "pan", () => {
      if (zoom) runtime.zoomAbout(zoom, x, y, 0, effectiveMaxZoom);
      else if (rotates) runtime.rotateAbout(horizontal * KEYBOARD_ROTATE_DEGREES, x, y);
      else
        runtime.panBetween(x, y, x - horizontal * KEYBOARD_PAN_PX, y - vertical * KEYBOARD_PAN_PX);
    });
  }

  // The focusable Map View root holds the canvas.
  const keyboardTarget = canvas.parentElement;
  keyboardTarget?.addEventListener("keydown", handleKeyDown);
  canvas.addEventListener("wheel", handleWheel, { passive: false });
  canvas.addEventListener("contextmenu", handleContextMenu);
  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerUp);
  canvas.addEventListener("pointercancel", handlePointerCancel);

  return {
    /** Lets go of every pointer, e.g. when a layer takes the gesture over. */
    release() {
      for (const pointer of pointerTimes.keys()) {
        gesture.pointerUp(pointer);
        if (canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
      }
      pointerTimes.clear();
      velocityTracker.clear();
      const rotationPointer = mouseRotation?.pointerId;
      mouseRotation = null;
      if (rotationPointer !== undefined && canvas.hasPointerCapture(rotationPointer)) {
        canvas.releasePointerCapture(rotationPointer);
      }
    },
    dispose() {
      keyboardTarget?.removeEventListener("keydown", handleKeyDown);
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("contextmenu", handleContextMenu);
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("pointercancel", handlePointerCancel);
      gesture.clear();
      velocityTracker.clear();
      pointerTimes.clear();
      mouseRotation = null;
    },
  };
}
