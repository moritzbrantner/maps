import { describe, expect, test, vi } from "vitest";

import { createMapsTerrainGesture } from "./maps-terrain-gesture";

function setup() {
  const calls: string[] = [];
  const renderer = {
    holdTerrainElevation: vi.fn((held: boolean) => void calls.push(held ? "hold" : "release")),
    recenterOnTerrain: vi.fn((delta: number, _maxZoom: number) => {
      calls.push(`recenter ${delta}`);
      return { center: [9, 47] as [number, number], zoom: 11.5 };
    }),
    terrainAnchorHeight: vi.fn((x: number, _y: number) => x * 10),
  };
  const runtime = {
    setAnchorHeight: vi.fn((meters: number) => void calls.push(`anchor ${meters}`)),
    setViewState: vi.fn(),
  };
  let current: typeof renderer | null = renderer;
  const gesture = createMapsTerrainGesture({
    orientation: () => ({ bearing: 20, pitch: 55 }),
    renderer: () => current,
    runtime: () => runtime,
  });
  return {
    calls,
    gesture,
    renderer,
    runtime,
    setRenderer: (next: typeof renderer | null) => (current = next),
  };
}

describe("gestures over 3D terrain (#352)", () => {
  test("a pan grabs the ground once and puts the center back on it at the end", () => {
    const { calls, gesture, runtime } = setup();
    gesture.grab({ x: 30, y: 0 });
    gesture.grab({ x: 80, y: 0 });
    expect(calls).toEqual(["hold", "anchor 300"]);
    expect(gesture.active()).toBe(true);
    gesture.end();
    expect(calls.slice(2)).toEqual(["anchor 0", "recenter 0", "release"]);
    expect(runtime.setViewState).toHaveBeenCalledExactlyOnceWith({
      bearing: 20,
      center: [9, 47],
      pitch: 55,
      zoom: 11.5,
    });
    expect(gesture.active()).toBe(false);
    gesture.end();
    expect(calls).toHaveLength(5);
  });

  test("a zoom in follows the ground from its second frame, and grabs it again from there", () => {
    const { calls, gesture, renderer } = setup();
    gesture.zoom({ x: 30, y: 0 }, 0.1, 22);
    expect(calls).toEqual(["hold", "anchor 300"]);
    gesture.zoom({ x: 30, y: 0 }, 0.2, 22);
    expect(calls.slice(2)).toEqual(["recenter 0.2", "anchor 300"]);
    expect(renderer.recenterOnTerrain).toHaveBeenLastCalledWith(0.2, 22);
    gesture.zoom({ x: 30, y: 0 }, -0.2, 22);
    expect(calls).toHaveLength(4);
  });

  test("a camera placed by something else is left alone", () => {
    const { calls, gesture, runtime } = setup();
    gesture.grab({ x: 30, y: 0 });
    gesture.abandon();
    expect(calls.slice(2)).toEqual(["release", "anchor 0"]);
    expect(runtime.setViewState).not.toHaveBeenCalled();
  });

  test("flat ground and a lost renderer need nothing", () => {
    const { calls, gesture, runtime, setRenderer } = setup();
    setRenderer(null);
    gesture.grab({ x: 30, y: 0 });
    gesture.end();
    gesture.abandon();
    expect(calls).toEqual([]);

    const lost = setup();
    lost.gesture.grab({ x: 30, y: 0 });
    lost.setRenderer(null);
    lost.gesture.end();
    expect(lost.calls).toEqual(["hold", "anchor 300", "anchor 0"]);
    expect(runtime.setViewState).not.toHaveBeenCalled();
  });
});
