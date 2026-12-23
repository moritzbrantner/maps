import { describe, expect, test } from "vitest";

import {
  createGeoJsonTimelineDocument,
  getGeoJsonTimelineSceneAtTime,
  setGeoJsonTimelineFeatureTransform,
  type GeoJsonTimelineSceneOptions,
} from "./entries/timeline";
import { geoJsonTimelineRetentionOf } from "./geojson-timeline-retention";
import type {
  GeoJsonPosition,
  TemporalGeoJsonGeometryFeature,
  TemporalGeoJsonGeometryFeatureCollection,
} from "./temporal-geojson-types";

type Properties = {
  durationMs: number;
  startMs: number;
  tags?: string[];
  trackId?: string;
};
type Feature = TemporalGeoJsonGeometryFeature<Properties>;
type Scenes = TemporalGeoJsonGeometryFeatureCollection<Properties> & { features: Feature[] };

const ringOf = (feature: Feature) =>
  (feature.geometry as { coordinates: number[][][] }).coordinates[0]!;

function rectangle(
  id: string,
  [west, south, east, north]: [number, number, number, number],
  startMs: number,
  track = "regions",
): Feature {
  const ring: GeoJsonPosition[] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ];
  return {
    geometry: { coordinates: [ring], type: "Polygon" },
    id,
    properties: { durationMs: 1_000, startMs, tags: [id], trackId: track },
    type: "Feature",
  };
}

/** One region that splits in two at 1000 ms and merges again at 2000 ms, beside a moving one. */
const scenes = (): Scenes => ({
  features: [
    rectangle("whole", [0, 0, 4, 4], 0),
    rectangle("left", [0, 0, 2, 4], 1_000),
    rectangle("right", [2, 0, 4, 4], 1_000),
    rectangle("again", [0, 0, 4, 5], 2_000),
    rectangle("before", [10, 0, 12, 2], 0, "neighbour"),
    rectangle("after", [11, 1, 13, 3], 1_000, "neighbour"),
  ],
  type: "FeatureCollection",
});

const documentOf = (collection: Scenes) =>
  createGeoJsonTimelineDocument(collection, {
    durationMs: 3_000,
    getItemDurationMs: (feature) => feature.properties?.durationMs,
    getItemStartMs: (feature) => feature.properties?.startMs,
    getTimelineTrackId: (feature) => feature.properties?.trackId,
  });

const OPTIONS: GeoJsonTimelineSceneOptions<Properties> = {
  defaultTransition: { algorithm: "topology-plan", durationMs: 500 },
};

const countsOf = (collection: Scenes) => ({ ...geoJsonTimelineRetentionOf(collection).counts });

/** The scene without anything retained: a copied collection has no plans yet. */
function sampleFresh(
  collection: Scenes,
  document: ReturnType<typeof documentOf>,
  timeMs: number,
  options = OPTIONS,
) {
  return getGeoJsonTimelineSceneAtTime(structuredClone(collection), document, timeMs, options);
}

describe("retained timeline work", () => {
  test("playing, scrubbing and turning back prepare each transition once", () => {
    const collection = scenes();
    const document = documentOf(collection);
    const steps = Array.from({ length: 31 }, (_, index) => index * 100);
    for (const timeMs of [...steps, ...[...steps].reverse(), ...steps]) {
      getGeoJsonTimelineSceneAtTime(collection, document, timeMs, OPTIONS);
    }
    const counts = countsOf(collection);
    // Split, merge and the neighbour's move.
    expect(counts.plansPrepared).toBe(3);
    expect(counts.plansRequested).toBe(3 * 3 * 4);
    // Every feature once: nothing about them changes over time.
    expect(counts.geometriesTransformed).toBe(6);
  });

  test("a seek gives the frame that stepping there gives, and both what a fresh plan gives", () => {
    const stepped = scenes();
    const document = documentOf(stepped);
    for (let timeMs = 0; timeMs <= 3_000; timeMs += 50) {
      const step = getGeoJsonTimelineSceneAtTime(stepped, document, timeMs, OPTIONS);
      expect(JSON.stringify(step)).toBe(JSON.stringify(sampleFresh(stepped, document, timeMs)));
    }
  });

  test("scenes keep their own geometry at both ends of a transition", () => {
    const collection = scenes();
    const document = documentOf(collection);
    getGeoJsonTimelineSceneAtTime(collection, document, 750, OPTIONS);
    const at = (timeMs: number) =>
      getGeoJsonTimelineSceneAtTime(collection, document, timeMs, OPTIONS).features;
    expect(at(500)).toEqual([collection.features[0], collection.features[4]]);
    expect(at(1_000)).toEqual([
      collection.features[1],
      collection.features[2],
      collection.features[5],
    ]);
  });

  test("random edits and seeks agree with fresh plans", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    let collection = scenes();
    let document = documentOf(collection);
    let options = OPTIONS;
    for (let step = 0; step < 300; step += 1) {
      const feature = collection.features[random(collection.features.length)]!;
      switch (random(8)) {
        case 0: {
          // In place, as an editor that owns its data may do.
          ringOf(feature)[1]![1]! += 0.1;
          break;
        }
        case 1:
          feature.properties = { ...feature.properties!, tags: [`edit ${step}`] };
          break;
        case 2:
          collection = structuredClone(collection);
          document = documentOf(collection);
          break;
        case 3:
          document = setGeoJsonTimelineFeatureTransform(document, String(feature.id), {
            points: [{ offsetMs: 0, values: { longitudeOffset: random(3) } }],
          });
          break;
        case 4:
          options = {
            defaultTransition: {
              algorithm: "topology-plan",
              durationMs: 500,
              topologyStrategy: random(2) ? "voronoi-partition" : "area-overlap",
            },
          };
          break;
        default:
          break;
      }
      const timeMs = random(3_001);
      expect(
        JSON.stringify(getGeoJsonTimelineSceneAtTime(collection, document, timeMs, options)),
      ).toBe(JSON.stringify(sampleFresh(collection, document, timeMs, options)));
    }
  });

  test("an edit prepares only the transitions it takes part in", () => {
    const collection = scenes();
    const document = documentOf(collection);
    const sampleAll = () => {
      for (const timeMs of [750, 1_750]) {
        getGeoJsonTimelineSceneAtTime(collection, document, timeMs, OPTIONS);
      }
    };
    sampleAll();
    expect(countsOf(collection).plansPrepared).toBe(3);
    collection.features[3] = rectangle("again", [0, 0, 5, 5], 2_000);
    sampleAll();
    expect(countsOf(collection).plansPrepared).toBe(4);
  });

  test("changing a sampled frame does not reach the next one", () => {
    const collection = scenes();
    const document = documentOf(collection);
    const expected = JSON.stringify(sampleFresh(collection, document, 750));
    const frame = getGeoJsonTimelineSceneAtTime(collection, document, 750, OPTIONS);
    for (const feature of frame.features) {
      const properties = feature.properties as unknown as { sourceIds: string[] };
      properties.sourceIds.push("changed");
      ringOf(feature as Feature)[0]![0] = 99;
    }
    expect(JSON.stringify(getGeoJsonTimelineSceneAtTime(collection, document, 750, OPTIONS))).toBe(
      expected,
    );
  });

  test("a scene at rest gives geometry of its own to every caller", () => {
    const collection = scenes();
    const document = documentOf(collection);
    const at = () => getGeoJsonTimelineSceneAtTime(collection, document, 100, OPTIONS);
    const expected = JSON.stringify(at());
    ringOf(at().features[0] as Feature)[0]![0] = 99;
    expect(JSON.stringify(at())).toBe(expected);
    expect(JSON.stringify(collection)).toBe(JSON.stringify(scenes()));
  });

  test("moving geometry is transformed for every sample, and only that", () => {
    const collection = scenes();
    const document = setGeoJsonTimelineFeatureTransform(documentOf(collection), "before", {
      points: [
        { offsetMs: 0, values: { longitudeOffset: 0 } },
        { offsetMs: 1_000, values: { longitudeOffset: 1 } },
      ],
    });
    for (const timeMs of [100, 200, 300]) {
      expect(
        JSON.stringify(getGeoJsonTimelineSceneAtTime(collection, document, timeMs, OPTIONS)),
      ).toBe(JSON.stringify(sampleFresh(collection, document, timeMs)));
    }
    expect(countsOf(collection).geometriesTransformed).toBe(1 + 3);
  });

  test("tracks a document no longer has lose their plans", () => {
    const collection = scenes();
    const document = documentOf(collection);
    getGeoJsonTimelineSceneAtTime(collection, document, 750, OPTIONS);
    const one = { ...document, tracks: document.tracks.slice(0, 1) };
    getGeoJsonTimelineSceneAtTime(collection, one, 750, OPTIONS);
    expect(countsOf(collection).plansPrepared).toBe(2);
    getGeoJsonTimelineSceneAtTime(collection, document, 750, OPTIONS);
    expect(countsOf(collection).plansPrepared).toBe(3);
  });
});
