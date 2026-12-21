import type { ReactNode } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CanvasMapScene } from "./canvas-map-renderer";
import { HeatFieldLayer } from "./heat-layer";
import {
  EngineGeoJsonLayer,
  GeoClusterLayer,
  GeoFlowLayer,
  GeoHeatLayer,
  GeoPointLayer,
  MapDataset,
  MapEngineProvider,
} from "./map-native-components";
import { MapsOverlayLayers } from "./maps-overlay-layers";
import { BubbleLayer } from "./point-layer";

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 600,
    bottom: 400,
    width: 600,
    height: 400,
    toJSON() {},
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const surface = {
  handleFeatureClick() {},
  handleFeatureContextMenu() {},
  handleFeatureHover() {},
  isFeatureHovered: () => false,
  isFeatureSelected: () => false,
  setViewState() {},
};

function renderOverlay(children: ReactNode) {
  const frames: CanvasMapScene[] = [];
  const overlay = (layers: ReactNode) => (
    <MapsOverlayLayers
      project={([x, y]) => ({ x, y })}
      getViewport={() => null}
      unproject={() => null}
      surface={surface}
      renderApplicationFrame={(scene) => {
        frames.push(scene);
        return true;
      }}
    >
      {layers}
    </MapsOverlayLayers>
  );
  const mounted = render(overlay(children));
  return { frames, mounted, overlay };
}

function circleRadii(frames: readonly CanvasMapScene[]) {
  return (frames.at(-1)?.primitives ?? []).map(
    (primitive) => (primitive.renderPrimitive as { radius?: number }).radius,
  );
}

const points = [
  { id: "small", latitude: 0, longitude: 0, metrics: { weight: 1 } },
  { id: "large", latitude: 1, longitude: 1, metrics: { weight: 4 } },
  { id: "empty", latitude: 2, longitude: 2, metrics: { weight: 0 } },
];

describe('Wrapper Map Layers on flatRuntime="maps"', () => {
  it("sizes BubbleLayer points by weight through the point adapter", async () => {
    const getBubbleColor = vi.fn(() => "#16a34a");
    const { frames } = renderOverlay(
      <BubbleLayer getBubbleColor={getBubbleColor} maxRadius={20} minRadius={4} points={points} />,
    );

    // Zero-weight points are dropped and radii grow with sqrt(weight / maxWeight), as on MapLibre.
    await waitFor(() => expect(circleRadii(frames)).toEqual([4 + Math.sqrt(0.25) * 16, 20]));
    expect(getBubbleColor).toHaveBeenCalledWith(
      expect.objectContaining({ radius: 20, rawValue: 4, value: 1 }),
    );
  });

  it("renders HeatFieldLayer as a field Heat Layer", async () => {
    const getValue = vi.fn(() => 12);
    const getWeight = vi.fn(() => 1);
    renderOverlay(
      <HeatFieldLayer
        fieldColumns={2}
        fieldRenderMode="contours"
        fieldRows={2}
        getValue={getValue}
        getWeight={getWeight}
        points={points}
      />,
    );

    await waitFor(() => expect(getValue).toHaveBeenCalled());
    expect(getWeight).not.toHaveBeenCalled();
  });

  it.each([
    {
      dataset: <MapDataset id="data" kind="geo-points" points={points} />,
      label: "GeoPointLayer",
      layer: <GeoPointLayer datasetId="data" />,
      primitives: 3,
    },
    {
      dataset: (
        <MapDataset
          flows={[{ from: [0, 0], id: "route", to: [10, 10] }]}
          id="data"
          kind="geo-flows"
        />
      ),
      label: "GeoFlowLayer",
      layer: <GeoFlowLayer datasetId="data" showEndpoints={false} />,
      primitives: 1,
    },
    {
      dataset: (
        <MapDataset
          featureCollection={{
            features: [
              {
                geometry: { coordinates: [3, 4], type: "Point" },
                properties: {},
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
          id="data"
          kind="geojson"
        />
      ),
      label: "EngineGeoJsonLayer",
      layer: <EngineGeoJsonLayer datasetId="data" />,
      primitives: 1,
    },
  ])("resolves $label to its dataset-bound Map Layer", async ({ dataset, layer, primitives }) => {
    const frames: CanvasMapScene[] = [];
    render(
      <MapEngineProvider>
        {dataset}
        <MapsOverlayLayers
          project={([x, y]) => ({ x, y })}
          getViewport={() => null}
          unproject={() => null}
          surface={surface}
          renderApplicationFrame={(scene) => {
            frames.push(scene);
            return true;
          }}
        >
          {layer}
        </MapsOverlayLayers>
      </MapEngineProvider>,
    );

    await waitFor(() => expect(frames.at(-1)?.primitives).toHaveLength(primitives));
  });

  it("accepts GeoClusterLayer and GeoHeatLayer and renders nothing until the dataset exists", () => {
    expect(() =>
      render(
        <MapEngineProvider>
          <MapsOverlayLayers
            project={([x, y]) => ({ x, y })}
            getViewport={() => null}
            unproject={() => null}
            surface={surface}
            renderApplicationFrame={() => true}
          >
            <GeoClusterLayer datasetId="missing" />
            <GeoHeatLayer datasetId="missing" />
          </MapsOverlayLayers>
        </MapEngineProvider>,
      ),
    ).not.toThrow();
  });

  it("requires a MapEngineProvider for Native Map Data layers", () => {
    expect(() => renderOverlay(<GeoPointLayer datasetId="data" />)).toThrow(
      /must be used within a MapEngineProvider/,
    );
  });
});
