import { Profiler, StrictMode, useContext, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  BubbleMap,
  ClusterLayer,
  ClusteredMap,
  EngineGeoJsonLayer,
  FlowLayer,
  FlowMap,
  GeoClusterLayer,
  GeoFlowLayer,
  GeoHeatLayer,
  GeoJsonMap,
  GeoJsonLayer,
  GeoPointLayer,
  HeatMap,
  MapDataset,
  MapControls,
  MapCategoryLegend,
  MapColorRampLegend,
  MapFlowLegend,
  MapLayers,
  MapLegend,
  MapSizeLegend,
  MapEngineProvider,
  MapView,
  PointLayer,
  PointMap,
  createBubbleMapFeatures,
  createFlowMapFeatures,
  createGeoJsonOverlayFeatureCollection,
  createGeoJsonLayerFeatures,
  createMapFlowsFromGeoJson,
  createMapPointsFromGeoJson,
  createPointMapFeatures,
  getBoundsFromGeoJson,
  getMapBoundsCenter,
  mergeMapBounds,
  padMapBounds,
  type GeoJsonMapSource,
  type MapFlow,
  type MapPoint,
} from ".";
import { resolveMapLibreDisplayStyle } from "./map-display";
import { GeoJsonEditorLayer } from "./geojson-editor";
import {
  MapSurfaceContext,
  useMapHoveredFeature,
  useMapSurfaceViewState,
} from "./map-surface-context";
import { createFlowPathCoordinates } from "./flow-layer";
import type { FlowLayerFeature } from "./flow-layer";
import {
  resetMapsAggregationRuntimeForTests,
  setMapsAggregationWasmRuntimeForTests,
} from "./aggregation-runtime";
import { createGridAggregationRuntimeForTests } from "./test-aggregation-runtime";

const flatMock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  type Layer = {
    bringToFront?: () => Layer;
    handlers: Map<string, Handler[]>;
    latLng?: [number, number];
    latLngs?: unknown;
    options?: Record<string, unknown>;
    setLatLng?: (latLng: [number, number]) => Layer;
    type: string;
  };

  const maps: MockMap[] = [];
  const layerGroups: MockLayerGroup[] = [];

  class MockLayerGroup {
    clearCount = 0;
    layers: Layer[] = [];

    constructor() {
      layerGroups.push(this);
    }

    addLayer(layer: Layer) {
      this.layers.push(layer);
    }

    addTo() {
      return this;
    }

    clearLayers() {
      this.clearCount += 1;
      this.layers = [];
    }

    removeLayer(layer: Layer) {
      this.layers = this.layers.filter((candidate) => candidate !== layer);
    }
  }

  class MockMap {
    handlers = new Map<string, Handler[]>();
    removed = false;
    zoom = 5;

    constructor() {
      maps.push(this);
    }

    container = {
      clientHeight: 640,
      clientWidth: 960,
      style: {
        cursor: "",
      },
    };

    dragging = {
      disable() {},
      enable() {},
    };

    fitBounds() {}

    getBounds() {
      return {
        getEast: () => 180,
        getNorth: () => 90,
        getSouth: () => -90,
        getWest: () => -180,
      };
    }

    getContainer() {
      return this.container;
    }

    getZoom() {
      return this.zoom;
    }

    latLngToContainerPoint([latitude, longitude]: [number, number]) {
      return {
        x: ((longitude + 180) / 360) * this.container.clientWidth,
        y: ((90 - latitude) / 180) * this.container.clientHeight,
      };
    }

    containerPointToLatLng([x, y]: [number, number]) {
      return {
        lat: 90 - (y / this.container.clientHeight) * 180,
        lng: -180 + (x / this.container.clientWidth) * 360,
      };
    }

    off(event: string, handler: Handler) {
      const handlers = this.handlers.get(event) ?? [];

      this.handlers.set(
        event,
        handlers.filter((item) => item !== handler),
      );
    }

    on(event: string, handler: Handler) {
      const handlers = this.handlers.get(event) ?? [];

      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    remove() {
      this.removed = true;
    }
  }

  function createLayer(
    type: string,
    latLng?: [number, number],
    options?: Record<string, unknown>,
    latLngs?: unknown,
  ) {
    const layer: Layer & {
      addTo: (group: MockLayerGroup) => typeof layer;
      on: (event: string, handler: Handler) => typeof layer;
      remove: () => typeof layer;
    } = {
      handlers: new Map(),
      latLng,
      latLngs,
      options,
      type,
      addTo(group: MockLayerGroup) {
        (this as typeof layer & { group?: MockLayerGroup }).group = group;
        group.addLayer(this);
        return this;
      },
      bringToFront() {
        return this;
      },
      on(event: string, handler: Handler) {
        const handlers = this.handlers.get(event) ?? [];

        handlers.push(handler);
        this.handlers.set(event, handlers);

        return this;
      },
      remove() {
        const group = (this as typeof layer & { group?: MockLayerGroup }).group;

        if (group) {
          group.layers = group.layers.filter((candidate) => candidate !== this);
        }

        return this;
      },
      setLatLng(nextLatLng: [number, number]) {
        this.latLng = nextLatLng;
        return this;
      },
    };

    return layer;
  }

  return {
    circleMarker: (latLng: [number, number], options: Record<string, unknown>) =>
      createLayer("circleMarker", latLng, options),
    divIcon: (options: Record<string, unknown>) => ({
      options,
      type: "divIcon",
    }),
    getLayerGroups: () => layerGroups,
    getMaps: () => maps,
    imageOverlay: (_url: string, _bounds: unknown, options: Record<string, unknown>) =>
      createLayer("imageOverlay", undefined, options),
    layerGroup: () => new MockLayerGroup(),
    map: () => new MockMap(),
    marker: (latLng: [number, number], options: Record<string, unknown>) =>
      createLayer("marker", latLng, options),
    polygon: (latLngs: unknown, options: Record<string, unknown>) =>
      createLayer("polygon", undefined, options, latLngs),
    polyline: (latLngs: unknown, options: Record<string, unknown>) =>
      createLayer("polyline", undefined, options, latLngs),
    reset: () => {
      maps.length = 0;
      layerGroups.length = 0;
    },
    tileLayer: () => ({
      addTo() {
        return this;
      },
    }),
  };
});

vi.mock("flat", () => flatMock);

// Clustering is owned by the Rust aggregation runtime; these tests use its grid test double.
beforeEach(() => {
  setMapsAggregationWasmRuntimeForTests(createGridAggregationRuntimeForTests());
});

afterEach(() => {
  resetMapsAggregationRuntimeForTests();
  flatMock.reset();
  vi.unstubAllGlobals();
});

type MockDataset =
  | { kind: "geo-points"; points: readonly MapPoint[] }
  | { flows: readonly MapFlow[]; kind: "geo-flows" }
  | { featureCollection: GeoJsonMapSource; kind: "geojson" };

type MockLayer = {
  datasetId: string;
  kind: "geo-clusters" | "geo-flows" | "geo-heat" | "geo-points" | "geojson";
  [key: string]: unknown;
};

type MockRenderLayer = {
  kind: string;
  layerId: string;
  [key: string]: unknown;
};

type MockCompatibilityEngine = {
  addDataset: ReturnType<typeof vi.fn>;
  addLayer: ReturnType<typeof vi.fn>;
  computeFrame: ReturnType<typeof vi.fn>;
  removeDataset: ReturnType<typeof vi.fn>;
  removeLayer: ReturnType<typeof vi.fn>;
  updateLayer: ReturnType<typeof vi.fn>;
};

function createMockCompatibilityEngine(): MockCompatibilityEngine {
  const datasets = new Map<string, MockDataset>();
  const layers = new Map<string, MockLayer>();
  let nextDatasetId = 0;
  let nextLayerId = 0;

  const engine = {
    addDataset: vi.fn((dataset: MockDataset) => {
      const datasetId = `dataset-${++nextDatasetId}`;

      datasets.set(datasetId, dataset);

      return datasetId;
    }),
    addLayer: vi.fn((layer: MockLayer) => {
      const layerId = `layer-${++nextLayerId}`;

      layers.set(layerId, layer);

      return layerId;
    }),
    clear: vi.fn(() => {
      datasets.clear();
      layers.clear();
    }),
    computeFrame: vi.fn((options: { layerIds?: readonly string[]; viewport?: unknown }) => {
      const layerIds = options.layerIds ?? Array.from(layers.keys());
      const renderedLayers = layerIds.flatMap((layerId) => {
        const layer = layers.get(layerId);
        const dataset = layer ? datasets.get(layer.datasetId) : null;
        const renderedLayer =
          layer && dataset ? createMockMockRenderLayer(layerId, layer, dataset) : null;

        return renderedLayer ? [renderedLayer] : [];
      });

      return {
        layers: renderedLayers,
        stats: {
          backend: "js",
          backendImplementation: "js",
          computeMs: 0,
          datasetCount: datasets.size,
          diagnostics: [],
          layerCount: layers.size,
          renderedLayerCount: renderedLayers.length,
        },
      };
    }),
    getDatasetCount: vi.fn(() => datasets.size),
    getLayerCount: vi.fn(() => layers.size),
    hydrateFrame: vi.fn((frame: unknown) => frame),
    hydrateLayer: vi.fn((layer: unknown) => layer),
    hitTest: vi.fn(() => null),
    removeDataset: vi.fn((datasetId: string) => {
      datasets.delete(datasetId);
    }),
    removeLayer: vi.fn((layerId: string) => {
      layers.delete(layerId);
    }),
    updateDataset: vi.fn((datasetId: string, dataset: MockDataset) => {
      if (!datasets.has(datasetId)) {
        return false;
      }

      datasets.set(datasetId, dataset);

      return true;
    }),
    updateLayer: vi.fn((layerId: string, layer: MockLayer) => {
      if (!layers.has(layerId)) {
        return false;
      }

      layers.set(layerId, layer);

      return true;
    }),
  };

  return engine as unknown as MockCompatibilityEngine;
}

function createMockMockRenderLayer(
  layerId: string,
  layer: MockLayer,
  dataset: MockDataset,
): MockRenderLayer | null {
  if (layer.kind === "geo-points" && dataset.kind === "geo-points") {
    return {
      bounds: null,
      datasetId: layer.datasetId,
      features: dataset.points.map((point, sourceIndex) => ({
        id: point.id ?? `point-${sourceIndex}`,
        label: point.label ?? point.id ?? `Point ${sourceIndex + 1}`,
        latitude: point.latitude,
        longitude: point.longitude,
        metrics: point.metrics ?? {},
        properties: point.properties ?? {},
        sourceIndex,
      })),
      kind: "geo-points",
      layerId,
    };
  }

  if (layer.kind === "geo-clusters" && dataset.kind === "geo-points") {
    return {
      aggregation: {
        features: dataset.points.map((point, sourceIndex) => ({
          coordinates: [point.longitude, point.latitude],
          kind: "point",
          metrics: point.metrics ?? {},
          point: {
            id: point.id ?? `point-${sourceIndex}`,
            label: point.label ?? point.id ?? `Point ${sourceIndex + 1}`,
            latitude: point.latitude,
            longitude: point.longitude,
            metrics: point.metrics ?? {},
            properties: point.properties ?? {},
            sourceIndex,
          },
        })),
        summary: {
          bounds: [-180, -90, 180, 90],
          metrics: {},
          visibleClusterCount: 0,
          visiblePointCount: dataset.points.length,
          visibleUnclusteredCount: dataset.points.length,
          zoom: 5,
        },
      },
      bounds: null,
      datasetId: layer.datasetId,
      features: dataset.points.map((point, sourceIndex) => ({
        coordinates: [point.longitude, point.latitude],
        kind: "point",
        metrics: point.metrics ?? {},
        point: {
          id: point.id ?? `point-${sourceIndex}`,
          label: point.label ?? point.id ?? `Point ${sourceIndex + 1}`,
          latitude: point.latitude,
          longitude: point.longitude,
          metrics: point.metrics ?? {},
          properties: point.properties ?? {},
          sourceIndex,
        },
      })),
      kind: "geo-clusters",
      layerId,
    };
  }

  if (layer.kind === "geo-heat" && dataset.kind === "geo-points") {
    return {
      bounds: null,
      datasetId: layer.datasetId,
      features: dataset.points.map((point, sourceIndex) => ({
        coordinates: [point.longitude, point.latitude],
        id: point.id ?? `heat-${sourceIndex}`,
        label: point.label ?? point.id ?? `Heat ${sourceIndex + 1}`,
        metrics: point.metrics ?? {},
        point: {
          id: point.id ?? `point-${sourceIndex}`,
          label: point.label ?? point.id ?? `Point ${sourceIndex + 1}`,
          latitude: point.latitude,
          longitude: point.longitude,
          metrics: point.metrics ?? {},
          properties: point.properties ?? {},
          sourceIndex,
        },
        pointCount: 1,
        rawWeight: 1,
        value: 0.5,
      })),
      kind: "geo-heat",
      layerId,
      maxWeight: 1,
    };
  }

  if (layer.kind === "geo-flows" && dataset.kind === "geo-flows") {
    return {
      aggregation: {
        features: [],
        summary: {
          bounds: null,
          maxWeight: 1,
          metrics: {},
          viewportBounds: [-180, -90, 180, 90],
          visibleFlowCount: dataset.flows.length,
          zoom: 5,
        },
      },
      bounds: null,
      datasetId: layer.datasetId,
      features: dataset.flows.map((flow, sourceIndex) => ({
        flow: {
          from: flow.from,
          id: flow.id ?? `flow-${sourceIndex}`,
          label: flow.label ?? flow.id ?? `Flow ${sourceIndex + 1}`,
          metrics: flow.metrics ?? {},
          properties: flow.properties ?? {},
          sourceIndex,
          to: flow.to,
        },
        rawWeight: 1,
        value: 0.5,
      })),
      kind: "geo-flows",
      layerId,
    };
  }

  if (layer.kind === "geojson" && dataset.kind === "geojson") {
    const featureCollection = dataset.featureCollection as GeoJsonMapSource;

    return {
      bounds: null,
      datasetId: layer.datasetId,
      featureCollection,
      featureCount: featureCollection.features.length,
      kind: "geojson",
      layerId,
      viewport: {
        bounds: null,
        featureCollection,
        featureCount: featureCollection.features.length,
        viewportBounds: [-180, -90, 180, 90],
        zoom: 5,
      },
    };
  }

  return null;
}

describe("@moritzbrantner/maps additional map kinds", () => {
  test("disposes replaced and unmounted ClusteredMap aggregation indexes", async () => {
    const grid = createGridAggregationRuntimeForTests();
    const disposed: string[] = [];
    setMapsAggregationWasmRuntimeForTests({
      createIndex(points, options) {
        const index = grid.createIndex(points, options);
        return {
          ...index,
          dispose() {
            disposed.push(points.map((point) => point.id).join(","));
          },
        };
      },
    });
    const view = (ids: string[]) => (
      <ClusteredMap
        defaultViewState={{ center: [-74, 40], zoom: 3 }}
        fitToData={false}
        mapLabel="Disposed cluster indexes"
        points={ids.map((id, index) => ({ id, latitude: 40 + index * 0.01, longitude: -74 }))}
        showAttributionControl={false}
      />
    );

    const { rerender, unmount } = render(view(["a", "b"]));
    await act(async () => {
      await Promise.resolve();
    });
    rerender(view(["a", "b", "c"]));
    await waitFor(() => expect(disposed).toContain("a,b"));
    expect(disposed).not.toContain("a,b,c");

    unmount();
    await waitFor(() => expect(disposed).toContain("a,b,c"));
  });

  test("disposes every aggregation index a Strict Mode ClusteredMap creates", async () => {
    const grid = createGridAggregationRuntimeForTests();
    let created = 0;
    let disposedCount = 0;
    setMapsAggregationWasmRuntimeForTests({
      createIndex(points, options) {
        created += 1;
        return {
          ...grid.createIndex(points, options),
          dispose() {
            disposedCount += 1;
          },
        };
      },
    });

    const { unmount } = render(
      <StrictMode>
        <ClusteredMap
          defaultViewState={{ center: [-74, 40], zoom: 3 }}
          fitToData={false}
          mapLabel="Strict cluster indexes"
          points={[{ id: "a", latitude: 40, longitude: -74 }]}
          showAttributionControl={false}
        />
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(created).toBeGreaterThan(0);
    expect(disposedCount).toBe(created - 1);

    unmount();
    await waitFor(() => expect(disposedCount).toBe(created));
  });

  test("clusters a ClusteredMap once the Rust aggregation runtime becomes ready", async () => {
    resetMapsAggregationRuntimeForTests();
    const onViewportAggregationChange = vi.fn();

    render(
      <ClusteredMap
        defaultViewState={{ center: [-74, 40], zoom: 3 }}
        fitToData={false}
        mapLabel="Clusters after runtime readiness"
        onViewportAggregationChange={onViewportAggregationChange}
        points={[
          { id: "store-1", latitude: 40, longitude: -74 },
          { id: "store-2", latitude: 40.01, longitude: -74.01 },
        ]}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(onViewportAggregationChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ visibleClusterCount: 0, visibleUnclusteredCount: 2 }),
      );
    });

    act(() => {
      setMapsAggregationWasmRuntimeForTests(createGridAggregationRuntimeForTests());
    });

    await waitFor(() => {
      expect(onViewportAggregationChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ visibleClusterCount: 1, visiblePointCount: 2 }),
      );
    });
  });

  test("creates point-map features from valid points", () => {
    const features = createPointMapFeatures([
      {
        id: "berlin",
        label: "Berlin",
        latitude: 52.52,
        longitude: 13.405,
      },
      {
        id: "invalid",
        latitude: Number.NaN,
        longitude: 0,
      },
    ]);

    expect(features).toMatchObject([
      {
        coordinates: [13.405, 52.52],
        point: {
          id: "berlin",
          label: "Berlin",
        },
      },
    ]);
  });

  test("creates scaled bubble-map features from metrics", () => {
    const points: MapPoint[] = [
      {
        id: "small",
        latitude: 10,
        longitude: 20,
        metrics: {
          demand: 25,
        },
      },
      {
        id: "large",
        latitude: 20,
        longitude: 40,
        metrics: {
          demand: 100,
        },
      },
    ];
    const features = createBubbleMapFeatures(points, {
      maxRadius: 30,
      minRadius: 6,
      weightMetric: "demand",
    });

    expect(features).toMatchObject([
      {
        rawValue: 25,
        value: 0.25,
      },
      {
        rawValue: 100,
        radius: 30,
        value: 1,
      },
    ]);
    expect(features[0]?.radius).toBe(18);
  });

  test("creates scaled flow-map features from metrics", () => {
    const flows: MapFlow[] = [
      {
        id: "berlin-paris",
        from: [13.405, 52.52],
        to: [2.3522, 48.8566],
        metrics: {
          trips: 16,
        },
      },
    ];

    expect(
      createFlowMapFeatures(flows, {
        maxWidth: 10,
        minWidth: 2,
        weightMetric: "trips",
      }),
    ).toMatchObject([
      {
        flow: {
          id: "berlin-paris",
        },
        rawValue: 16,
        value: 1,
        width: 10,
      },
    ]);
  });

  test("creates configurable flow path curves", () => {
    const feature: FlowLayerFeature = {
      flow: {
        from: [-74, 40],
        id: "nyc-boston",
        label: "NYC to Boston",
        metrics: {},
        properties: {},
        to: [-71, 42],
      },
      rawValue: 9,
      value: 1,
      width: 8,
    };
    const path = createFlowPathCoordinates(feature, {
      bend: 0.34,
      direction: "clockwise",
      segments: 12,
      type: "s-curve",
    });

    expect(path).toHaveLength(12);
    expect(path[0]).toEqual([-74, 40]);
    expect(path.at(-1)).toEqual([-71, 42]);
    expect(path[3]?.[0]).not.toBeCloseTo(-74 + (3 / 11) * 3);
  });

  test("creates renderable GeoJSON layer features from supported geometries", () => {
    const features = createGeoJsonLayerFeatures({
      features: [
        {
          geometry: {
            coordinates: [-74, 40],
            type: "Point",
          },
          id: "point-a",
          properties: {
            label: "Point A",
          },
          type: "Feature",
        },
        {
          geometry: {
            coordinates: [
              [-74, 40],
              [-71, 42],
            ],
            type: "LineString",
          },
          id: "line-a",
          type: "Feature",
        },
        {
          geometry: {
            coordinates: [
              [
                [-74, 40],
                [-71, 40],
                [-71, 42],
                [-74, 40],
              ],
            ],
            type: "Polygon",
          },
          id: "polygon-a",
          type: "Feature",
        },
      ],
      type: "FeatureCollection",
    });

    expect(features.map((feature) => feature.geometry.type)).toEqual([
      "Point",
      "LineString",
      "Polygon",
    ]);
  });

  test("creates map points, flows, bounds, and overlays from GeoJSON", () => {
    const collection: GeoJsonMapSource = {
      features: [
        {
          geometry: {
            coordinates: [
              [-74, 40],
              [-71, 42],
            ],
            type: "MultiPoint" as const,
          },
          id: "stores",
          properties: {
            demand: 8,
            label: "Stores",
          },
          type: "Feature" as const,
        },
        {
          geometry: {
            coordinates: [
              [-74, 40],
              [-73, 41],
              [-71, 42],
            ],
            type: "LineString" as const,
          },
          id: "route",
          properties: {
            trips: 12,
          },
          type: "Feature" as const,
        },
        {
          geometry: {
            coordinates: [
              [
                [-75, 39],
                [-70, 39],
                [-70, 43],
                [-75, 39],
              ],
            ],
            type: "Polygon" as const,
          },
          id: "zone",
          type: "Feature" as const,
        },
      ],
      type: "FeatureCollection" as const,
    };

    expect(createMapPointsFromGeoJson(collection, { metricKeys: ["demand"] })).toMatchObject([
      {
        id: "stores:part-0",
        latitude: 40,
        longitude: -74,
        metrics: {
          demand: 8,
        },
      },
      {
        id: "stores:part-1",
        latitude: 42,
        longitude: -71,
      },
    ]);
    expect(createMapFlowsFromGeoJson(collection, { metricKeys: ["trips"] })).toMatchObject([
      {
        from: [-74, 40],
        id: "route",
        metrics: {
          trips: 12,
        },
        to: [-71, 42],
      },
    ]);
    expect(getBoundsFromGeoJson(collection)).toEqual([-75, 39, -70, 43]);
    expect(
      createGeoJsonOverlayFeatureCollection(collection, {
        target: "point",
      }).features.map((feature) => feature.geometry?.type),
    ).toEqual(["LineString", "Polygon"]);
    expect(
      createGeoJsonOverlayFeatureCollection(collection, {
        target: "flow",
      }).features.map((feature) => feature.id),
    ).toEqual(["stores", "route", "zone"]);
  });

  test("renders flat point markers with Flat", async () => {
    render(
      <PointMap
        mapLabel="Store points"
        pointColor="#dc2626"
        points={[
          {
            id: "store-1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Store points").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers).toMatchObject([
      {
        latLng: [40, -74],
        options: {
          className: "mb-maps__point-marker",
          fillColor: "#dc2626",
        },
        type: "circleMarker",
      },
    ]);
  });

  test("keeps flat point markers mounted while hovering", async () => {
    render(
      <PointMap
        mapLabel="Hoverable store points"
        points={[
          {
            id: "store-1",
            label: "Store 1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        renderFeatureTooltip={(feature) => feature.point.label}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Hoverable store points").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers[0];

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("Store 1")).toBeTruthy();
    expect(group?.layers[0]).toBe(marker);
  });

  test("keeps flat cluster markers mounted while hovering", async () => {
    render(
      <ClusteredMap
        mapLabel="Hoverable store clusters"
        points={[
          {
            id: "store-1",
            latitude: 40,
            longitude: -74,
          },
          {
            id: "store-2",
            latitude: 40.01,
            longitude: -74.01,
          },
        ]}
        renderFeatureTooltip={(feature) =>
          feature.kind === "cluster" ? feature.pointCountAbbreviated : feature.point.label
        }
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Hoverable store clusters").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers.find(
      (layer) => layer.options?.className === "mb-maps__cluster-marker",
    );

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("2")).toBeTruthy();
    expect(
      group?.layers.find((layer) => hasLayerClassName(layer, "mb-maps__cluster-marker")),
    ).toBe(marker);
  });

  test("keeps flat GeoJSON polygon layers mounted while hovering", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Hoverable GeoJSON"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            type: "FeatureCollection",
            features: [
              {
                id: "zone-1",
                type: "Feature",
                properties: { label: "Zone 1" },
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [-75, 39],
                      [-73, 39],
                      [-73, 41],
                      [-75, 41],
                      [-75, 39],
                    ],
                  ],
                },
              },
            ],
          }}
          renderFeatureTooltip={(feature) => String(feature.properties.label)}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Hoverable GeoJSON").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const polygon = group?.layers.find((layer) =>
      hasLayerClassName(layer, "mb-maps__geojson-feature"),
    );

    await act(async () => {
      polygon?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("Zone 1")).toBeTruthy();
    expect(
      group?.layers.find((layer) =>
        hasLayerClassName(layer, "mb-maps__geojson-feature"),
      ),
    ).toBe(polygon);
  });

  test("closes a flat point popup when its point leaves the layer or is deselected", async () => {
    const points = [
      { id: "store-1", label: "Store 1", latitude: 40, longitude: -74 },
      { id: "store-2", label: "Store 2", latitude: 41, longitude: -73 },
    ];
    const renderMap = (visible: typeof points, selectedFeatureId: string | null) => (
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Retiring point popups"
        showAttributionControl={false}
      >
        <PointLayer
          points={visible}
          renderFeaturePopup={(feature) => `Popup ${feature.point.label}`}
          selectedFeatureId={selectedFeatureId}
        />
      </MapView>
    );
    const { rerender } = render(renderMap(points, null));

    await waitFor(() => {
      expect(screen.getByLabelText("Retiring point popups").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const clickMarker = async (index: number) => {
      const markers = flatMock
        .getLayerGroups()[0]!
        .layers.filter((layer) => hasLayerClassName(layer, "mb-maps__point-marker"));

      await act(async () => {
        markers[index]?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
      });
    };

    // A controlled selection that selected the popup's point and then clears closes it.
    await clickMarker(0);
    expect(screen.getByText("Popup Store 1")).toBeTruthy();
    await act(async () => {
      rerender(renderMap(points, "store-1"));
    });
    expect(screen.getByText("Popup Store 1")).toBeTruthy();
    await act(async () => {
      rerender(renderMap(points, null));
    });
    expect(screen.queryByText("Popup Store 1")).toBeNull();

    // A popup whose point is no longer in the layer closes; another point's popup stays.
    await clickMarker(1);
    expect(screen.getByText("Popup Store 2")).toBeTruthy();
    await act(async () => {
      rerender(renderMap([points[1]!], null));
    });
    expect(screen.getByText("Popup Store 2")).toBeTruthy();
    await act(async () => {
      rerender(renderMap([points[0]!], null));
    });
    expect(screen.queryByText("Popup Store 2")).toBeNull();
  });

  test("clears flat GeoJSON hover and popup when the feature leaves the layer", async () => {
    const onHoveredFeatureIdChange = vi.fn();
    const zone = (id: string, west: number) => ({
      geometry: {
        coordinates: [
          [
            [west, 39],
            [west + 2, 39],
            [west + 2, 41],
            [west, 41],
            [west, 39],
          ],
        ],
        type: "Polygon" as const,
      },
      id,
      properties: { label: `Zone ${id}` },
      type: "Feature" as const,
    });
    const renderMap = (ids: string[]) => (
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Retiring GeoJSON overlays"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            features: ids.map((id, index) => zone(id, -75 + index * 3)),
            type: "FeatureCollection",
          }}
          onHoveredFeatureIdChange={onHoveredFeatureIdChange}
          renderFeaturePopup={(feature) => `Popup ${String(feature.properties.label)}`}
          renderFeatureTooltip={(feature) => `Tooltip ${String(feature.properties.label)}`}
        />
      </MapView>
    );
    const { rerender } = render(renderMap(["a", "b"]));

    await waitFor(() => {
      expect(
        screen.getByLabelText("Retiring GeoJSON overlays").getAttribute("data-map-ready"),
      ).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const polygons = flatMock
      .getLayerGroups()[0]!
      .layers.filter((layer) => hasLayerClassName(layer, "mb-maps__geojson-feature"));

    await act(async () => {
      polygons[0]?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });
    await act(async () => {
      polygons[1]?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 220, y: 160 } });
    });
    expect(screen.getByText("Popup Zone a")).toBeTruthy();
    expect(screen.getByText("Tooltip Zone b")).toBeTruthy();

    // The hovered feature leaves: MapLibre fires no `mouseleave` for a removed layer.
    await act(async () => {
      rerender(renderMap(["a"]));
    });
    expect(screen.getByText("Popup Zone a")).toBeTruthy();
    expect(screen.queryByText("Tooltip Zone b")).toBeNull();
    expect(onHoveredFeatureIdChange).toHaveBeenLastCalledWith(
      null,
      expect.objectContaining({ source: "clear" }),
    );

    await act(async () => {
      rerender(renderMap([]));
    });
    expect(screen.queryByText("Popup Zone a")).toBeNull();
  });

  test("clears flat cluster hover tooltip on click", async () => {
    render(
      <ClusteredMap
        mapLabel="Clickable store clusters"
        points={[
          {
            id: "store-1",
            latitude: 40,
            longitude: -74,
          },
          {
            id: "store-2",
            latitude: 40.01,
            longitude: -74.01,
          },
        ]}
        renderFeatureTooltip={(feature) =>
          feature.kind === "cluster"
            ? `${feature.pointCountAbbreviated} stores`
            : feature.point.label
        }
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Clickable store clusters").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const marker = flatMock
      .getLayerGroups()[0]
      ?.layers.find((layer) => layer.options?.className === "mb-maps__cluster-marker");

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("2 stores")).toBeTruthy();

    await act(async () => {
      marker?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.queryByText("2 stores")).toBeNull();

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.queryByText("2 stores")).toBeNull();
  });

  test("clears flat cluster hover tooltip when the map moves", async () => {
    render(
      <ClusteredMap
        mapLabel="Moving store clusters"
        points={[
          {
            id: "store-1",
            latitude: 40,
            longitude: -74,
          },
          {
            id: "store-2",
            latitude: 40.01,
            longitude: -74.01,
          },
        ]}
        renderFeatureTooltip={(feature) =>
          feature.kind === "cluster"
            ? `${feature.pointCountAbbreviated} stores`
            : feature.point.label
        }
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Moving store clusters").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const map = flatMock.getMaps()[0];
    const marker = flatMock
      .getLayerGroups()[0]
      ?.layers.find((layer) => layer.options?.className === "mb-maps__cluster-marker");

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("2 stores")).toBeTruthy();

    await act(async () => {
      map?.handlers.get("movestart")?.[0]?.();
    });

    expect(screen.queryByText("2 stores")).toBeNull();
  });

  test("keeps unchanged flat point markers mounted after zoom end", async () => {
    render(
      <PointMap
        fitToData={false}
        mapLabel="Zoomable store points"
        points={[
          {
            id: "store-1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Zoomable store points").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const map = flatMock.getMaps()[0];
    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    await act(async () => {
      if (map) {
        map.zoom = 6;
      }
      map?.handlers.get("moveend")?.[0]?.();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(marker);
  });

  test("keeps flat GeoJSON layers mounted after zoom end", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Zoomable GeoJSON"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            type: "FeatureCollection",
            features: [
              {
                id: "zone-1",
                type: "Feature",
                properties: {},
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [-75, 39],
                      [-73, 39],
                      [-73, 41],
                      [-75, 41],
                      [-75, 39],
                    ],
                  ],
                },
              },
            ],
          }}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Zoomable GeoJSON").getAttribute("data-map-ready")).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const map = flatMock.getMaps()[0];
    const group = flatMock.getLayerGroups()[0];
    const layer = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    await act(async () => {
      if (map) {
        map.zoom = 6;
      }
      map?.handlers.get("moveend")?.[0]?.();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(layer);
  });

  test("keeps flat flow layers mounted after zoom end", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Zoomable flows"
        showAttributionControl={false}
      >
        <FlowLayer
          flows={[
            {
              from: [-74, 40],
              id: "route-1",
              metrics: { trips: 10 },
              to: [-73, 41],
            },
          ]}
          showEndpoints={false}
          weightMetric="trips"
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Zoomable flows").getAttribute("data-map-ready")).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const map = flatMock.getMaps()[0];
    const group = flatMock.getLayerGroups()[0];
    const layer = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    await act(async () => {
      if (map) {
        map.zoom = 6;
      }
      map?.handlers.get("moveend")?.[0]?.();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(layer);
  });

  test("draws flat point labels above their markers", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Labeled points"
        showAttributionControl={false}
      >
        <PointLayer
          getPointLabel={(feature) => (feature.point.id === "store-1" ? "S<1>" : null)}
          points={[
            { id: "store-1", latitude: 40, longitude: -74 },
            { id: "store-2", latitude: 41, longitude: -73 },
          ]}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Labeled points").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers).toMatchObject([
      { latLng: [40, -74], type: "circleMarker" },
      {
        latLng: [40, -74],
        options: {
          icon: { options: { className: "mb-maps__cluster-count", html: "S&lt;1&gt;" } },
          interactive: false,
        },
        type: "marker",
      },
      { latLng: [41, -73], type: "circleMarker" },
    ]);
  });

  test("keeps equivalent flat point marker rerenders mounted once", async () => {
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Stable point rerender"
        showAttributionControl={false}
      >
        <PointLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Stable point rerender").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Stable point rerender"
        showAttributionControl={false}
      >
        <PointLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers).toHaveLength(1);
    expect(group?.layers[0]).toBe(marker);
  });

  test("updates flat point marker coordinates in place", async () => {
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Moving point rerender"
        showAttributionControl={false}
      >
        <PointLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Moving point rerender").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers[0];

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Moving point rerender"
        showAttributionControl={false}
      >
        <PointLayer points={[{ id: "store-1", latitude: 41, longitude: -73 }]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.layers).toHaveLength(1);
    expect(group?.layers[0]).toBe(marker);
    expect(group?.layers[0]?.latLng).toEqual([41, -73]);
  });

  test("removes stale flat point markers when features disappear", async () => {
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Point deletion"
        showAttributionControl={false}
      >
        <PointLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Point deletion").getAttribute("data-map-ready")).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];

    expect(group?.layers).toHaveLength(1);

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Point deletion"
        showAttributionControl={false}
      >
        <PointLayer points={[]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.layers).toHaveLength(0);
  });

  test("keeps equivalent cluster layer rerenders mounted and removes stale entries", async () => {
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Cluster reconciler"
        showAttributionControl={false}
      >
        <ClusterLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Cluster reconciler").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const marker = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Cluster reconciler"
        showAttributionControl={false}
      >
        <ClusterLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(marker);

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Cluster reconciler"
        showAttributionControl={false}
      >
        <ClusterLayer points={[]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.layers).toHaveLength(0);
  });

  test("keeps equivalent flow layer rerenders mounted and removes stale entries", async () => {
    const flow = { from: [-74, 40], id: "flow-1", to: [-73, 41] } satisfies MapFlow;
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Flow reconciler"
        showAttributionControl={false}
      >
        <FlowLayer flows={[flow]} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Flow reconciler").getAttribute("data-map-ready")).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const line = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Flow reconciler"
        showAttributionControl={false}
      >
        <FlowLayer flows={[flow]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(line);

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Flow reconciler"
        showAttributionControl={false}
      >
        <FlowLayer flows={[]} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.layers).toHaveLength(0);
  });

  test("keeps equivalent GeoJSON layer rerenders mounted and removes stale entries", async () => {
    const source: GeoJsonMapSource = {
      features: [
        {
          geometry: { coordinates: [-74, 40], type: "Point" },
          properties: {},
          type: "Feature",
        },
      ],
      type: "FeatureCollection",
    };
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="GeoJSON reconciler"
        showAttributionControl={false}
      >
        <GeoJsonLayer featureCollection={source} />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("GeoJSON reconciler").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = flatMock.getLayerGroups()[0];
    const point = group?.layers[0];
    const initialClearCount = group?.clearCount ?? 0;

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="GeoJSON reconciler"
        showAttributionControl={false}
      >
        <GeoJsonLayer featureCollection={source} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.clearCount).toBe(initialClearCount);
    expect(group?.layers[0]).toBe(point);

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="GeoJSON reconciler"
        showAttributionControl={false}
      >
        <GeoJsonLayer featureCollection={{ features: [], type: "FeatureCollection" }} />
      </MapView>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(group?.layers).toHaveLength(0);
  });

  test("renders multiple flat layers of the same kind independently", async () => {
    const { rerender } = render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        mapLabel="Composed layers"
        showAttributionControl={false}
      >
        <PointLayer
          layerId="stores"
          pointColor="#dc2626"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
        <PointLayer
          layerId="warehouses"
          pointColor="#2563eb"
          points={[{ id: "warehouse-1", latitude: 42, longitude: -71 }]}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Composed layers").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers[0]).toMatchObject({
      options: {
        fillColor: "#dc2626",
      },
    });
    expect(flatMock.getLayerGroups()[1]?.layers[0]).toMatchObject({
      options: {
        fillColor: "#2563eb",
      },
    });

    rerender(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        mapLabel="Composed layers"
        showAttributionControl={false}
      >
        <PointLayer
          layerId="stores"
          pointColor="#16a34a"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      </MapView>,
    );

    await waitFor(() => {
      const layers = flatMock.getLayerGroups().flatMap((group) => group.layers);

      expect(layers).toEqual([
        expect.objectContaining({
          options: expect.objectContaining({
            fillColor: "#16a34a",
          }),
        }),
      ]);
    });
  });

  test("renders layer and overlay slots across map displays", async () => {
    render(
      <MapView
        initialViewState={{ center: [-74, 40], zoom: 2 }}
        mapDisplay="globe"
        mapLabel="Modular map"
      >
        <MapLayers>
          <PointLayer points={[{ id: "store-1", latitude: 40, longitude: -74 }]} />
        </MapLayers>
        <MapControls aria-label="Map controls">
          <button type="button">Reset</button>
        </MapControls>
        <MapLegend aria-label="Demand legend">
          <span>Demand</span>
        </MapLegend>
      </MapView>,
    );

    const map = screen.getByLabelText("Modular map");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(flatMock.getLayerGroups().flatMap((group) => group.layers)).toEqual([
        expect.objectContaining({
          options: expect.objectContaining({
            className: "mb-maps__point-marker",
          }),
        }),
      ]);
    });
    expect(screen.getByLabelText("Map controls")).toBeTruthy();
    expect(screen.getByLabelText("Demand legend")).toBeTruthy();
    expect(map.querySelector(".mb-maps__overlays")?.textContent).toContain("Reset");
  });

  test("renders overlay components inside convenience maps", async () => {
    render(
      <PointMap
        initialViewState={{ center: [-74, 40], zoom: 2 }}
        mapDisplay="globe"
        mapLabel="Point map with legend"
        points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
      >
        <MapLegend aria-label="Store legend">Stores</MapLegend>
      </PointMap>,
    );

    const map = screen.getByLabelText("Point map with legend");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(flatMock.getLayerGroups().flatMap((group) => group.layers)).toEqual([
        expect.objectContaining({
          options: expect.objectContaining({
            className: "mb-maps__point-marker",
          }),
        }),
      ]);
    });
    expect(screen.getByLabelText("Store legend")).toBeTruthy();
  });

  test("renders built-in legend components", () => {
    render(
      <MapView mapDisplay="globe" mapLabel="Legend map">
        <MapColorRampLegend
          aria-label="Temperature legend"
          stops={[
            [0, "#2563eb"],
            [10, "#22c55e"],
          ]}
          title="Temperature"
        />
        <MapSizeLegend
          aria-label="Demand size legend"
          getRadius={(value) => value}
          title="Demand"
          values={[4, 8]}
        />
        <MapCategoryLegend
          aria-label="Category legend"
          items={[{ color: "#dc2626", label: "Delayed" }]}
          title="Status"
        />
        <MapFlowLegend
          aria-label="Flow legend"
          getWidth={(value) => value}
          title="Trips"
          values={[2, 6]}
        />
      </MapView>,
    );

    expect(screen.getByText("Temperature")).toBeTruthy();
    expect(
      screen.getByLabelText("Temperature legend").querySelector(".mb-maps__legend-ramp"),
    ).toBeTruthy();
    expect(screen.getByText("Delayed")).toBeTruthy();
    expect(screen.getByText("Trips")).toBeTruthy();
  });

  test("applies controlled hovered feature id to flat point layers", async () => {
    render(
      <MapView fitToData={false} mapLabel="Controlled hover map" showAttributionControl={false}>
        <PointLayer
          hoveredFeatureId="store-1"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Controlled hover map").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    expect(flatMock.getLayerGroups()[0]?.layers[0]?.options?.className).toContain(
      "mb-maps__feature--hovered",
    );
  });

  test("reports controlled hover and selection id changes", async () => {
    const onFeatureHover = vi.fn();
    const onFeatureSelect = vi.fn();
    const onHoveredFeatureIdChange = vi.fn();
    const onSelectedFeatureIdChange = vi.fn();

    render(
      <MapView fitToData={false} mapLabel="Interactive id map" showAttributionControl={false}>
        <PointLayer
          onFeatureHover={onFeatureHover}
          onFeatureSelect={onFeatureSelect}
          onHoveredFeatureIdChange={onHoveredFeatureIdChange}
          onSelectedFeatureIdChange={onSelectedFeatureIdChange}
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Interactive id map").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const marker = flatMock.getLayerGroups()[0]?.layers[0];

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
      marker?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(onFeatureHover).toHaveBeenCalledWith(
      expect.objectContaining({
        point: expect.objectContaining({ id: "store-1" }),
      }),
    );
    expect(onHoveredFeatureIdChange).toHaveBeenCalledWith(
      "store-1",
      expect.objectContaining({
        featureId: "store-1",
        source: "hover",
      }),
    );
    expect(onFeatureSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        point: expect.objectContaining({ id: "store-1" }),
      }),
    );
    expect(onSelectedFeatureIdChange).toHaveBeenCalledWith(
      "store-1",
      expect.objectContaining({
        featureId: "store-1",
        source: "click",
      }),
    );
  });

  test("keeps engine datasets registered when parents re-render with the same data reference", async () => {
    const engine = createMockCompatibilityEngine();
    const points = [{ id: "store-1", latitude: 40, longitude: -74 }];
    const { rerender } = render(
      <MapEngineProvider backend={{ finance: "js", geo: "js", xy: "js" }} engine={engine}>
        <MapDataset id="stores" kind="geo-points" points={points} />
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(engine.addDataset).toHaveBeenCalledTimes(1);
    });

    rerender(
      <MapEngineProvider backend={{ finance: "js", geo: "js", xy: "js" }} engine={engine}>
        <MapDataset id="stores" kind="geo-points" points={points} />
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(engine.addDataset).toHaveBeenCalledTimes(1);
    });
    expect(engine.removeDataset).not.toHaveBeenCalled();
  });

  describe("a controlled camera on MapLibre", () => {
    type Camera = import("./map-display").MapViewState;
    const paris: Camera = { bearing: 0, center: [2.35, 48.86], pitch: 0, zoom: 7 };
    const berlin: Camera = { bearing: 0, center: [13.4, 52.52], pitch: 0, zoom: 9 };
    const rome: Camera = { bearing: 0, center: [12.5, 41.9], pitch: 0, zoom: 8 };

    /** A Map View whose camera lives in React state, over a map whose flights take time. */
    async function mountControlledFlight() {
      let map: import("maplibre-gl").Map | null = null;
      let controller: import("./map-display").MapSurfaceController | null = null;
      let setCamera: (next: Camera) => void = () => undefined;
      function Controlled() {
        const [viewState, setViewState] = useState(paris);
        setCamera = setViewState;
        return (
          <MapView
            fitToData={false}
            flatRuntime="maplibre"
            onMapControllerReady={(next) => {
              controller = next;
            }}
            onMapReady={(next) => {
              map = next;
            }}
            onViewStateChange={setViewState}
            viewState={viewState}
          />
        );
      }
      render(<Controlled />);
      await waitFor(() => expect(map && controller).toBeTruthy());

      let flying = false;
      const flyTo = vi.spyOn(map!, "flyTo").mockImplementation(() => {
        flying = true;
        return map!;
      });
      (map as unknown as { isMoving(): boolean }).isMoving = () => flying;
      return {
        fly: (next: Camera) => act(() => controller!.flyTo(next)),
        flyTo,
        jumpTo: vi.spyOn(map!, "jumpTo"),
        land: () => {
          flying = false;
        },
        setCamera: (next: Camera) => act(() => setCamera(next)),
      };
    }

    test("lets an animated flyTo fly although React echoes its target", async () => {
      const view = await mountControlledFlight();
      view.fly(berlin);

      expect(view.flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: berlin.center }));
      expect(view.jumpTo).not.toHaveBeenCalled();
    });

    test("follows another camera the application sets mid-flight", async () => {
      const view = await mountControlledFlight();
      view.fly(berlin);
      view.setCamera(rome);

      expect(view.jumpTo).toHaveBeenLastCalledWith(
        expect.objectContaining({ center: rome.center }),
      );
    });

    test("follows the application's camera once the flight has ended", async () => {
      const view = await mountControlledFlight();
      view.fly(berlin);
      view.land();
      view.setCamera(rome);
      view.setCamera(berlin);

      expect(view.jumpTo).toHaveBeenLastCalledWith(
        expect.objectContaining({ center: berlin.center }),
      );
    });
  });

  test("keeps engine layers registered across flat viewport renders", async () => {
    const engine = createMockCompatibilityEngine();
    const points = [{ id: "store-1", latitude: 40, longitude: -74 }];
    let controller: import("./map-display").MapSurfaceController | null = null;

    const { unmount } = render(
      <MapEngineProvider engine={engine}>
        <MapView
          fitToData={false}
          mapLabel="Engine stable layer map"
          onMapControllerReady={(nextController) => {
            controller = nextController;
          }}
          showAttributionControl={false}
        >
          <MapDataset id="stores" kind="geo-points" points={points} />
          <GeoPointLayer datasetId="stores" />
        </MapView>
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Engine stable layer map").getAttribute("data-map-ready")).toBe(
        "true",
      );
      expect(engine.addLayer).toHaveBeenCalledTimes(1);
      expect(flatMock.getLayerGroups()[0]?.layers).toHaveLength(1);
    });

    const computeCount = engine.computeFrame.mock.calls.length;

    act(() => {
      controller?.setViewState({ center: [-73, 41], zoom: 6 });
    });

    await waitFor(() => {
      expect(engine.computeFrame.mock.calls.length).toBeGreaterThan(computeCount);
    });
    expect(engine.addLayer).toHaveBeenCalledTimes(1);
    expect(engine.removeLayer).not.toHaveBeenCalled();

    unmount();

    expect(engine.removeLayer).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      dataset: (
        <MapDataset
          id="engine-dataset"
          kind="geo-points"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      ),
      layer: <GeoClusterLayer datasetId="engine-dataset" />,
      label: "clusters",
    },
    {
      dataset: (
        <MapDataset
          id="engine-dataset"
          kind="geo-points"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      ),
      layer: <GeoPointLayer datasetId="engine-dataset" />,
      label: "points",
    },
    {
      dataset: (
        <MapDataset
          id="engine-dataset"
          kind="geo-points"
          points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
        />
      ),
      layer: <GeoHeatLayer datasetId="engine-dataset" />,
      label: "heat",
    },
    {
      dataset: (
        <MapDataset
          id="engine-dataset"
          kind="geo-flows"
          flows={[{ from: [-74, 40], id: "flow-1", to: [-73, 41] }]}
        />
      ),
      layer: <GeoFlowLayer datasetId="engine-dataset" />,
      label: "flows",
    },
    {
      dataset: (
        <MapDataset
          featureCollection={{
            features: [
              {
                geometry: { coordinates: [-74, 40], type: "Point" },
                id: "geojson-1",
                properties: {},
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
          id="engine-dataset"
          kind="geojson"
        />
      ),
      layer: <EngineGeoJsonLayer datasetId="engine-dataset" />,
      label: "geojson",
    },
  ])(
    "re-renders engine-backed flat $label layers on pan and zoom",
    async ({ dataset, layer, label }) => {
      const engine = createMockCompatibilityEngine();
      let controller: import("./map-display").MapSurfaceController | null = null;

      render(
        <MapEngineProvider engine={engine}>
          <MapView
            fitToData={false}
            mapLabel={`Engine ${label} viewport map`}
            onMapControllerReady={(nextController) => {
              controller = nextController;
            }}
            showAttributionControl={false}
          >
            {dataset}
            {layer}
          </MapView>
        </MapEngineProvider>,
      );

      await waitFor(() => {
        expect(
          screen.getByLabelText(`Engine ${label} viewport map`).getAttribute("data-map-ready"),
        ).toBe("true");
        expect(engine.computeFrame).toHaveBeenCalled();
      });

      const computeCount = engine.computeFrame.mock.calls.length;

      act(() => {
        controller?.setViewState({ center: [-72, 42], zoom: 7 });
      });

      await waitFor(() => {
        expect(engine.computeFrame.mock.calls.length).toBeGreaterThan(computeCount);
      });
    },
  );

  test("routes flat engine point interactions through the map surface", async () => {
    const engine = createMockCompatibilityEngine();
    const onFeatureContextMenu = vi.fn();
    const onFeatureHover = vi.fn();
    const onFeatureSelect = vi.fn();

    render(
      <MapEngineProvider engine={engine}>
        <MapView fitToData={false} mapLabel="Engine interactions" showAttributionControl={false}>
          <MapDataset
            id="stores"
            kind="geo-points"
            points={[{ id: "store-1", latitude: 40, longitude: -74 }]}
          />
          <GeoPointLayer
            datasetId="stores"
            hoveredFeatureId="store-1"
            onFeatureContextMenu={onFeatureContextMenu}
            onFeatureHover={onFeatureHover}
            onFeatureSelect={onFeatureSelect}
            selectedFeatureId="store-1"
          />
        </MapView>
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Engine interactions").getAttribute("data-map-ready")).toBe(
        "true",
      );
      expect(flatMock.getLayerGroups()[0]?.layers[0]).toBeTruthy();
    });

    const marker = flatMock.getLayerGroups()[0]?.layers[0];

    expect(marker?.options?.className).toContain("mb-maps__feature--hovered");
    expect(marker?.options?.className).toContain("mb-maps__feature--selected");

    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
      marker?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
      marker?.handlers.get("contextmenu")?.[0]?.({
        containerPoint: { x: 120, y: 160 },
        originalEvent: { preventDefault: vi.fn() },
      });
      marker?.handlers.get("mouseout")?.[0]?.({});
    });

    expect(onFeatureHover).toHaveBeenCalledWith(expect.objectContaining({ id: "store-1" }));
    expect(onFeatureHover).toHaveBeenCalledWith(null);
    expect(onFeatureSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "store-1" }));
    expect(onFeatureContextMenu).toHaveBeenCalledWith(expect.objectContaining({ id: "store-1" }));
  });

  test("uses current globe view state when computing engine globe layers", async () => {
    const engine = createMockCompatibilityEngine();

    render(
      <MapEngineProvider engine={engine}>
        <MapView
          initialViewState={{ center: [9, 48], zoom: 2.4 }}
          mapDisplay="globe"
          mapLabel="Engine globe map"
        >
          <MapDataset
            id="stores"
            kind="geo-points"
            points={[{ id: "store-1", latitude: 48, longitude: 9 }]}
          />
          <GeoPointLayer datasetId="stores" />
        </MapView>
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(engine.computeFrame).toHaveBeenCalledWith(
        expect.objectContaining({
          viewport: expect.objectContaining({
            center: [9, 48],
            display: "globe",
            zoom: 2.4,
          }),
        }),
      );
    });
  });

  test("computes viewport helper bounds", () => {
    expect(getMapBoundsCenter([-10, 40, 10, 50])).toEqual([0, 45]);
    expect(padMapBounds([0, 10, 1, 11], 1)).toEqual([-1, 9, 2, 12]);
    expect(mergeMapBounds([0, 0, 1, 1], [-2, 3, 4, 5])).toEqual([-2, 0, 4, 5]);
  });

  test("controller fits bounds, points, GeoJSON, and flies to view state", async () => {
    let controller: import("./map-display").MapSurfaceController | null = null;

    render(
      <MapView
        fitToData={false}
        mapLabel="Controller helper map"
        onMapControllerReady={(nextController) => {
          controller = nextController;
        }}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Controller helper map").getAttribute("data-map-ready")).toBe(
        "true",
      );
      expect(controller).toBeTruthy();
    });

    act(() => {
      controller?.fitBounds([-10, 40, 10, 50], { maxZoom: 7 });
    });
    await waitFor(() => {
      expect(controller?.getViewState().center).toEqual([0, 45]);
    });

    act(() => {
      controller?.fitPoints([{ id: "store-1", latitude: 52, longitude: 13 }]);
    });
    await waitFor(() => {
      expect(controller?.getViewState().center).toEqual([13, 52]);
    });

    act(() => {
      controller?.fitGeoJson({
        type: "FeatureCollection",
        features: [
          {
            geometry: { coordinates: [8, 48], type: "Point" },
            properties: {},
            type: "Feature",
          },
        ],
      });
    });
    await waitFor(() => {
      expect(controller?.getViewState().center).toEqual([8, 48]);
    });

    act(() => {
      controller?.flyTo({ center: [2, 3], zoom: 4 }, { animate: false });
    });
    await waitFor(() => {
      expect(controller?.getViewState()).toEqual({ center: [2, 3], zoom: 4 });
    });
  });

  test("renders GeoJSON points, lines, and polygons as flat map layers", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-73, 41], zoom: 5 }}
        mapLabel="GeoJSON layers"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            features: [
              {
                geometry: {
                  coordinates: [-74, 40],
                  type: "Point",
                },
                id: "point-a",
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [-74, 40],
                    [-71, 42],
                  ],
                  type: "LineString",
                },
                id: "line-a",
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [
                      [-74, 40],
                      [-71, 40],
                      [-71, 42],
                      [-74, 40],
                    ],
                  ],
                  type: "Polygon",
                },
                id: "polygon-a",
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("GeoJSON layers").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers.map((layer) => layer.type)).toEqual([
      "circleMarker",
      "polyline",
      "polygon",
    ]);
    expect(
      flatMock.getLayerGroups()[0]?.layers.map((layer) => layer.options?.bubblingMouseEvents),
    ).toEqual([false, false, false]);
  });

  test("keeps filtered GeoJSON features mounted without pointer handlers", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-73, 41], zoom: 5 }}
        fitToData={false}
        mapLabel="Filtered GeoJSON layers"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            features: [
              {
                geometry: {
                  coordinates: [
                    [
                      [-75, 39],
                      [-73, 39],
                      [-73, 41],
                      [-75, 41],
                      [-75, 39],
                    ],
                  ],
                  type: "Polygon",
                },
                id: "visible",
                properties: { interactive: true },
                type: "Feature",
              },
              {
                geometry: {
                  coordinates: [
                    [
                      [-72, 39],
                      [-70, 39],
                      [-70, 41],
                      [-72, 41],
                      [-72, 39],
                    ],
                  ],
                  type: "Polygon",
                },
                id: "hidden",
                properties: { interactive: false },
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
          isFeatureInteractive={(feature) => Boolean(feature.properties.interactive)}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Filtered GeoJSON layers").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const layers = flatMock.getLayerGroups()[0]?.layers ?? [];

    expect(layers).toHaveLength(2);
    expect(layers[0]?.handlers.size).toBeGreaterThan(0);
    expect(layers[1]?.handlers.size).toBe(0);
  });

  test("renders MultiPoint and GeometryCollection GeoJSON layers", async () => {
    render(
      <MapView
        defaultViewState={{ center: [-73, 41], zoom: 5 }}
        mapLabel="Collected GeoJSON layers"
        showAttributionControl={false}
      >
        <GeoJsonLayer
          featureCollection={{
            features: [
              {
                geometry: {
                  coordinates: [
                    [-74, 40],
                    [-71, 42],
                  ],
                  type: "MultiPoint",
                },
                id: "points-a",
                type: "Feature",
              },
              {
                geometry: {
                  geometries: [
                    {
                      coordinates: [
                        [-74, 40],
                        [-71, 42],
                      ],
                      type: "LineString",
                    },
                    {
                      coordinates: [
                        [
                          [-75, 39],
                          [-70, 39],
                          [-70, 43],
                          [-75, 39],
                        ],
                      ],
                      type: "Polygon",
                    },
                  ],
                  type: "GeometryCollection",
                },
                id: "collection-a",
                type: "Feature",
              },
            ],
            type: "FeatureCollection",
          }}
        />
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Collected GeoJSON layers").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    expect(flatMock.getLayerGroups()[0]?.layers.map((layer) => layer.type)).toEqual([
      "circleMarker",
      "circleMarker",
      "polyline",
      "polygon",
    ]);
  });

  test("renders PointMap from GeoJSON points with incompatible geometry overlays", async () => {
    render(
      <PointMap
        geoJson={{
          features: [
            {
              geometry: {
                coordinates: [-74, 40],
                type: "Point",
              },
              id: "store-a",
              type: "Feature",
            },
            {
              geometry: {
                coordinates: [
                  [
                    [-75, 39],
                    [-70, 39],
                    [-70, 43],
                    [-75, 39],
                  ],
                ],
                type: "Polygon",
              },
              id: "zone-a",
              type: "Feature",
            },
          ],
          type: "FeatureCollection",
        }}
        mapLabel="GeoJSON point map"
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("GeoJSON point map").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    expect(flatMock.getLayerGroups()[0]?.layers).toMatchObject([
      {
        options: {
          className: "mb-maps__geojson-feature",
        },
        type: "polygon",
      },
    ]);
    expect(flatMock.getLayerGroups()[1]?.layers).toMatchObject([
      {
        options: {
          className: "mb-maps__point-marker",
        },
        type: "circleMarker",
      },
    ]);
  });

  test("renders HeatMap from GeoJSON point weights", async () => {
    render(
      <HeatMap
        geoJson={{
          features: [
            {
              geometry: {
                coordinates: [-74, 40],
                type: "Point",
              },
              id: "demand-a",
              properties: {
                demand: 6,
              },
              type: "Feature",
            },
          ],
          type: "FeatureCollection",
        }}
        geoJsonOptions={{ metricKeys: ["demand"] }}
        heatmapSurfaceMode="data"
        mapLabel="GeoJSON heat map"
        showAttributionControl={false}
        weightMetric="demand"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("GeoJSON heat map").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers[0]).toMatchObject({
      options: {
        className: "mb-maps__heat-surface mb-maps__heat-surface--data",
      },
      type: "imageOverlay",
    });
  });

  test("renders FlowMap from GeoJSON routes and preserves multi-vertex route overlays", async () => {
    render(
      <FlowMap
        geoJson={{
          features: [
            {
              geometry: {
                coordinates: [
                  [-74, 40],
                  [-73, 41],
                  [-71, 42],
                ],
                type: "LineString",
              },
              id: "route-a",
              type: "Feature",
            },
          ],
          type: "FeatureCollection",
        }}
        mapLabel="GeoJSON flow map"
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("GeoJSON flow map").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers[0]).toMatchObject({
      options: {
        className: "mb-maps__geojson-feature",
      },
      type: "polyline",
    });
    expect(flatMock.getLayerGroups()[1]?.layers[0]).toMatchObject({
      options: {
        className: "mb-maps__flow-line",
      },
      type: "polyline",
    });
  });

  test("renders GeoJsonMap as a pure GeoJSON convenience map", async () => {
    render(
      <GeoJsonMap
        geoJson={{
          features: [
            {
              geometry: {
                coordinates: [-74, 40],
                type: "Point",
              },
              id: "point-a",
              type: "Feature",
            },
            {
              geometry: {
                coordinates: [
                  [-74, 40],
                  [-71, 42],
                ],
                type: "LineString",
              },
              id: "line-a",
              type: "Feature",
            },
          ],
          type: "FeatureCollection",
        }}
        mapLabel="Pure GeoJSON map"
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Pure GeoJSON map").getAttribute("data-map-ready")).toBe("true");
    });

    expect(flatMock.getLayerGroups()[0]?.layers.map((layer) => layer.type)).toEqual([
      "circleMarker",
      "polyline",
    ]);
  });

  test("handles right-click feature interactions on flat point markers", async () => {
    const onFeatureContextMenu = vi.fn();
    const preventDefault = vi.fn();

    render(
      <PointMap
        mapLabel="Interactive store points"
        onFeatureContextMenu={onFeatureContextMenu}
        points={[
          {
            id: "store-1",
            label: "Store 1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        renderFeaturePopup={(feature) => <strong>{feature.point.label}</strong>}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Interactive store points").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const marker = flatMock.getLayerGroups()[0]?.layers[0];
    const [handleContextMenu] = marker?.handlers.get("contextmenu") ?? [];

    act(() => {
      handleContextMenu?.({
        containerPoint: { x: 120, y: 80 },
        originalEvent: { preventDefault },
      });
    });

    await waitFor(() => {
      expect(onFeatureContextMenu).toHaveBeenCalledWith(
        expect.objectContaining({
          point: expect.objectContaining({
            id: "store-1",
          }),
        }),
      );
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(screen.getByText("Store 1")).toBeTruthy();
  });

  test("renders map context menus with clicked coordinates", async () => {
    const onMapContextMenu = vi.fn();

    render(
      <MapView
        mapLabel="Editable map"
        onMapContextMenu={onMapContextMenu}
        renderMapContextMenu={(context) => (
          <button type="button">
            Create {context.coordinates[0].toFixed(1)}, {context.coordinates[1].toFixed(1)}
          </button>
        )}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Editable map").getAttribute("data-map-ready")).toBe("true");
    });

    const map = flatMock.getMaps()[0];
    const [handleContextMenu] = map?.handlers.get("contextmenu") ?? [];

    act(() => {
      handleContextMenu?.({
        containerPoint: { x: 480, y: 320 },
        latlng: { lat: 50, lng: 8 },
        originalEvent: { preventDefault() {}, stopPropagation() {} },
      });
    });

    expect(onMapContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({
        coordinates: [8, 50],
      }),
    );
    expect(screen.getByText("Create 8.0, 50.0")).toBeTruthy();
  });

  test("drags flat point markers and emits updated coordinates", async () => {
    const onFeatureDragEnd = vi.fn();

    render(
      <PointMap
        draggable
        fitToData={false}
        mapLabel="Draggable store points"
        onFeatureDragEnd={onFeatureDragEnd}
        points={[
          {
            id: "store-1",
            label: "Store 1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Draggable store points").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const map = flatMock.getMaps()[0];
    const marker = flatMock.getLayerGroups()[0]?.layers[0];
    const [handleMouseDown] = marker?.handlers.get("mousedown") ?? [];

    act(() => {
      handleMouseDown?.({
        latlng: { lat: 40, lng: -74 },
        originalEvent: { preventDefault() {}, stopPropagation() {} },
      });
      map?.handlers.get("mousemove")?.[0]?.({
        latlng: { lat: 41, lng: -73 },
      });
      map?.handlers.get("mouseup")?.[0]?.({
        latlng: { lat: 42, lng: -72 },
      });
    });

    expect(marker?.latLng).toEqual([42, -72]);
    expect(onFeatureDragEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        point: expect.objectContaining({
          id: "store-1",
        }),
      }),
      [-72, 42],
    );
  });

  test("drags flat point markers without snapping to an off-center pointer", async () => {
    const onFeatureDragEnd = vi.fn();

    render(
      <PointMap
        draggable
        fitToData={false}
        mapLabel="Offset draggable store points"
        onFeatureDragEnd={onFeatureDragEnd}
        points={[
          {
            id: "store-1",
            label: "Store 1",
            latitude: 40,
            longitude: -74,
          },
        ]}
        showAttributionControl={false}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByLabelText("Offset draggable store points").getAttribute("data-map-ready"),
      ).toBe("true");
    });

    const map = flatMock.getMaps()[0];
    const marker = flatMock.getLayerGroups()[0]?.layers[0];
    const [handleMouseDown] = marker?.handlers.get("mousedown") ?? [];

    act(() => {
      handleMouseDown?.({
        latlng: { lat: 40.1, lng: -73.9 },
        originalEvent: { preventDefault() {}, stopPropagation() {} },
      });
      map?.handlers.get("mousemove")?.[0]?.({
        latlng: { lat: 41, lng: -73 },
      });
      map?.handlers.get("mouseup")?.[0]?.({
        latlng: { lat: 42, lng: -72 },
      });
    });

    expect(marker?.latLng).toEqual([41.9, -72.1]);
    expect(onFeatureDragEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        point: expect.objectContaining({
          id: "store-1",
        }),
      }),
      [-72.1, 41.9],
    );
  });

  test("injects native globe projection into object styles", () => {
    const style = resolveMapLibreDisplayStyle(
      {
        layers: [],
        sources: {},
        version: 8,
      },
      "globe",
    );

    expect(style).toEqual(
      expect.objectContaining({
        projection: { type: "globe" },
        sky: expect.objectContaining({
          "atmosphere-blend": expect.any(Array),
        }),
      }),
    );
  });

  test("renders globe bubble markers through MapLibre layers", async () => {
    let readyMap: import("maplibre-gl").Map | null = null;

    render(
      <BubbleMap
        initialViewState={{ center: [-74, 40], zoom: 2 }}
        mapDisplay="globe"
        mapLabel="Demand bubbles"
        onMapReady={(map) => {
          readyMap = map;
        }}
        points={[
          {
            id: "a",
            latitude: 40,
            longitude: -74,
            metrics: {
              demand: 6,
            },
          },
        ]}
        weightMetric="demand"
      />,
    );

    const map = screen.getByLabelText("Demand bubbles");

    await waitFor(() => {
      expect(map.getAttribute("data-map-ready")).toBe("true");
      expect(readyMap?.getProjection?.().type).toBe("globe");
      expect(map.querySelector(".mb-maps__canvas")).toBeTruthy();
      expect(map.querySelector(".mb-maps__globe-renderer")).toBeFalsy();
      expect(map.querySelector(".mb-maps__globe")).toBeFalsy();
      expect(flatMock.getMaps()).toHaveLength(1);
      expect(flatMock.getLayerGroups().flatMap((group) => group.layers)).toEqual([
        expect.objectContaining({
          options: expect.objectContaining({
            className: expect.stringContaining("mb-maps__point-marker"),
          }),
        }),
      ]);
    });
  });

  test("sets native globe projection for string styles on style load", async () => {
    let readyMap: import("maplibre-gl").Map | null = null;

    render(
      <BubbleMap
        initialViewState={{ center: [-74, 40], zoom: 5 }}
        mapDisplay="globe"
        mapLabel="Remote style globe"
        mapStyle="https://styles.example.test/style.json"
        onMapReady={(map) => {
          readyMap = map;
        }}
        points={[
          {
            id: "a",
            latitude: 40,
            longitude: -74,
            metrics: {
              demand: 6,
            },
          },
        ]}
        weightMetric="demand"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Remote style globe").getAttribute("data-map-ready")).toBe("true");
      expect(readyMap?.getProjection?.().type).toBe("globe");
    });
  });

  test("clamps MapView view state to maxZoom", async () => {
    let controller: import("./map-display").MapSurfaceController | null = null;

    render(
      <MapView
        defaultViewState={{ center: [13.405, 52.52], zoom: 8 }}
        fitToData={false}
        mapLabel="Capped map"
        mapStyle={{ tiles: false }}
        maxZoom={6}
        onMapControllerReady={(nextController) => {
          controller = nextController;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Capped map").getAttribute("data-map-ready")).toBe("true");
      expect(controller?.getViewState().zoom).toBe(6);
    });
  });

  test("constrains MapView to maxBounds and derives a minimum zoom", async () => {
    let controller: import("./map-display").MapSurfaceController | null = null;
    let map:
      | (import("maplibre-gl").Map & {
          getMaxBounds?: () => [[number, number], [number, number]] | null;
          getMinZoom?: () => number;
        })
      | null = null;

    render(
      <MapView
        defaultViewState={{ center: [120, 80], zoom: 1 }}
        fitToData={false}
        mapLabel="Bounded map"
        mapStyle={{ tiles: false }}
        maxBounds={[-25, 34, 35, 66]}
        onMapControllerReady={(nextController) => {
          controller = nextController;
        }}
        onMapReady={(nextMap) => {
          map = nextMap as NonNullable<typeof map>;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Bounded map").getAttribute("data-map-ready")).toBe("true");
      expect(map?.getMaxBounds?.()).toEqual([
        [-25, 34],
        [35, 66],
      ]);
      expect(map?.getMinZoom?.()).toBeGreaterThan(0);
      expect(controller?.getViewState().center).toEqual([35, 66]);
      expect(controller?.getViewState().zoom).toBeGreaterThan(1);
    });
  });

  test("renders weighted flat flow lines with endpoints", async () => {
    render(
      <FlowMap
        flows={[
          {
            id: "nyc-boston",
            from: [-74, 40],
            to: [-71, 42],
            metrics: {
              trips: 9,
            },
          },
        ]}
        mapLabel="Route flows"
        showAttributionControl={false}
        weightMetric="trips"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Route flows").getAttribute("data-map-ready")).toBe("true");
    });

    const layers = flatMock.getLayerGroups()[0]?.layers ?? [];

    expect(layers[0]).toMatchObject({
      latLngs: [
        [40, -74],
        [42, -71],
      ],
      options: {
        className: "mb-maps__flow-line",
      },
      type: "polyline",
    });
    expect(layers.filter((layer) => layer.type === "circleMarker")).toHaveLength(2);
  });

  test("renders arc flow paths when requested", async () => {
    render(
      <FlowMap
        flowShape="arc"
        flows={[
          {
            id: "nyc-boston",
            from: [-74, 40],
            to: [-71, 42],
            metrics: {
              trips: 9,
            },
          },
        ]}
        mapLabel="Curved route flows"
        showAttributionControl={false}
        weightMetric="trips"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Curved route flows").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const polyline = flatMock
      .getLayerGroups()[0]
      ?.layers.find((layer) => layer.type === "polyline");
    const latLngs = polyline?.latLngs as Array<[number, number]>;

    expect(latLngs).toHaveLength(24);
    expect(latLngs[0]).toEqual([40, -74]);
    expect(latLngs.at(-1)).toEqual([42, -71]);
  });

  test("renders direction arrow markers for flat flows", async () => {
    render(
      <FlowMap
        flowShape="arc"
        flows={[
          {
            id: "nyc-boston",
            from: [-74, 40],
            to: [-71, 42],
            metrics: {
              trips: 9,
            },
          },
        ]}
        mapLabel="Directional route flows"
        showAttributionControl={false}
        showDirection
        weightMetric="trips"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Directional route flows").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const marker = flatMock.getLayerGroups()[0]?.layers.find((layer) => layer.type === "marker");

    expect(marker?.options?.icon).toMatchObject({
      options: {
        className: "mb-maps__flow-arrow",
      },
    });
  });

  test("selects flow features from flat flow clicks", async () => {
    const handleFeatureSelect = vi.fn();

    render(
      <FlowMap
        flows={[
          {
            id: "nyc-boston",
            from: [-74, 40],
            to: [-71, 42],
            metrics: {
              trips: 9,
            },
          },
        ]}
        mapLabel="Selectable route flows"
        onFeatureSelect={handleFeatureSelect}
        showAttributionControl={false}
        weightMetric="trips"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Selectable route flows").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const polyline = flatMock
      .getLayerGroups()[0]
      ?.layers.find((layer) => layer.type === "polyline");

    await act(async () => {
      polyline?.handlers.get("click")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(handleFeatureSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: expect.objectContaining({
          id: "nyc-boston",
        }),
      }),
    );
  });

  test("renders flow tooltips on hover", async () => {
    render(
      <FlowMap
        flows={[
          {
            id: "nyc-boston",
            label: "NYC to Boston",
            from: [-74, 40],
            to: [-71, 42],
            metrics: {
              trips: 9,
            },
          },
        ]}
        mapLabel="Tooltip route flows"
        renderFeatureTooltip={(feature) => `${feature.flow.label}: ${feature.rawValue} trips`}
        showAttributionControl={false}
        weightMetric="trips"
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Tooltip route flows").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });

    const polyline = flatMock
      .getLayerGroups()[0]
      ?.layers.find((layer) => layer.type === "polyline");

    await act(async () => {
      polyline?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });

    expect(screen.getByText("NYC to Boston: 9 trips")).toBeTruthy();
  });
});

// #119: camera and hover are separate subscriptions from the stable surface capabilities.
describe("MapLibre Map View surface subscriptions", () => {
  test("keeps stable layers, editors and native compatibility frames out of hover and camera fan-out", async () => {
    const engine = createMockCompatibilityEngine();
    const renders = { hover: 0, pointLayer: 0, stable: 0, view: 0 };
    function StableConsumer() {
      useContext(MapSurfaceContext);
      renders.stable += 1;
      return null;
    }
    function ViewConsumer() {
      useMapSurfaceViewState();
      renders.view += 1;
      return null;
    }
    function HoverConsumer() {
      useMapHoveredFeature();
      renders.hover += 1;
      return null;
    }
    let controller: import("./map-display").MapSurfaceController | null = null;
    const stores = [{ id: "store-1", latitude: 40, longitude: -74 }];
    const points = [{ id: "p1", label: "Hovered point", latitude: 41, longitude: -73 }];
    const emptyCollection = { type: "FeatureCollection" as const, features: [] };

    render(
      <MapEngineProvider engine={engine}>
        <MapView
          fitToData={false}
          mapLabel="Subscription split"
          maxBounds={[-80, 30, -60, 50]}
          onMapControllerReady={(next) => {
            controller = next;
          }}
          showAttributionControl={false}
        >
          <MapDataset id="stores" kind="geo-points" points={stores} />
          <GeoPointLayer datasetId="stores" />
          <Profiler
            id="point-layer"
            onRender={() => {
              renders.pointLayer += 1;
            }}
          >
            <PointLayer
              points={points}
              renderFeatureTooltip={(feature) => <span>{feature.point.label}</span>}
            />
          </Profiler>
          <GeoJsonEditorLayer featureCollection={emptyCollection} mode="select" />
          <MapControls>
            <StableConsumer />
            <ViewConsumer />
            <HoverConsumer />
          </MapControls>
        </MapView>
      </MapEngineProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Subscription split").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const groupClears = () =>
      flatMock.getLayerGroups().reduce((total, group) => total + group.clearCount, 0);
    let clearsBefore = 0;
    let framesBefore = 0;
    const reset = () => {
      renders.hover = renders.pointLayer = renders.stable = renders.view = 0;
      clearsBefore = groupClears();
      framesBefore = engine.computeFrame.mock.calls.length;
    };
    const work = () => ({
      computeFrame: engine.computeFrame.mock.calls.length - framesBefore,
      groupClears: groupClears() - clearsBefore,
    });

    reset();
    for (let i = 1; i <= 8; i++) {
      await act(async () => {
        controller?.setViewState({ center: [-73 + i / 10, 41], zoom: 6 });
      });
    }
    // Before the split: stable 8, hover 8, point layer 8, and 16 full layer re-renders
    // requested by the editor's surface-dependent effect.
    expect(renders).toEqual({ hover: 0, pointLayer: 0, stable: 0, view: 8 });
    expect(work()).toEqual({ computeFrame: 8, groupClears: 0 });

    const marker = flatMock
      .getLayerGroups()
      .flatMap((group) => group.layers)
      .find((layer) => layer.handlers.has("mouseover") && layer.latLng?.[0] === 41);
    expect(marker).toBeTruthy();

    reset();
    await act(async () => {
      marker?.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 10, y: 10 } });
    });
    expect(screen.getByText("Hovered point")).toBeTruthy();
    // Before the split: every consumer re-rendered, the editor requested a full layer
    // re-render (2 group clears) and the native layer recomputed its frame.
    expect(renders).toEqual({ hover: 1, pointLayer: 0, stable: 0, view: 0 });
    expect(work()).toEqual({ computeFrame: 0, groupClears: 0 });

    reset();
    await act(async () => {
      marker?.handlers.get("mouseout")?.[0]?.({});
    });
    expect(screen.queryByText("Hovered point")).toBeNull();
    expect(renders).toEqual({ hover: 1, pointLayer: 0, stable: 0, view: 0 });
    expect(work()).toEqual({ computeFrame: 0, groupClears: 0 });
  });
});

// #329: a per-frame controller camera with a GeoJSON line layer looped React updates.
describe("MapLibre Map View camera animation", () => {
  test("moves the uncontrolled camera once per frame without extra renders, source updates or update loops", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let controller: import("./map-display").MapSurfaceController | null = null;
    let map: import("maplibre-gl").Map | null = null;
    let commits = 0;
    const lines = {
      features: [0, 1, 2].map((index) => ({
        geometry: {
          coordinates: [
            [8 + index, 47],
            [9 + index, 48],
          ] as Array<[number, number]>,
          type: "LineString" as const,
        },
        id: `line-${index}`,
        properties: { kind: index === 0 ? "river" : "road" },
        type: "Feature" as const,
      })),
      type: "FeatureCollection" as const,
    };

    render(
      <Profiler
        id="map-view"
        onRender={() => {
          commits += 1;
        }}
      >
        <MapView
          defaultViewState={{ center: [10, 47.5], zoom: 6 }}
          fitToData={false}
          mapLabel="Animated line map"
          onMapControllerReady={(next) => {
            controller = next;
          }}
          onMapReady={(next) => {
            map = next as NonNullable<typeof map>;
          }}
          showAttributionControl={false}
        >
          <GeoJsonLayer
            featureCollection={lines}
            // A new closure per render, as consumers write it.
            getFeatureStyle={(feature) => ({
              lineColor: feature.properties.kind === "river" ? "#2563eb" : "#57534e",
              lineWidth: feature.properties.kind === "river" ? 3 : 1.5,
            })}
            layerId="animated-lines"
          />
        </MapView>
      </Profiler>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Animated line map").getAttribute("data-map-ready")).toBe("true");
      expect(controller && map).toBeTruthy();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const readyMap = map!;
    let setDataCalls = 0;
    const getSource = readyMap.getSource.bind(readyMap);
    vi.spyOn(readyMap, "getSource").mockImplementation((id: string) => {
      const source = getSource(id) as { setData?: (data: unknown) => void } | undefined;
      if (!source?.setData) return source as never;
      const setData = source.setData;
      return {
        ...source,
        setData: (data: unknown) => {
          setDataCalls += 1;
          setData(data);
        },
      } as never;
    });
    commits = 0;

    const FRAMES = 80;
    let center: [number, number] = [10, 47.5];
    for (let frame = 0; frame < FRAMES; frame++) {
      const angle = (frame / FRAMES) * Math.PI * 2;
      center = [10 + Math.cos(angle) * 0.4, 47.5 + Math.sin(angle) * 0.25];
      act(() => {
        controller!.setViewState({ center, zoom: 6 + Math.sin(angle * 2) * 0.2 });
      });
    }

    // One commit per camera frame: the constraints effect after each commit sets no state.
    expect(commits).toBe(FRAMES);
    // The line layer is camera-independent: MapLibre reprojects it, Maps does not re-send it.
    expect(setDataCalls).toBe(0);
    // The uncontrolled MapLibre camera follows the controller.
    expect([readyMap.getCenter().lng, readyMap.getCenter().lat]).toEqual(center);
    expect(errors.mock.calls.map((call) => String(call[0]))).not.toContainEqual(
      expect.stringContaining("Maximum update depth"),
    );
    errors.mockRestore();
  });
});

// #208: uncontrolled hover restyles the existing MapLibre layers in place.
describe("MapLibre Map View uncontrolled hover styling", () => {
  const hoveredClassName = "mb-maps__feature--hovered";

  async function renderHoverableLayer(label: string, layer: React.ReactNode) {
    let layerRenders = 0;

    render(
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel={label}
        showAttributionControl={false}
      >
        <Profiler
          id="hover-layer"
          onRender={() => {
            layerRenders += 1;
          }}
        >
          {layer}
        </Profiler>
      </MapView>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText(label).getAttribute("data-map-ready")).toBe("true");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const layers = () => flatMock.getLayerGroups().flatMap((group) => group.layers);
    const groupClears = () =>
      flatMock.getLayerGroups().reduce((total, group) => total + group.clearCount, 0);
    const before = { clears: groupClears(), renders: layerRenders };

    return {
      layers,
      work: () => ({
        groupClears: groupClears() - before.clears,
        layerRenders: layerRenders - before.renders,
      }),
    };
  }

  async function hover(layer: { handlers: Map<string, Array<(...args: unknown[]) => void>> }) {
    await act(async () => {
      layer.handlers.get("mouseover")?.[0]?.({ containerPoint: { x: 120, y: 160 } });
    });
  }

  async function unhover(layer: { handlers: Map<string, Array<(...args: unknown[]) => void>> }) {
    await act(async () => {
      layer.handlers.get("mouseout")?.[0]?.({});
    });
  }

  test("toggles the hovered class on the same point marker", async () => {
    const { layers, work } = await renderHoverableLayer(
      "Hover point styling",
      <PointLayer
        points={[
          { id: "p1", label: "Point 1", latitude: 40, longitude: -74 },
          { id: "p2", label: "Point 2", latitude: 41, longitude: -73 },
        ]}
      />,
    );
    const [first, second] = layers().filter((layer) => layer.type === "circleMarker");

    await hover(first!);
    expect(hasLayerClassName(first!, hoveredClassName)).toBe(true);
    expect(hasLayerClassName(second!, hoveredClassName)).toBe(false);
    // Hover is visible MapLibre paint, not only a metadata class.
    expect(paintOf(first!)["circle-stroke-width"]).toBe(3);
    expect(layers()).toContain(first);

    await unhover(first!);
    expect(hasLayerClassName(first!, hoveredClassName)).toBe(false);
    expect(paintOf(first!)["circle-stroke-width"]).toBe(2);
    expect(layers()).toContain(first);
    expect(work()).toEqual({ groupClears: 0, layerRenders: 0 });
  });

  test("toggles the hovered class on the same cluster marker", async () => {
    const { layers, work } = await renderHoverableLayer(
      "Hover cluster styling",
      <ClusterLayer
        points={[
          { id: "store-1", latitude: 40, longitude: -74 },
          { id: "store-2", latitude: 40.01, longitude: -74.01 },
        ]}
      />,
    );
    const cluster = layers().find((layer) =>
      hasLayerClassName(layer, "mb-maps__cluster-marker"),
    );
    expect(cluster).toBeTruthy();

    await hover(cluster!);
    expect(hasLayerClassName(cluster!, hoveredClassName)).toBe(true);
    expect(paintOf(cluster!)["circle-stroke-width"]).toBe(3);
    expect(layers()).toContain(cluster);

    await unhover(cluster!);
    expect(hasLayerClassName(cluster!, hoveredClassName)).toBe(false);
    expect(paintOf(cluster!)["circle-stroke-width"]).toBe(2);
    expect(layers()).toContain(cluster);
    expect(work()).toEqual({ groupClears: 0, layerRenders: 0 });
  });

  test("restyles the same flow paths with hovered and inactive opacity", async () => {
    const { layers, work } = await renderHoverableLayer(
      "Hover flow styling",
      <FlowLayer
        flows={[
          { from: [-74, 40], id: "route-1", metrics: { trips: 10 }, to: [-73, 41] },
          { from: [-75, 39], id: "route-2", metrics: { trips: 5 }, to: [-72, 42] },
        ]}
        hoveredFlowOpacity={0.9}
        inactiveFlowOpacity={0.2}
        weightMetric="trips"
      />,
    );
    const [hovered, other] = layers().filter((layer) => layer.type === "polyline");
    expect(hovered?.options?.opacity).toBe(0.72);

    await hover(hovered!);
    expect(hasLayerClassName(hovered!, hoveredClassName)).toBe(true);
    expect(hovered?.options?.opacity).toBe(0.9);
    expect(hasLayerClassName(other!, "mb-maps__flow-line--inactive")).toBe(true);
    expect(other?.options?.opacity).toBe(0.2);
    expect(layers()).toEqual(expect.arrayContaining([hovered, other]));

    await unhover(hovered!);
    expect(hasLayerClassName(hovered!, hoveredClassName)).toBe(false);
    expect(hovered?.options?.opacity).toBe(0.72);
    expect(hasLayerClassName(other!, "mb-maps__flow-line--inactive")).toBe(false);
    expect(other?.options?.opacity).toBe(0.72);
    expect(layers()).toEqual(expect.arrayContaining([hovered, other]));
    expect(work()).toEqual({ groupClears: 0, layerRenders: 0 });
  });

  test("keeps the hovered flow path mounted while its direction arrows follow the hover opacity", async () => {
    const { layers, work } = await renderHoverableLayer(
      "Hover flow arrows",
      <FlowLayer
        flows={[
          { from: [-74, 40], id: "route-1", metrics: { trips: 10 }, to: [-73, 41] },
          { from: [-75, 39], id: "route-2", metrics: { trips: 5 }, to: [-72, 42] },
        ]}
        inactiveFlowOpacity={0.2}
        showDirection
        showEndpoints={false}
        weightMetric="trips"
      />,
    );
    const arrows = () => layers().filter((layer) => layer.type === "marker");
    const [hovered] = layers().filter((layer) => layer.type === "polyline");
    expect(arrows().map((arrow) => arrow.options?.opacity)).toEqual([0.72, 0.72]);

    await hover(hovered!);
    expect(layers()).toContain(hovered);
    expect(arrows().map((arrow) => arrow.options?.opacity).sort()).toEqual([0.2, 0.95]);

    await unhover(hovered!);
    expect(arrows().map((arrow) => arrow.options?.opacity)).toEqual([0.72, 0.72]);
    expect(work()).toEqual({ groupClears: 0, layerRenders: 0 });
  });

  test("toggles the hovered class on the same GeoJSON paths", async () => {
    const { layers, work } = await renderHoverableLayer(
      "Hover GeoJSON styling",
      <GeoJsonLayer
        featureCollection={{
          type: "FeatureCollection",
          features: [
            {
              id: "route-1",
              type: "Feature",
              properties: {},
              geometry: {
                type: "LineString",
                coordinates: [
                  [-75, 39],
                  [-73, 41],
                ],
              },
            },
          ],
        }}
      />,
    );
    const path = layers().find((layer) => hasLayerClassName(layer, "mb-maps__geojson-feature"));
    expect(path).toBeTruthy();

    // Created layers carry their width in their options until the first paint update.
    const baseWidth = (path as { options?: { weight?: number } }).options?.weight;
    await hover(path!);
    expect(hasLayerClassName(path!, hoveredClassName)).toBe(true);
    expect(paintOf(path!)["line-width"]).toBe(Number(baseWidth) + 1);
    expect(layers()).toContain(path);

    await unhover(path!);
    expect(hasLayerClassName(path!, hoveredClassName)).toBe(false);
    expect(paintOf(path!)["line-width"]).toBe(Number(baseWidth));
    expect(layers()).toContain(path);
    expect(work()).toEqual({ groupClears: 0, layerRenders: 0 });
  });

  test("restyles a retained GeoJSON path from its updated style on hover", async () => {
    const collection = {
      type: "FeatureCollection" as const,
      features: [
        {
          id: "route-1",
          type: "Feature" as const,
          properties: {},
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-75, 39],
              [-73, 41],
            ] as [number, number][],
          },
        },
      ],
    };
    const view = (lineColor: string) => (
      <MapView
        defaultViewState={{ center: [-74, 40], zoom: 5 }}
        fitToData={false}
        mapLabel="Hover restyled GeoJSON"
        showAttributionControl={false}
      >
        <GeoJsonLayer featureCollection={collection} lineColor={lineColor} />
      </MapView>
    );
    const { rerender } = render(view("#111111"));
    await waitFor(() => {
      expect(screen.getByLabelText("Hover restyled GeoJSON").getAttribute("data-map-ready")).toBe(
        "true",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    rerender(view("#222222"));
    await act(async () => {
      await Promise.resolve();
    });
    const path = flatMock
      .getLayerGroups()
      .flatMap((group) => group.layers)
      .find((layer) => hasLayerClassName(layer, "mb-maps__geojson-feature"));
    expect(paintOf(path!)["line-color"]).toBe("#222222");

    await hover(path!);
    // The hover restyle keeps the updated color instead of the creation-time one.
    expect(paintOf(path!)["line-color"]).toBe("#222222");
  });
});

function paintOf(layer: unknown): Record<string, unknown> {
  return (layer as { paint?: Record<string, unknown> }).paint ?? {};
}

function hasLayerClassName(layer: { options?: { className?: unknown } }, className: string) {
  return typeof layer.options?.className === "string" && layer.options.className.includes(className);
}
