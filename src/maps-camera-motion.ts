// The browser host's camera scheduler: queued camera commands, scroll zoom, kinetic pans and
// `flyTo` flights, each presented at most once per animation frame. Rust owns the camera and
// every trajectory; this module only decides when a frame runs and what supersedes what.
import {
  advanceMapsKineticPan,
  createMapsKineticPanState,
  type MapsKineticPanState,
  type MapsPanVelocity,
} from "./canvas-flat-inertia";
import type { MapsFlatRasterRuntime } from "./flat-runtime-wasm";
import type { MapViewState, MapViewStateChangeReason } from "./map-display";
import { createMapsScrollZoom, type MapsScrollZoomWheel } from "./maps-scroll-zoom";
import type { MapsTerrainGesture } from "./maps-terrain-gesture";

export type MapsCameraMotion = ReturnType<typeof createMapsCameraMotion>;

export function createMapsCameraMotion({
  canvas,
  maxZoom,
  onError,
  presenter,
  runtime,
  terrainGesture,
}: {
  canvas: HTMLCanvasElement;
  maxZoom(): number;
  onError(error: unknown): void;
  /** Draws the Rust camera and reports it with a reason; `null` until the first frame. */
  presenter(): ((reason: MapViewStateChangeReason) => void) | null;
  runtime(): MapsFlatRasterRuntime | null;
  terrainGesture: MapsTerrainGesture;
}) {
  let kineticState: MapsKineticPanState | null = null;
  let kineticFrame: number | null = null;
  let kineticLastFrameTime: number | null = null;
  let kineticAnchor: { x: number; y: number } | null = null;
  let cameraFrame: number | null = null;
  let cameraReason: MapViewStateChangeReason | null = null;
  let cameraCommands: Array<() => void> = [];
  // The in-flight animated `flyTo` (#433): Rust owns its trajectory and state; the host
  // only schedules its frames. `null` when no flight runs.
  let flightFrame: number | null = null;
  let flightStartTime = 0;
  const scrollZoom = createMapsScrollZoom(() => schedule("zoom", scrollZoomFrame));

  function cancelFrame(preserveCommands = false) {
    if (cameraFrame !== null) cancelAnimationFrame(cameraFrame);
    cameraFrame = null;
    if (!preserveCommands) {
      cameraReason = null;
      cameraCommands = [];
      // The camera is placed anew, or its viewport is: nothing is grabbed any more.
      terrainGesture.abandon();
      // A dropped scroll-zoom frame would otherwise leave the gesture waiting forever.
      scrollZoom.reset();
    }
  }

  function applyCommands() {
    const commands = cameraCommands;
    cameraCommands = [];
    for (const command of commands) {
      try {
        command();
      } catch (error) {
        onError(error);
      }
    }
  }

  /** Runs `command` on the next animation frame and presents the camera it leaves. */
  function schedule(reason: MapViewStateChangeReason, command?: () => void) {
    // Queue commands, never a second camera. Until this frame runs, data/hover
    // redraws still project against the camera used by the retained base frame.
    if (command) cameraCommands.push(command);
    cameraReason = reason;
    if (cameraFrame !== null) return;
    cameraFrame = requestAnimationFrame(() => {
      cameraFrame = null;
      presentFrame();
    });
  }

  function presentFrame() {
    const nextReason = cameraReason;
    cameraReason = null;
    const present = presenter();
    if (!present || !nextReason) return;
    try {
      applyCommands();
      present(nextReason);
    } catch (error) {
      onError(error);
    }
  }

  /** Ends a gesture over 3D terrain one frame after its last commands were drawn (#352). */
  function endTerrainGesture(reason: MapViewStateChangeReason) {
    if (!terrainGesture.active()) return;
    schedule(reason, () => schedule(reason, () => terrainGesture.end()));
  }

  /** A read of the camera sees a scheduled camera change at once, as MapLibre's `jumpTo`. */
  function flush() {
    if (cameraFrame === null) return;
    cancelAnimationFrame(cameraFrame);
    cameraFrame = null;
    presentFrame();
  }

  function cancelKineticPan() {
    if (kineticFrame !== null) {
      cancelAnimationFrame(kineticFrame);
    }
    kineticFrame = null;
    kineticState = null;
    kineticLastFrameTime = null;
    kineticAnchor = null;
    // A new gesture may interrupt inertia before its first tick drains the last
    // drag commands. Return those commands to the normal presentation queue.
    if (cameraCommands.length > 0 && cameraFrame === null) {
      schedule(cameraReason ?? "pan");
    }
  }

  /** Ends an in-flight `flyTo` on its presented camera; no later frame or callback runs. */
  function cancelFlight() {
    if (flightFrame === null) return;
    cancelAnimationFrame(flightFrame);
    flightFrame = null;
    delete canvas.dataset.mapCameraTransition;
    runtime()?.cancelFlight();
  }

  /** A new camera command or user input supersedes camera motion in progress. */
  function interrupt() {
    cancelKineticPan();
    cancelFlight();
  }

  /** `interrupt`, and drops the commands not presented yet: the camera is placed anew. */
  function supersede() {
    interrupt();
    cancelFrame();
  }

  /** One flight frame: Rust presents the camera at the elapsed time, the host draws it. */
  function flightTick(now: number) {
    flightFrame = null;
    const current = runtime();
    const present = presenter();
    if (!current || !present) {
      delete canvas.dataset.mapCameraTransition;
      return;
    }
    let running: boolean;
    try {
      running = current.advanceFlight(Math.max(0, now - flightStartTime));
    } catch (error) {
      // Rust ended the flight on the last presented camera.
      delete canvas.dataset.mapCameraTransition;
      onError(error);
      return;
    }
    if (running) flightFrame = requestAnimationFrame(flightTick);
    else delete canvas.dataset.mapCameraTransition;
    try {
      present("fly-to");
    } catch (error) {
      onError(error);
    }
  }

  /** One scroll-zoom animation frame, run as a camera command. */
  function scrollZoomFrame() {
    const current = runtime();
    if (!current) return;
    const effectiveMaxZoom = maxZoom();
    const step = scrollZoom.frame(current.zoom(), (zoom) =>
      Math.min(Math.max(zoom, 0), effectiveMaxZoom),
    );
    if (!step) {
      endTerrainGesture("zoom");
      return;
    }
    if (step.zoomDelta !== 0) {
      terrainGesture.zoom(step.around, step.zoomDelta, effectiveMaxZoom);
      current.zoomAbout(step.zoomDelta, step.around.x, step.around.y, 0, effectiveMaxZoom);
    }
    if (step.needsFrame) schedule("zoom", scrollZoomFrame);
    else endTerrainGesture("zoom");
  }

  return {
    cancelKineticPan,
    endTerrainGesture,
    flush,
    interrupt,
    schedule,
    supersede,
    /** Drops the camera commands not presented yet; inertia and flights go on. */
    cancelScheduled: () => cancelFrame(),
    // Animation frame request ids are positive: a pending camera frame is truthy.
    busy: () => flightFrame || cameraFrame || kineticFrame,
    isCoasting: () => kineticState !== null,
    wheel(event: MapsScrollZoomWheel) {
      scrollZoom.wheel(event);
    },
    /**
     * As MapLibre renders a `jumpTo` on its next frame, the camera change and its frame
     * run on the next animation frame: per-frame camera updates never render
     * synchronously (#343). `flush` presents it at once.
     */
    jumpTo(current: MapsFlatRasterRuntime, viewState: MapViewState, reason: MapViewStateChangeReason) {
      supersede();
      schedule(reason, () => current.setViewState(viewState));
    },
    flyTo(current: MapsFlatRasterRuntime, viewState: MapViewState, requestedMs?: number) {
      supersede();
      // As MapLibre's `flyTo`, honour prefers-reduced-motion with an immediate jump.
      if (prefersReducedMotion()) {
        schedule("fly-to", () => current.setViewState(viewState));
        return;
      }
      let durationMs: number;
      try {
        durationMs = current.flyTo(viewState, requestedMs, 0, maxZoom());
      } catch (error) {
        // An invalid or unsupported flight fails closed: the camera stays where it is.
        onError(error);
        return;
      }
      // A zero-duration flight already jumped; present it on the next frame as `jumpTo`.
      if (durationMs <= 0) {
        schedule("fly-to");
        return;
      }
      flightStartTime = performance.now();
      canvas.dataset.mapCameraTransition = "fly-to";
      flightFrame = requestAnimationFrame(flightTick);
    },
    startKineticPan(velocity: MapsPanVelocity, anchor: { x: number; y: number }) {
      cancelKineticPan();
      const initial = createMapsKineticPanState(velocity);
      if (!initial) return;
      // The first kinetic frame drains the final drag commands before inertia.
      cancelFrame(true);

      kineticState = initial;
      kineticLastFrameTime = performance.now();
      kineticAnchor = anchor;

      const tick = (now: number) => {
        kineticFrame = null;
        const state = kineticState;
        const lastFrameTime = kineticLastFrameTime;
        const previousAnchor = kineticAnchor;
        const current = runtime();
        const present = presenter();
        if (!state || lastFrameTime === null || !previousAnchor || !current || !present) {
          cancelKineticPan();
          return;
        }

        const hadCommands = cameraCommands.length > 0;
        applyCommands();
        cameraReason = null;
        const step = advanceMapsKineticPan(state, now - lastFrameTime);
        kineticState = step.next;
        kineticLastFrameTime = now;

        if (step.deltaX !== 0 || step.deltaY !== 0) {
          const currentAnchor = {
            x: previousAnchor.x + step.deltaX,
            y: previousAnchor.y + step.deltaY,
          };
          try {
            current.panBetween(previousAnchor.x, previousAnchor.y, currentAnchor.x, currentAnchor.y);
          } catch (error) {
            cancelKineticPan();
            onError(error);
            return;
          }
          kineticAnchor = currentAnchor;
        }
        if (hadCommands || step.deltaX !== 0 || step.deltaY !== 0) {
          present("pan");
        }

        if (step.next) {
          kineticFrame = requestAnimationFrame(tick);
        } else {
          kineticLastFrameTime = null;
          kineticAnchor = null;
          endTerrainGesture("pan");
        }
      };

      kineticFrame = requestAnimationFrame(tick);
    },
  };
}

function prefersReducedMotion() {
  return (
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
