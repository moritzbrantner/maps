// The MapLibre GL side of `camera-transition-journey-v1` (#433 Fast): the fixture's raster
// base, region grid and points as one source per kind, drawn by MapLibre itself. The Maps
// package's MapLibre adapter gives every point its own source and layer, so mounting it here
// would measure that adapter instead of MapLibre's `flyTo`.
import { Map as MapLibreMap, setWorkerUrl } from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";

export type ReferenceCamera = {
  bearing: number;
  center: [number, number];
  pitch: number;
  zoom: number;
};

export type ReferenceCameraMap = {
  /** `webgl2` once the first frame with every tile and source is drawn. */
  backend(): "webgl2" | null;
  flyTo(camera: ReferenceCamera, options: { animate?: boolean; durationMs?: number }): void;
  flying(): boolean;
  remove(): void;
};

export function mountReferenceCameraMap(
  container: HTMLElement,
  {
    camera,
    onMove,
    points,
    regions,
    tiles,
  }: {
    camera: ReferenceCamera;
    /** Every camera MapLibre presents; `user` when a pointer or wheel moved it. */
    onMove(camera: ReferenceCamera, user: boolean): void;
    points: readonly { id: string; latitude: number; longitude: number }[];
    regions: GeoJSON.FeatureCollection;
    tiles: { maxZoom: number; tileSize: number; url: string };
  },
): ReferenceCameraMap {
  setWorkerUrl(maplibreWorkerUrl);
  const map = new MapLibreMap({
    ...camera,
    attributionControl: false,
    container,
    style: {
      layers: [
        { id: "base", source: "base", type: "raster" },
        {
          id: "regions-fill",
          paint: { "fill-color": "#2563eb", "fill-opacity": 0.08 },
          source: "regions",
          type: "fill",
        },
        {
          id: "regions-line",
          paint: { "line-color": "#1d4ed8", "line-width": 1 },
          source: "regions",
          type: "line",
        },
        {
          id: "points",
          paint: {
            "circle-color": "#dc2626",
            "circle-radius": 3,
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": 1,
          },
          source: "points",
          type: "circle",
        },
      ],
      sources: {
        base: {
          maxzoom: tiles.maxZoom,
          tiles: [tiles.url],
          tileSize: tiles.tileSize,
          type: "raster",
        },
        points: {
          data: {
            features: points.map(({ id, latitude, longitude }) => ({
              geometry: { coordinates: [longitude, latitude], type: "Point" },
              properties: { id },
              type: "Feature",
            })),
            type: "FeatureCollection",
          },
          type: "geojson",
        },
        regions: { data: regions, type: "geojson" },
      },
      version: 8,
    },
  });
  let presented = false;
  map.on("error", (event) => {
    throw event.error;
  });
  map.once("idle", () => {
    presented = true;
  });
  map.on("move", (event) => {
    const { lat, lng } = map.getCenter();
    onMove(
      {
        bearing: map.getBearing(),
        center: [lng, lat],
        pitch: map.getPitch(),
        zoom: map.getZoom(),
      },
      "originalEvent" in event && event.originalEvent !== undefined,
    );
  });
  return {
    backend: () => (presented && map.getCanvas().getContext("webgl2") ? "webgl2" : null),
    flyTo(target, { animate, durationMs }) {
      if (animate === false) map.jumpTo(target);
      else map.flyTo({ ...target, ...(durationMs === undefined ? {} : { duration: durationMs }) });
    },
    flying: () => map.isMoving(),
    remove: () => map.remove(),
  };
}
