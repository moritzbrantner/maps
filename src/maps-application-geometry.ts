// Application geometry on the wgpu renderer: the packed frame it draws, projected or from
// GPU-retained groups of points (#155), polygons (#196), lines and direction markers (#195).
// Rust lowers a retained group's longitude/latitude once; camera frames never rebuild it.
import type { MapVectorRenderFrame } from "./map-render-frame";
import type { MapScreenInteractionState, MapScreenRenderFrame } from "./map-screen-render-frame";
import type { MapsRetainedApplicationRun, MapsWgpuApplicationFrame } from "./wgpu-application-frame";
import type { MapsWgpuBaseMapRenderer } from "./wgpu-base-map-wasm";

/** The module that packs application geometry, loaded with the wgpu renderer. */
export type MapsApplicationTransport = typeof import("./wgpu-application-frame");

/** What the retained groups were built from. Group `index + 1` holds run `index`. */
type RetainedGroups = {
  hovered: ReadonlySet<string>;
  /** Every group draws as the projected path does under a pitched camera (#387). */
  pitchSafe: boolean;
  primitives: readonly unknown[];
  renderer: MapsWgpuBaseMapRenderer;
  // What each group holds, so data and interaction changes update groups in place.
  runs: readonly MapsRetainedApplicationRun[];
  selected: ReadonlySet<string>;
};

/** The upload of a retained group that already holds what the frame needs. */
const retainedGroupUnchanged = () => undefined;

export function createMapsApplicationGeometry({
  drapes,
  ensureFrame,
  invalidate,
  onRendererError,
  projectsShapes,
  redraw,
  renderer,
  transport,
}: {
  /** Whether geometry lies on 3D terrain (#352). */
  drapes(): boolean;
  /** Draws a first camera frame if there is none, outside of a camera frame. */
  ensureFrame(): void;
  /** Marks rendered pixels stale. */
  invalidate(): void;
  onRendererError(): void;
  /** Whether the camera is pitched over flat ground. */
  projectsShapes(): boolean;
  /** Draws the current camera again, unless a camera frame that will draw is being prepared. */
  redraw(): void;
  renderer(): MapsWgpuBaseMapRenderer | null;
  /** `null` without the wgpu renderer. */
  transport: MapsApplicationTransport | null;
}) {
  // One packer per renderer: it reuses its typed transport buffers and paint cache.
  const packer = transport?.createMapsWgpuApplicationFramePacker();
  let applicationFrame: MapsWgpuApplicationFrame | null = null;
  // The application frame that draws the retained groups; any other frame replaced it.
  let retainedFrame: MapsWgpuApplicationFrame | null = null;
  let retained: RetainedGroups | null = null;

  /**
   * Retained polygons stay on unpitched cameras. Under pitch a vertex can fall behind the
   * camera: the GPU would clip and draw the rest of the polygon, while the projected
   * picking scene (and the Canvas oracle) drop it, so the projected path keeps them in
   * agreement. Retained points and lines stay under pitch (#387; see
   * `isMapsRetainedRunPitchSafe`). An inactive retained group makes the overlay redraw,
   * which re-projects.
   * On 3D terrain (#352) they draw into tile targets, seen from straight above at every pitch.
   */
  function mustProject(groups: RetainedGroups) {
    return !groups.pitchSafe && projectsShapes();
  }

  /** Evicts the retained groups from `keep` on, and every group whose kind changes. */
  function releaseGroups(keep: readonly MapsRetainedApplicationRun[] = []) {
    if (!retained) return;
    const { renderer: owner, runs } = retained;
    retained = null;
    if (owner !== renderer()) return;
    try {
      runs.forEach(({ kind }, index) => {
        if (keep[index]?.kind === kind) return;
        if (kind === "points") owner.evictRetainedPoints?.(index + 1);
        else owner.evictRetainedPolygons?.(index + 1);
      });
    } catch {
      // A failed renderer already released its resources.
    }
  }

  /**
   * How `group` comes to hold `run`; `undefined` when the renderer cannot retain it. A group
   * of the same kind is kept: unchanged groups are not touched and groups of the same size are
   * updated in place, so one changed feature uploads one point or shape (#189).
   */
  function planUpload(
    { diffMapsRetainedPoints, diffMapsRetainedPolygons }: MapsApplicationTransport,
    target: MapsWgpuBaseMapRenderer,
    group: number,
    previous: MapsRetainedApplicationRun | undefined,
    run: MapsRetainedApplicationRun,
  ): (() => unknown) | undefined {
    if (run.kind === "points") {
      const changes =
        previous?.kind === "points" && target.updateRetainedPoints
          ? diffMapsRetainedPoints(previous.points, run.points)
          : null;
      if (changes?.indices.length === 0) return retainedGroupUnchanged;
      if (changes) {
        return () =>
          target.updateRetainedPoints!(group, changes.indices, changes.lonLat, changes.paint);
      }
      return (
        target.setRetainedPoints &&
        (() => target.setRetainedPoints!(group, run.points.lonLat, run.points.paint))
      );
    }
    const changes =
      previous?.kind === "polygons"
        ? diffMapsRetainedPolygons(previous.polygons, run.polygons)
        : null;
    if (changes?.indices.length === 0) return retainedGroupUnchanged;
    if (changes && target.updateRetainedPolygons) {
      const shapes = changes.polygons;
      return () =>
        target.updateRetainedPolygons!(
          group,
          changes.indices,
          shapes.ringCounts,
          shapes.pointCounts,
          shapes.lonLat,
          shapes.paint,
          shapes.dashCounts,
          shapes.dashes,
          shapes.patterns,
        );
    }
    return (
      target.setRetainedPolygons &&
      (() =>
        target.setRetainedPolygons!(
          group,
          run.polygons.ringCounts,
          run.polygons.pointCounts,
          run.polygons.lonLat,
          run.polygons.paint,
          run.polygons.dashCounts,
          run.polygons.dashes,
          run.polygons.patterns,
        ))
    );
  }

  /** Retains `frame` on `target`; returns `false` when the projected path must draw it. */
  function retain(
    packing: MapsApplicationTransport,
    target: MapsWgpuBaseMapRenderer,
    frame: MapVectorRenderFrame<unknown>,
    interaction: MapScreenInteractionState,
  ) {
    const runs = packing.createMapsRetainedApplicationRuns(frame, interaction, {
      draped: drapes(),
      pitched: projectsShapes(),
    });
    // Groups still retained on this renderer from the previous runs.
    const previousRuns = retained?.renderer === target ? retained.runs : [];
    const uploads = runs?.map((run, index) =>
      planUpload(packing, target, index + 1, previousRuns[index], run),
    );
    if (!runs || !uploads || uploads.some((upload) => !upload)) {
      releaseGroups();
      return false;
    }
    // Groups this frame no longer uses, or uses for another kind, are evicted first;
    // the others are replaced in place.
    releaseGroups(runs);
    try {
      for (const upload of uploads) upload!();
    } catch {
      // The renderer hid its canvas on the failed operation: retire it like any other
      // renderer failure so the Canvas fallback draws the map and the layers.
      onRendererError();
      return false;
    }
    retained = {
      hovered: new Set(interaction.hoveredPrimitiveIds ?? []),
      pitchSafe: runs.every(packing.isMapsRetainedRunPitchSafe),
      primitives: frame.primitives.slice(),
      renderer: target,
      runs,
      selected: new Set(interaction.selectedPrimitiveIds ?? []),
    };
    return true;
  }

  return {
    /** What the next base-map frame draws. */
    frame: () => applicationFrame,
    /** Whether the live renderer draws retained groups; camera frames need no layer work then. */
    isRetained: () =>
      retained !== null && retained.renderer === renderer() && !mustProject(retained),
    drawProjected(frame: MapScreenRenderFrame<unknown>, interaction: MapScreenInteractionState) {
      if (!renderer() || !packer) {
        applicationFrame = null;
        return false;
      }
      releaseGroups();
      const next = packer.pack(frame, interaction);
      if (!isEmpty(applicationFrame) || !isEmpty(next)) invalidate();
      applicationFrame = next;
      redraw();
      return next !== null && renderer() !== null;
    },
    drawRetained(
      frame: MapVectorRenderFrame<unknown>,
      interaction: MapScreenInteractionState,
      size: { width: number; height: number },
    ) {
      const target = renderer();
      if (!target || !transport) return false;
      // A pitched camera returns retained shapes other than lines to the projected path.
      if (retained && mustProject(retained)) releaseGroups();
      const unchanged =
        retained !== null &&
        retained.renderer === target &&
        retained.primitives.length === frame.primitives.length &&
        retained.primitives.every((primitive, index) => primitive === frame.primitives[index]) &&
        sameIdSet(retained.hovered, interaction.hoveredPrimitiveIds) &&
        sameIdSet(retained.selected, interaction.selectedPrimitiveIds);
      if (!unchanged && !retain(transport, target, frame, interaction)) return false;

      // Unchanged groups, e.g. a controlled Map View's echo of the camera frame just presented,
      // submit no GPU frame of their own; whatever invalidated the pixels otherwise (a tile
      // arrival, a fade) schedules their render (#433).
      if (!unchanged || !applicationFrame || applicationFrame !== retainedFrame) {
        applicationFrame = transport.createMapsWgpuRetainedFrame(
          retained!.runs.map((run) => run.kind),
          size.width,
          size.height,
        );
        retainedFrame = applicationFrame;
        invalidate();
        redraw();
      } else {
        ensureFrame();
      }
      return renderer() !== null;
    },
  };
}

function isEmpty(frame: MapsWgpuApplicationFrame | null) {
  return !frame || frame.order.length === 0;
}

function sameIdSet(left: ReadonlySet<string>, right: ReadonlySet<string> | undefined) {
  const other = right ?? new Set<string>();
  if (left.size !== other.size) return false;
  for (const id of left) if (!other.has(id)) return false;
  return true;
}
