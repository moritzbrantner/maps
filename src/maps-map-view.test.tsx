import { useContext, useEffect } from "react";
import { MapSurfaceContext } from "./map-surface-context";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

import { GeoJsonLayer } from "./geojson-layer";
import { MapControls } from "./map-components";
import type { MapLibreMapStyle, MapSurfaceController } from "./map-display";
import { MapView } from "./map-view";
import { BeeLineMeasurementLayer } from "./measurement-map-layer";
import { PointLayer } from "./point-layer";
import { FlatGeoJsonMap } from "./flat-geojson-map";
import { FlatFlowMap, FlowMap } from "./flow-map";
import { GeoJsonMap } from "./geojson-map";
import { GeoPointLayer, MapDataset, MapEngineProvider } from "./map-native-components";
import { BubbleMap, FlatBubbleMap, FlatPointMap, PointMap } from "./point-map";

const { cameraFrames, renderedFeatureQueries } = vi.hoisted(() => ({
  cameraFrames: { present: null as null | (() => void) },
  renderedFeatureQueries: [] as Array<{ layers: string[]; point: { x: number; y: number } }>,
}));

vi.mock("./canvas-flat-runtime", async () => {
  const React = await import("react");

  type ViewState = {
    center: [number, number];
    zoom: number;
  };
  type Reason = "fit-bounds" | "fit-to-data" | "fly-to" | "programmatic" | "pan" | "zoom";
  type Controller = {
    fitBounds: (
      bounds: [number, number, number, number],
      options?: { maxZoom?: number; reason?: Reason },
    ) => void;
    getViewState: () => ViewState;
    getVisibleBounds: () => [number, number, number, number];
    getVisibleSpansFullWorld: () => boolean;
    project: (coordinates: [number, number]) => { x: number; y: number };
    projectPacked: (coordinates: Float64Array) => Float64Array;
    queryRenderedFeatures: (
      point: { x: number; y: number },
      layers: readonly string[],
    ) => unknown[];
    setViewState: (viewState: ViewState, reason?: Reason) => void;
    unproject: (x: number, y: number) => [number, number];
  };
  type Props = {
    viewState: ViewState;
    background?: string;
    maxBounds?: [number, number, number, number];
    onCameraFrame?: () => void;
    onContextMenu?: (context: {
      client: { x: number; y: number };
      coordinates: [number, number];
      position: { x: number; y: number };
    }) => void;
    onControllerReady?: (controller: Controller | null) => void;
    onReady?: () => void;
    onViewStateChange: (viewState: ViewState, reason: Reason) => void;
  };

  function MockMapsCanvasFlatRuntime(props: Props) {
    cameraFrames.present = () => props.onCameraFrame?.();
    React.useEffect(() => {
      let currentViewState = props.viewState;
      const controller: Controller & { flushCameraFrame(): void } = {
        flushCameraFrame() {},
        getViewState() {
          return currentViewState;
        },
        fitBounds(bounds, options = {}) {
          props.onViewStateChange(
            {
              center: [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2],
              zoom: Math.min(options.maxZoom ?? 5, 5),
            },
            options.reason ?? "fit-bounds",
          );
        },
        getVisibleBounds() {
          return [-180, -85, 180, 85];
        },
        getVisibleSpansFullWorld() {
          return true;
        },
        project(coordinates) {
          return {
            x: 400 + coordinates[0] * 10,
            y: 300 - coordinates[1] * 5,
          };
        },
        projectPacked(coordinates) {
          const projected = new Float64Array(coordinates.length);
          for (let index = 0; index < coordinates.length; index += 2) {
            projected[index] = 400 + coordinates[index]! * 10;
            projected[index + 1] = 300 - coordinates[index + 1]! * 5;
          }
          return projected;
        },
        // A style label of Zürich drawn over a circle within 20 px of (100, 100).
        queryRenderedFeatures(point, layers) {
          renderedFeatureQueries.push({ layers: [...layers], point });
          if (Math.hypot(point.x - 100, point.y - 100) > 20) return [];
          const feature = (id: string, type: string) => ({
            layer: { id, type },
            properties: { name: "Zürich", rank: 2 },
            sourceLayer: "places",
            type: "Feature",
          });
          return [feature("place-labels", "symbol"), feature("place-dots", "circle")].filter(
            (candidate) => layers.includes(candidate.layer.id),
          );
        },
        setViewState(next, reason = "programmatic") {
          currentViewState = next;
          props.onViewStateChange(next, reason);
        },
        unproject() {
          return [8, 50];
        },
      };

      props.onControllerReady?.(controller);
      props.onReady?.();

      return () => {
        props.onControllerReady?.(null);
      };
    }, []);

    return (
      <canvas
        data-background={props.background}
        data-flat-runtime="maps"
        data-max-bounds={props.maxBounds?.join(",")}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu?.({
            client: { x: event.clientX, y: event.clientY },
            coordinates: [8, 50],
            position: { x: 120, y: 80 },
          });
        }}
      />
    );
  }

  return {
    MapsCanvasFlatRuntime: MockMapsCanvasFlatRuntime,
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Maps-owned MapView runtime", () => {
  test("creates controlled first-party measurements without selecting an unrelated Map Layer", async () => {
    const onMeasurementCreate = vi.fn();
    const onMeasurementDraftChange = vi.fn();
    const onFeatureSelect = vi.fn();
    const { container } = render(
      <MapView flatRuntime="maps" fitToData={false} mapStyle={{ tiles: false }}>
        <PointLayer points={[{ id: "berlin", longitude: 8, latitude: 50 }]} onFeatureSelect={onFeatureSelect} />
        <BeeLineMeasurementLayer measurementMode="bee-line" onMeasurementCreate={onMeasurementCreate} onMeasurementDraftChange={onMeasurementDraftChange} />
      </MapView>,
    );
    const map = screen.getByLabelText("Interactive map");
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));
    const canvas = container.querySelector('canvas[data-flat-runtime="maps"]')!;
    fireEvent.click(canvas, { clientX: 240, clientY: 160 });
    expect(onMeasurementDraftChange).toHaveBeenLastCalledWith({ from: [8, 50] });
    fireEvent.click(canvas, { clientX: 300, clientY: 200 });
    expect(onMeasurementCreate).toHaveBeenCalledWith(expect.objectContaining({ from: [8, 50], to: [8, 50], distanceMeters: 0 }));
    expect(onMeasurementDraftChange).toHaveBeenLastCalledWith(null);
    expect(onFeatureSelect).not.toHaveBeenCalled();
    expect(container.querySelector('canvas[data-map-measurement-runtime="maps"]')).toBeTruthy();
  });

  test.each(["escape", "pointercancel", "captureloss"])("cancels first-party measurement on %s and leaves the source controlled", async (reason) => {
    const onMeasurementCreate = vi.fn();
    const onMeasurementDraftChange = vi.fn();
    const { container, unmount } = render(
      <MapView flatRuntime="maps" mapStyle={{ tiles: false }}>
        <BeeLineMeasurementLayer measurementMode="bee-line" onMeasurementCreate={onMeasurementCreate} onMeasurementDraftChange={onMeasurementDraftChange} />
      </MapView>,
    );
    const map = screen.getByLabelText("Interactive map");
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));
    const canvas = container.querySelector('canvas[data-flat-runtime="maps"]')!;
    fireEvent.click(canvas, { clientX: 220, clientY: 140 });
    if (reason === "escape") fireEvent.keyDown(map, { key: "Escape" });
    if (reason === "pointercancel") fireEvent.pointerCancel(canvas);
    if (reason === "captureloss") {
      fireEvent.pointerDown(canvas, { button: 0, pointerId: 1 });
      fireEvent.lostPointerCapture(map, { pointerId: 1 });
    }
    expect(onMeasurementDraftChange).toHaveBeenLastCalledWith(null);
    expect(onMeasurementCreate).not.toHaveBeenCalled();
    unmount();
  });

  test("editing owns input ahead of measurement and releasing the owner restores measurement", async () => {
    function EditingOwner() {
      const register = useContext(MapSurfaceContext)!.registerInteractionMode;
      useEffect(() => register("editor", "editing"), [register]);
      return null;
    }
    const onMeasurementDraftChange = vi.fn();
    const view = (editing: boolean) => <MapView flatRuntime="maps" mapStyle={{ tiles: false }}>
      <BeeLineMeasurementLayer measurementMode="bee-line" onMeasurementDraftChange={onMeasurementDraftChange} />
      <MapControls>{editing && <EditingOwner />}</MapControls>
    </MapView>;
    const { container, rerender } = render(view(true));
    const map = screen.getByLabelText("Interactive map");
    await waitFor(() => expect(map.getAttribute("data-map-interaction-mode")).toBe("editing"));
    fireEvent.click(container.querySelector('canvas[data-flat-runtime="maps"]')!, { clientX: 240, clientY: 160 });
    expect(onMeasurementDraftChange).not.toHaveBeenCalled();
    rerender(view(false));
    expect(map.getAttribute("data-map-interaction-mode")).toBe("measurement");
    fireEvent.click(container.querySelector('canvas[data-flat-runtime="maps"]')!, { clientX: 240, clientY: 160 });
    expect(onMeasurementDraftChange).toHaveBeenLastCalledWith({ from: [8, 50] });
  });

  test("rejects the retired WebGL selector with an explicit migration", () => {
    expect(() => {
      // @ts-expect-error JavaScript callers can still pass the removed selector.
      render(<MapView flatRuntime="webgl" mapStyle={{ tiles: false }} />);
    }).toThrow('flatRuntime="webgl" was retired; use flatRuntime="maps"');
  });

  test("mounts the Maps runtime and routes controller view-state changes", async () => {
    let controller: MapSurfaceController | null = null;
    const onViewStateChange = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        initialViewState={{ center: [13.405, 52.52], zoom: 6 }}
        mapLabel="Maps runtime"
        mapStyle={{ tiles: false }}
        onMapControllerReady={(nextController) => {
          controller = nextController;
        }}
        onViewStateChange={onViewStateChange}
      >
        <MapControls aria-label="Runtime controls">Controls</MapControls>
      </MapView>,
    );

    const map = screen.getByLabelText("Maps runtime");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(controller).toBeTruthy();
    });

    expect(map.getAttribute("data-map-runtime")).toBe("maps");
    expect(map.querySelector('[data-flat-runtime="maps"]')).toBeTruthy();
    expect(screen.getByLabelText("Runtime controls")).toBeTruthy();

    act(() => {
      controller?.setViewState({ center: [2, 3], zoom: 4 }, "programmatic");
    });

    await waitFor(() => {
      expect(onViewStateChange).toHaveBeenCalledWith(
        { center: [2, 3], zoom: 4 },
        { display: "flat", reason: "programmatic" },
      );
    });

    act(() => {
      controller?.fitBounds([-10, 40, 10, 50], { maxZoom: 7 });
    });

    await waitFor(() => {
      expect(onViewStateChange).toHaveBeenCalledWith(
        { center: [0, 45], zoom: 5 },
        { display: "flat", reason: "fit-bounds" },
      );
    });
  });

  test("routes maxBounds to the Rust runtime host without React clamping", async () => {
    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Bounded Maps runtime"
        mapStyle={{ tiles: false }}
        maxBounds={[-25, 34, 35, 66]}
      />,
    );

    const map = screen.getByLabelText("Bounded Maps runtime");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
    });
    expect(map.querySelector('[data-flat-runtime="maps"]')?.getAttribute("data-max-bounds")).toBe(
      "-25,34,35,66",
    );
  });

  test("fits data through the Rust-runtime controller after readiness", async () => {
    const onViewStateChange = vi.fn();

    render(
      <MapView
        dataBounds={[-10, 40, 10, 50]}
        flatRuntime="maps"
        mapLabel="Fit-to-data Maps runtime"
        mapStyle={{ tiles: false }}
        onViewStateChange={onViewStateChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Fit-to-data Maps runtime").getAttribute("data-map-ready")).toBe(
        "true",
      );
      expect(onViewStateChange).toHaveBeenCalledWith(
        { center: [0, 45], zoom: 5 },
        { display: "flat", reason: "fit-to-data" },
      );
    });
  });

  test("renders PointLayer through the shared Canvas2D overlay using Rust projection", async () => {
    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Point overlay Maps runtime"
        mapStyle={{ tiles: false }}
      >
        <PointLayer
          points={[{ id: "berlin", label: "Berlin", latitude: 52.52, longitude: 13.405 }]}
          pointColor="#dc2626"
          pointRadius={8}
          renderFeatureTooltip={(feature) => <span>Projected {feature.point.label}</span>}
        />
      </MapView>,
    );

    const map = screen.getByLabelText("Point overlay Maps runtime");
    const baseCanvas = getBaseCanvas(map);

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      const overlay = getOverlayCanvas(map);
      expect(overlay.getAttribute("data-map-overlay-backend")).toBe("canvas2d");
      expect(overlay.getAttribute("data-map-overlay-primitives")).toBe("1");
    });

    fireEvent.pointerMove(baseCanvas, {
      clientX: 534.05,
      clientY: 37.4,
      pointerId: 1,
      pointerType: "mouse",
    });

    await waitFor(() => {
      expect(screen.getByText("Projected Berlin")).toBeTruthy();
    });
    expect(map.querySelector('svg[data-map-overlay-runtime="maps"]')).toBeNull();
  });

  test("normalizes GeoJSON point, line, and polygon geometry into one Canvas overlay", async () => {
    const onSelectedFeatureIdChange = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="GeoJSON overlay Maps runtime"
        mapStyle={{ tiles: false }}
      >
        <GeoJsonLayer
          featureCollection={{
            features: [
              {
                geometry: { coordinates: [1, 2], type: "Point" },
                id: "point-a",
                properties: {},
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [1, 2],
                    [3, 4],
                  ],
                  type: "LineString",
                },
                id: "line-a",
                properties: {},
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [
                      [0, 0],
                      [2, 0],
                      [2, 2],
                      [0, 0],
                    ],
                  ],
                  type: "Polygon",
                },
                id: "polygon-a",
                properties: {},
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
          onSelectedFeatureIdChange={onSelectedFeatureIdChange}
          selectedFeatureId="polygon-a"
        />
      </MapView>,
    );

    const map = screen.getByLabelText("GeoJSON overlay Maps runtime");
    const baseCanvas = getBaseCanvas(map);

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(getOverlayCanvas(map).getAttribute("data-map-overlay-primitives")).toBe("3");
    });

    clickSurface(baseCanvas, 415, 297);
    await waitFor(() => {
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "polygon-a",
        expect.objectContaining({ featureId: "polygon-a", source: "click" }),
      );
    });
  });

  test("routes point picks through MapSurfaceContext while the Canvas remains non-interactive", async () => {
    const onFeatureContextMenu = vi.fn();
    const onFeatureHover = vi.fn();
    const onFeatureSelect = vi.fn();
    const onHoveredFeatureIdChange = vi.fn();
    const onSelectedFeatureIdChange = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Interactive point Maps runtime"
        mapStyle={{ tiles: false }}
      >
        <PointLayer
          getFeatureId={() => "stable-berlin"}
          onFeatureContextMenu={onFeatureContextMenu}
          onFeatureHover={onFeatureHover}
          onFeatureSelect={onFeatureSelect}
          onHoveredFeatureIdChange={onHoveredFeatureIdChange}
          onSelectedFeatureIdChange={onSelectedFeatureIdChange}
          points={[{ id: "berlin", label: "Berlin", latitude: 52.52, longitude: 13.405 }]}
          renderFeatureContextMenu={(feature, context) => (
            <span>
              Context {feature.point.label} {context.coordinates.join(",")}
            </span>
          )}
          renderFeaturePopup={(feature) => <span>Popup {feature.point.label}</span>}
          renderFeatureTooltip={(feature) => <span>Tooltip {feature.point.label}</span>}
        />
      </MapView>,
    );

    const map = screen.getByLabelText("Interactive point Maps runtime");
    const baseCanvas = getBaseCanvas(map);

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(getOverlayCanvas(map).style.pointerEvents).toBe("none");
    });

    fireEvent.pointerMove(baseCanvas, {
      clientX: 534.05,
      clientY: 37.4,
      pointerId: 1,
      pointerType: "mouse",
    });
    await waitFor(() => {
      expect(onFeatureHover).toHaveBeenCalledWith(
        expect.objectContaining({ point: expect.anything() }),
      );
      expect(onHoveredFeatureIdChange).toHaveBeenCalledWith(
        "stable-berlin",
        expect.objectContaining({ featureId: "stable-berlin", source: "hover" }),
      );
      expect(screen.getByText("Tooltip Berlin")).toBeTruthy();
    });

    clickSurface(baseCanvas, 534.05, 37.4);
    await waitFor(() => {
      expect(onFeatureSelect).toHaveBeenCalledWith(
        expect.objectContaining({ point: expect.anything() }),
      );
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "stable-berlin",
        expect.objectContaining({ featureId: "stable-berlin", source: "click" }),
      );
      expect(screen.getByText("Popup Berlin")).toBeTruthy();
    });

    fireEvent.contextMenu(baseCanvas, { clientX: 534.05, clientY: 37.4 });
    await waitFor(() => {
      expect(onFeatureContextMenu).toHaveBeenCalledWith(
        expect.objectContaining({ point: expect.anything() }),
      );
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "stable-berlin",
        expect.objectContaining({ featureId: "stable-berlin", source: "context-menu" }),
      );
      expect(screen.getByText("Context Berlin 13.405,52.52")).toBeTruthy();
    });

    fireEvent.pointerLeave(map);
    await waitFor(() => {
      expect(onHoveredFeatureIdChange).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ featureId: null, source: "clear" }),
      );
    });
  });

  test("selects on a pitched map when a camera frame presents during the click", async () => {
    const onSelectedFeatureIdChange = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        initialViewState={{ center: [0, 0], pitch: 50, zoom: 4 }}
        mapLabel="Pitched point Maps runtime"
        mapStyle={{ tiles: false }}
      >
        <PointLayer
          getFeatureId={() => "stable-berlin"}
          onSelectedFeatureIdChange={onSelectedFeatureIdChange}
          points={[{ id: "berlin", label: "Berlin", latitude: 52.52, longitude: 13.405 }]}
        />
      </MapView>,
    );

    const map = screen.getByLabelText("Pitched point Maps runtime");
    const baseCanvas = getBaseCanvas(map);
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));

    fireEvent.pointerDown(baseCanvas, {
      button: 0,
      clientX: 534.05,
      clientY: 37.4,
      pointerId: 1,
      pointerType: "mouse",
    });
    act(() => cameraFrames.present?.());
    fireEvent.click(baseCanvas, { button: 0, clientX: 534.05, clientY: 37.4 });

    await waitFor(() => {
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "stable-berlin",
        expect.objectContaining({ featureId: "stable-berlin", source: "click" }),
      );
    });
  });

  test("honors GeoJSON per-feature interactivity at the Canvas picking boundary", async () => {
    const onSelectedFeatureIdChange = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Interactive GeoJSON Maps runtime"
        mapStyle={{ tiles: false }}
      >
        <GeoJsonLayer
          featureCollection={{
            features: [
              {
                geometry: { coordinates: [5, 5], type: "Point" },
                id: "ignored-point",
                properties: {},
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [
                      [0, 0],
                      [2, 0],
                      [2, 2],
                      [0, 0],
                    ],
                  ],
                  type: "Polygon",
                },
                id: "picked-polygon",
                properties: {},
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
          isFeatureInteractive={(feature) => feature.id === "picked-polygon"}
          onSelectedFeatureIdChange={onSelectedFeatureIdChange}
        />
      </MapView>,
    );

    const map = screen.getByLabelText("Interactive GeoJSON Maps runtime");
    const baseCanvas = getBaseCanvas(map);
    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(getOverlayCanvas(map).getAttribute("data-map-overlay-primitives")).toBe("2");
    });

    clickSurface(baseCanvas, 450, 275);
    expect(onSelectedFeatureIdChange).not.toHaveBeenCalled();

    clickSurface(baseCanvas, 415, 297);
    await waitFor(() => {
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "picked-polygon",
        expect.objectContaining({ featureId: "picked-polygon", source: "click" }),
      );
    });
  });

  test("retires hover, tooltip and popup when their Map Feature leaves the composition", async () => {
    const onHoveredFeatureIdChange = vi.fn();
    const berlin = { id: "berlin", label: "Berlin", latitude: 52.52, longitude: 13.405 };
    const composition = (points: (typeof berlin)[]) => (
      <MapView flatRuntime="maps" fitToData={false} mapLabel="Sequence map" mapStyle={{ tiles: false }}>
        <PointLayer
          onHoveredFeatureIdChange={onHoveredFeatureIdChange}
          points={points}
          renderFeaturePopup={(feature) => <span>Popup {feature.point.label}</span>}
          renderFeatureTooltip={(feature) => <span>Tooltip {feature.point.label}</span>}
        />
      </MapView>
    );
    const { rerender } = render(composition([berlin]));
    const map = screen.getByLabelText("Sequence map");
    const baseCanvas = getBaseCanvas(map);
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));

    fireEvent.pointerMove(baseCanvas, { clientX: 534.05, clientY: 37.4, pointerId: 1 });
    await waitFor(() => expect(screen.getByText("Tooltip Berlin")).toBeTruthy());
    clickSurface(baseCanvas, 534.05, 37.4);
    await waitFor(() => expect(screen.getByText("Popup Berlin")).toBeTruthy());

    // The same Map Feature in a replaced source keeps its open popup, which shows the
    // committed feature rather than the one captured at click time (#170 phase D).
    rerender(composition([{ ...berlin, label: "Berlin renamed" }]));
    await waitFor(() => expect(screen.getByText("Popup Berlin renamed")).toBeTruthy());

    rerender(composition([]));
    await waitFor(() => {
      expect(screen.queryByText(/^Popup Berlin/)).toBeNull();
      expect(screen.queryByText("Tooltip Berlin")).toBeNull();
      expect(onHoveredFeatureIdChange).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ source: "clear" }),
      );
    });
  });

  test("closes a popup once the controlled selection that selected its Map Feature moves away", async () => {
    // Parity with the MapLibre path's overlay retirement (#231 phase D): a popup closes when
    // the layer's controlled selectedFeatureId had selected its feature and no longer does.
    const points = [
      { id: "berlin", label: "Berlin", latitude: 52.52, longitude: 13.405 },
      { id: "paris", label: "Paris", latitude: 48.8566, longitude: 2.3522 },
    ];
    const composition = (selectedFeatureId: string | null) => (
      <MapView flatRuntime="maps" fitToData={false} mapLabel="Selection map" mapStyle={{ tiles: false }}>
        <PointLayer
          points={points}
          renderFeaturePopup={(feature) => <span>Popup {feature.point.label}</span>}
          selectedFeatureId={selectedFeatureId}
        />
      </MapView>
    );
    const { rerender } = render(composition(null));
    const map = screen.getByLabelText("Selection map");
    const baseCanvas = getBaseCanvas(map);
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));

    // A popup opened while its feature is not (yet) selected stays open on unrelated renders.
    clickSurface(baseCanvas, 534.05, 37.4);
    await waitFor(() => expect(screen.getByText("Popup Berlin")).toBeTruthy());
    rerender(composition(null));
    await waitFor(() => expect(screen.getByText("Popup Berlin")).toBeTruthy());

    // Once the controlled selection selects it, moving the selection elsewhere closes it.
    rerender(composition("berlin"));
    await waitFor(() => expect(screen.getByText("Popup Berlin")).toBeTruthy());
    rerender(composition("paris"));
    await waitFor(() => expect(screen.queryByText("Popup Berlin")).toBeNull());

    // A popup opened for the feature already selected closes the same way, even when the
    // click itself changes nothing in the composition.
    rerender(composition("berlin"));
    clickSurface(baseCanvas, 534.05, 37.4);
    await waitFor(() => expect(screen.getByText("Popup Berlin")).toBeTruthy());
    rerender(composition("paris"));
    await waitFor(() => expect(screen.queryByText("Popup Berlin")).toBeNull());
  });

  test("tells a controlled owner when a limit corrects its camera", async () => {
    const onViewStateChange = vi.fn();
    const composition = (maxZoom: number) => (
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Limited map"
        mapStyle={{ tiles: false }}
        maxZoom={maxZoom}
        onViewStateChange={onViewStateChange}
        viewState={{ center: [13, 52], zoom: 8 }}
      />
    );
    const { rerender } = render(composition(10));
    await waitFor(() =>
      expect(screen.getByLabelText("Limited map").getAttribute("data-map-ready")).toBe("true"),
    );
    expect(onViewStateChange).not.toHaveBeenCalled();

    rerender(composition(5));
    await waitFor(() => expect(onViewStateChange).toHaveBeenCalledTimes(1));
    expect(onViewStateChange.mock.calls[0]).toEqual([
      expect.objectContaining({ zoom: 5 }),
      expect.objectContaining({ reason: "prop-change" }),
    ]);
  });

  test("keeps a saved controller inert after the Map View unmounts", async () => {
    const onViewStateChange = vi.fn();
    let controller: MapSurfaceController | null = null;
    const { unmount } = render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Released map"
        mapStyle={{ tiles: false }}
        onMapControllerReady={(next) => {
          controller = next;
        }}
        onViewStateChange={onViewStateChange}
        viewState={{ center: [13, 52], zoom: 5 }}
      />,
    );
    await waitFor(() => expect(controller).not.toBeNull());
    onViewStateChange.mockClear();

    unmount();
    controller!.setViewState({ center: [1, 2], zoom: 3 });
    controller!.flyTo({ center: [1, 2], zoom: 3 });
    expect(onViewStateChange).not.toHaveBeenCalled();
    expect(controller!.getViewState()).toEqual(expect.objectContaining({ zoom: 5 }));
  });

  test("routes map context menus through the shared MapView contract when no feature is hit", async () => {
    const onMapContextMenu = vi.fn();

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Context Maps runtime"
        mapStyle={{ tiles: false }}
        onMapContextMenu={onMapContextMenu}
        renderMapContextMenu={(context) => (
          <button type="button">
            Create {context.coordinates[0]}, {context.coordinates[1]}
          </button>
        )}
      />,
    );

    const map = screen.getByLabelText("Context Maps runtime");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
    });

    fireEvent.contextMenu(getBaseCanvas(map), { clientX: 120, clientY: 80 });

    expect(onMapContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({
        coordinates: [8, 50],
      }),
    );
    expect(screen.getByText("Create 8, 50")).toBeTruthy();
  });

  test("fails closed for unsupported layer types, point dragging, and style URLs", () => {
    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unsupported Maps layer"
          mapStyle={{ tiles: false }}
        >
          <div>Map layer</div>
        </MapView>,
      ),
    ).toThrow(/supports PointLayer, GeoJsonLayer, FlowLayer, and ClusterLayer/);

    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unsupported draggable point"
          mapStyle={{ tiles: false }}
        >
          <PointLayer draggable points={[{ id: "berlin", latitude: 52.52, longitude: 13.405 }]} />
        </MapView>,
      ),
    ).toThrow(/does not support draggable PointLayer features/);

    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unsupported style URL"
          mapStyle="https://styles.example.test/style.json"
        />,
      ),
    ).toThrow(/requires an explicit raster tile style/);
  });

  test("picks the topmost Tileset style feature of the interactive layers on hover and click", async () => {
    renderedFeatureQueries.length = 0;
    const onHoveredFeatureIdChange = vi.fn();
    const onSelectedFeatureIdChange = vi.fn();
    const onFeatureSelect = vi.fn();
    const layers = [
      { id: "roads", source: "v", "source-layer": "streets", type: "line" },
      { id: "place-dots", source: "v", "source-layer": "places", type: "circle" },
      {
        id: "place-labels",
        layout: { "text-field": ["get", "name"] },
        source: "v",
        "source-layer": "places",
        type: "symbol",
      },
    ];

    render(
      <MapView
        flatRuntime="maps"
        fitToData={false}
        mapLabel="Tileset style picking"
        mapStyle={{ tiles: false }}
        tilesetLayers={{
          getFeatureId: (feature) => `${feature.layer.id}:${String(feature.properties.name)}`,
          interactiveLayerIds: ["place-dots", "place-labels"],
          layers,
          onFeatureSelect,
          onHoveredFeatureIdChange,
          onSelectedFeatureIdChange,
          renderFeatureTooltip: (feature) => <span>Style {String(feature.properties.name)}</span>,
        }}
      />,
    );
    const map = screen.getByLabelText("Tileset style picking");
    const baseCanvas = getBaseCanvas(map);
    await waitFor(() => expect(map.getAttribute("data-map-ready")).toBe("true"));

    fireEvent.pointerMove(baseCanvas, { clientX: 104, clientY: 98, pointerId: 1 });
    await waitFor(() =>
      expect(onHoveredFeatureIdChange).toHaveBeenLastCalledWith(
        "place-labels:Zürich",
        expect.objectContaining({ source: "hover" }),
      ),
    );
    // Queried top layer first, in viewport CSS px.
    expect(renderedFeatureQueries.at(-1)).toEqual({
      layers: ["place-dots", "place-labels"],
      point: { x: 104, y: 98 },
    });
    expect(map.style.cursor).toBe("pointer");
    expect(await screen.findByText("Style Zürich")).toBeTruthy();

    fireEvent.pointerMove(baseCanvas, { clientX: 300, clientY: 300, pointerId: 1 });
    await waitFor(() =>
      expect(onHoveredFeatureIdChange).toHaveBeenLastCalledWith(
        null,
        expect.objectContaining({ source: "clear" }),
      ),
    );
    expect(map.style.cursor).toBe("");

    // A miss clicks nothing; a hit selects the topmost feature.
    fireEvent.click(baseCanvas, { button: 0, clientX: 300, clientY: 300 });
    expect(onSelectedFeatureIdChange).not.toHaveBeenCalled();
    fireEvent.click(baseCanvas, { button: 0, clientX: 100, clientY: 100 });
    await waitFor(() =>
      expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
        "place-labels:Zürich",
        expect.objectContaining({ source: "click" }),
      ),
    );
    expect(onFeatureSelect).toHaveBeenCalledWith(
      expect.objectContaining({ layer: { id: "place-labels", type: "symbol" } }),
    );
  });

  test("rejects interactive Tileset style layers that are not circle or symbol layers", () => {
    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unsupported Tileset style picking"
          mapStyle={{ tiles: false }}
          tilesetLayers={{
            interactiveLayerIds: ["roads"],
            layers: [{ id: "roads", source: "v", "source-layer": "streets", type: "line" }],
          }}
        />,
      ),
    ).toThrow(/only circle and symbol layers/);
    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unknown Tileset style picking"
          mapStyle={{ tiles: false }}
          tilesetLayers={{ interactiveLayerIds: ["lakes"], layers: [] }}
        />,
      ),
    ).toThrow(/no tileset style layer "lakes"/);
  });

  test("fails closed for the MapLibre-specific onMapReady contract", () => {
    expect(() =>
      render(
        <MapView
          flatRuntime="maps"
          fitToData={false}
          mapLabel="Unsupported MapLibre ready callback"
          mapStyle={{ tiles: false }}
          onMapReady={() => undefined}
        />,
      ),
    ).toThrow(/onMapReady is MapLibre-specific/);
  });
});

describe('MapView flatRuntime="maps" background-only style', () => {
  const backgroundStyle = (
    layer: Record<string, unknown>,
    style: Record<string, unknown> = {},
  ): MapLibreMapStyle =>
    ({
      layers: [{ id: "background", type: "background", ...layer }],
      sources: {},
      version: 8,
      ...style,
    }) as unknown as MapLibreMapStyle;

  function renderBackground(mapStyle: MapLibreMapStyle) {
    render(
      <MapView flatRuntime="maps" fitToData={false} mapLabel="Background map" mapStyle={mapStyle} />,
    );
    return screen.getByLabelText("Background map");
  }

  test.each([
    ["#2f7d6b", "#2f7d6b"],
    ["rgba(47, 125, 107, 0.5)", "rgba(47, 125, 107, 0.5)"],
  ])("draws a tile-free base painted %s", (color, expected) => {
    const map = renderBackground(backgroundStyle({ paint: { "background-color": color } }));
    expect(getBaseCanvas(map).getAttribute("data-background")).toBe(
      JSON.stringify({ "background-color": expected }),
    );
    // A source-free style has nothing to attribute.
    expect(map.querySelector(".mb-maps__attribution")).toBeNull();
  });

  test("forwards a layer without a color for the specification default", () => {
    const map = renderBackground(backgroundStyle({}));
    expect(getBaseCanvas(map).getAttribute("data-background")).toBe("{}");
  });

  test("keeps the surface default for a tile-free style without a background layer", () => {
    const map = renderBackground({ layers: [], sources: {}, version: 8 } as MapLibreMapStyle);
    expect(getBaseCanvas(map).getAttribute("data-background")).toBeNull();
  });

  test.each([
    ["an interpolate expression", ["interpolate", ["linear"], ["zoom"], 0, "#000", 8, "#fff"]],
    ["a data expression", ["get", "color"]],
    ["a zoom function", { stops: [[0, "#000"], [8, "#fff"]] }],
    ["a number", 7],
  ])("rejects %s as background-color", (_name, color) => {
    expect(() =>
      renderBackground(backgroundStyle({ paint: { "background-color": color } })),
    ).toThrow(/background-color to be a literal color/);
  });

  test.each([
    ["background-opacity", { "background-opacity": 0.5 }],
    ["background-pattern", { "background-pattern": "hatch" }],
  ])("rejects paint property %s", (property, paint) => {
    expect(() => renderBackground(backgroundStyle({ paint }))).toThrow(
      new RegExp(`background paint property "${property}"`),
    );
  });

  test.each([["minzoom"], ["maxzoom"]])("rejects a %s on the background layer", (key) => {
    expect(() => renderBackground(backgroundStyle({ [key]: 4 }))).toThrow(
      new RegExp(`does not support "${key}" on a background layer`),
    );
  });

  test("rejects a hidden background layer", () => {
    expect(() =>
      renderBackground(backgroundStyle({ layout: { visibility: "none" } })),
    ).toThrow(/only draws a visible background layer/);
  });

  test.each([
    ["a second background", { layers: [{ type: "background" }, { type: "background" }] }],
    ["a raster layer", {
      layers: [{ type: "background" }, { source: "osm", type: "raster" }],
      sources: { osm: { tiles: ["https://x.test/{z}/{x}/{y}.png"], type: "raster" } },
    }],
    ["a hillshade layer", {
      layers: [{ type: "background" }, { source: "dem", type: "hillshade" }],
      sources: { dem: { tiles: ["https://x.test/{z}/{x}/{y}.png"], type: "raster-dem" } },
    }],
    ["a vector layer", {
      layers: [{ type: "background" }, { source: "v", type: "fill" }],
      sources: { v: { tiles: ["https://x.test/{z}/{x}/{y}.pbf"], type: "vector" } },
    }],
    ["an unused source", {
      sources: { osm: { tiles: ["https://x.test/{z}/{x}/{y}.png"], type: "raster" } },
    }],
    ["terrain", { terrain: { source: "dem" } }],
  ])("rejects a background layer combined with %s", (_name, extra) => {
    expect(() => renderBackground(backgroundStyle({}, extra))).toThrow(
      /only as the sole layer of a source-free style/,
    );
  });
});

describe('Convenience Maps opt in to flatRuntime="maps"', () => {
  const points = [
    { id: "berlin", latitude: 52.52, longitude: 13.405, metrics: { weight: 2 } },
    { id: "paris", latitude: 48.85, longitude: 2.35, metrics: { weight: 1 } },
  ];
  const flows = [{ from: [13.405, 52.52] as [number, number], id: "route", to: [2.35, 48.85] as [number, number] }];
  const geoJson = {
    features: [
      { geometry: { coordinates: [13.405, 52.52], type: "Point" }, properties: {}, type: "Feature" },
      { geometry: { coordinates: [2.35, 48.85], type: "Point" }, properties: {}, type: "Feature" },
    ],
    type: "FeatureCollection",
  } as const;

  test.each([
    ["PointMap", <PointMap flatRuntime="maps" mapLabel="Convenience map" points={points} />, 2],
    ["FlatPointMap", <FlatPointMap flatRuntime="maps" mapLabel="Convenience map" points={points} />, 2],
    ["BubbleMap", <BubbleMap flatRuntime="maps" mapLabel="Convenience map" points={points} />, 2],
    ["FlatBubbleMap", <FlatBubbleMap flatRuntime="maps" mapLabel="Convenience map" points={points} />, 2],
    [
      "FlowMap",
      <FlowMap flatRuntime="maps" flows={flows} mapLabel="Convenience map" showEndpoints={false} />,
      1,
    ],
    [
      "FlatFlowMap",
      <FlatFlowMap flatRuntime="maps" flows={flows} mapLabel="Convenience map" showEndpoints={false} />,
      1,
    ],
    ["GeoJsonMap", <GeoJsonMap flatRuntime="maps" geoJson={geoJson} mapLabel="Convenience map" />, 2],
    [
      "FlatGeoJsonMap",
      <FlatGeoJsonMap flatRuntime="maps" geoJson={geoJson} mapLabel="Convenience map" />,
      2,
    ],
  ])("%s renders its layer on the first-party runtime without MapLibre", async (_name, map, count) => {
    render(map);

    const element = screen.getByLabelText("Convenience map");
    await waitFor(() => {
      expect(element.getAttribute("data-map-ready")).toBe("true");
      expect(getBaseCanvas(element)).toBeTruthy();
      expect(getOverlayCanvas(element).getAttribute("data-map-overlay-primitives")).toBe(
        String(count),
      );
    });
    expect(element.querySelector(".maplibregl-canvas")).toBeNull();
  });

  test("resolves Native Map Data layers against a MapDataset declared inside the Map View", async () => {
    render(
      <MapEngineProvider>
        <MapView flatRuntime="maps" fitToData={false} mapLabel="Native data map" mapStyle={{ tiles: false }}>
          <MapDataset id="cities" kind="geo-points" points={points} />
          <GeoPointLayer datasetId="cities" />
        </MapView>
      </MapEngineProvider>,
    );

    const element = screen.getByLabelText("Native data map");
    await waitFor(() => {
      expect(getOverlayCanvas(element).getAttribute("data-map-overlay-primitives")).toBe("2");
    });
  });
});

function getBaseCanvas(map: HTMLElement) {
  return map.querySelector('canvas[data-flat-runtime="maps"]') as HTMLCanvasElement;
}

function getOverlayCanvas(map: HTMLElement) {
  return map.querySelector('canvas[data-map-overlay-runtime="maps"]') as HTMLCanvasElement;
}

function clickSurface(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
  fireEvent.pointerDown(canvas, {
    button: 0,
    clientX,
    clientY,
    pointerId: 1,
    pointerType: "mouse",
  });
  fireEvent.click(canvas, { button: 0, clientX, clientY });
}
