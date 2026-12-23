import { describe, expect, test } from "vitest";

import {
  interpolateTemporalGeoJsonGeometry,
  prepareTemporalGeoJsonGeometryInterpolation,
} from "./temporal-geojson-interpolation";
import type {
  GeoJsonPosition,
  TemporalGeoJsonInterpolationOptions,
  TemporalGeoJsonSupportedGeometry,
} from "./temporal-geojson-types";

const ring = (points: number, radius: number, x = 0): GeoJsonPosition[] => {
  const open = Array.from({ length: points }, (_, index): GeoJsonPosition => {
    const angle = (index / points) * 2 * Math.PI;
    const reach = radius * (1 + 0.3 * Math.sin(5 * angle));
    return [x + reach * Math.cos(angle), reach * Math.sin(angle)];
  });
  return [...open, [...open[0]!] as GeoJsonPosition];
};
const line = (points: number, y: number) =>
  Array.from({ length: points }, (_, index): GeoJsonPosition => [index / points, y * index]);

const geometries: TemporalGeoJsonSupportedGeometry[] = [
  { coordinates: [1, 2], type: "Point" },
  { coordinates: [3, -2], type: "Point" },
  { coordinates: line(3, 1), type: "MultiPoint" },
  { coordinates: line(4, 2), type: "MultiPoint" },
  { coordinates: line(5, 1), type: "LineString" },
  { coordinates: line(5, 3), type: "LineString" },
  { coordinates: line(700, 2), type: "LineString" },
  { coordinates: [line(5, 1), line(3, 2)], type: "MultiLineString" },
  { coordinates: [line(9, 1)], type: "MultiLineString" },
  { coordinates: [ring(7, 2)], type: "Polygon" },
  { coordinates: [ring(7, 3).reverse()], type: "Polygon" },
  { coordinates: [ring(40, 4), ring(6, 1)], type: "Polygon" },
  { coordinates: [ring(900, 5)], type: "Polygon" },
  { coordinates: [[ring(7, 2)], [ring(12, 1, 8)]], type: "MultiPolygon" },
  { coordinates: [[ring(9, 1, 7)], [ring(9, 2, 1)]], type: "MultiPolygon" },
];
const strategies = ["hold", "compatible", "resample", "vertex-union", "centroid-radial"] as const;

describe("prepared geometry interpolation", () => {
  test.each(strategies)("%s gives what interpolating each frame gives", (strategy) => {
    for (const fallback of ["hold", "hide"] as const) {
      for (const partMatchingStrategy of ["index", "auto"] as const) {
        const options: TemporalGeoJsonInterpolationOptions = {
          fallback,
          partMatchingStrategy,
          strategy,
        };
        for (const from of geometries) {
          for (const to of geometries) {
            const prepared = prepareTemporalGeoJsonGeometryInterpolation(from, to, options);
            for (const progress of [0, 0.25, 0.7, 1, Number.NaN]) {
              expect(
                prepared(progress),
                `${from.type} to ${to.type} at ${progress}, ${fallback}, ${partMatchingStrategy}`,
              ).toEqual(interpolateTemporalGeoJsonGeometry(from, to, progress, options));
            }
          }
        }
      }
    }
  });
});
