import {
  createGeoJsonTransitionPlan,
  type GeoJsonTransitionOptions,
  type GeoJsonTransitionPlan,
} from "./geojson-transition";
import type {
  TemporalGeoJsonGeometryFeature,
  TemporalGeoJsonSupportedGeometry,
} from "./temporal-geojson-types";

// Work a timeline keeps between samples of one scene (#173): transformed geometries and the plans
// of its transitions. Both are reused only while what they were made from is equal by value, so
// edits need no invalidation call, not even edits made in place.

/** Plans kept per track: enough to scrub across neighbouring transitions. */
const PLANS_PER_TRACK = 4;
/** Nesting beyond this counts as changed; it also ends the comparison of cyclic properties. */
const MAX_DEPTH = 32;

type Features = readonly TemporalGeoJsonGeometryFeature<Record<string, unknown>>[];
type RetainedPlan = {
  from: Features;
  options: GeoJsonTransitionOptions;
  plan: GeoJsonTransitionPlan;
  to: Features;
};
type SourceGeometry = { coordinates?: unknown; type: string };
type RetainedGeometry = {
  /** A copy: the source may change in place. */
  coordinates: unknown;
  /** `null` for a geometry the timeline does not support. */
  geometry: TemporalGeoJsonSupportedGeometry | null;
  type: string;
  values: object;
};
type RetainedTrack = {
  /** By item id. */
  geometries: Map<string, RetainedGeometry>;
  /** Most recently used first. */
  plans: RetainedPlan[];
};

export type GeoJsonTimelineRetention = {
  /** How often plans and geometries were asked for, and how often they had to be made. */
  readonly counts: {
    geometriesRequested: number;
    geometriesTransformed: number;
    plansPrepared: number;
    plansRequested: number;
  };
  /** An item's geometry under `values`. It is shared: copy it before handing it out. */
  geometry(
    trackId: string,
    itemId: string,
    source: SourceGeometry,
    values: object,
    transform: () => TemporalGeoJsonSupportedGeometry | null,
  ): TemporalGeoJsonSupportedGeometry | null;
  /** The plan between two scenes of a track. It keeps the features: do not change them. */
  plan<TProperties extends Record<string, unknown>>(
    trackId: string,
    from: TemporalGeoJsonGeometryFeature<TProperties>[],
    to: TemporalGeoJsonGeometryFeature<TProperties>[],
    options: GeoJsonTransitionOptions,
  ): GeoJsonTransitionPlan<TProperties>;
  /** Drops what belongs to tracks and items a document no longer has. */
  retain(tracks: readonly { id: string; items: readonly { id: string }[] }[]): void;
};

export function createGeoJsonTimelineRetention(): GeoJsonTimelineRetention {
  const tracks = new Map<string, RetainedTrack>();
  const counts = {
    geometriesRequested: 0,
    geometriesTransformed: 0,
    plansPrepared: 0,
    plansRequested: 0,
  };
  const trackOf = (trackId: string) => {
    let track = tracks.get(trackId);
    if (!track) {
      track = { geometries: new Map(), plans: [] };
      tracks.set(trackId, track);
    }
    return track;
  };

  return {
    counts,
    geometry(trackId, itemId, source, values, transform) {
      counts.geometriesRequested += 1;
      const { geometries } = trackOf(trackId);
      const retained = geometries.get(itemId);
      if (
        retained?.type === source.type &&
        equalValues(retained.values, values) &&
        equalValues(retained.coordinates, source.coordinates)
      ) {
        return retained.geometry;
      }
      counts.geometriesTransformed += 1;
      const geometry = transform();
      geometries.set(itemId, {
        coordinates: copyArrays(source.coordinates),
        geometry,
        type: source.type,
        values,
      });
      return geometry;
    },
    plan<TProperties extends Record<string, unknown>>(
      trackId: string,
      from: TemporalGeoJsonGeometryFeature<TProperties>[],
      to: TemporalGeoJsonGeometryFeature<TProperties>[],
      options: GeoJsonTransitionOptions,
    ) {
      counts.plansRequested += 1;
      const track = trackOf(trackId);
      const index = track.plans.findIndex(
        (entry) =>
          equalValues(entry.options, options) &&
          equalValues(entry.from, from) &&
          equalValues(entry.to, to),
      );
      let entry = track.plans[index];
      if (entry) {
        track.plans.splice(index, 1);
      } else {
        counts.plansPrepared += 1;
        const plan = createGeoJsonTransitionPlan(
          { features: from, type: "FeatureCollection" },
          { features: to, type: "FeatureCollection" },
          options,
        );
        entry = { from, options, plan: plan as GeoJsonTransitionPlan, to };
      }
      track.plans = [entry, ...track.plans].slice(0, PLANS_PER_TRACK);
      // The plan was made from features equal to these, so it carries the same properties.
      return entry.plan as GeoJsonTransitionPlan<TProperties>;
    },
    retain(documentTracks) {
      if (tracks.size > documentTracks.length) {
        keepOnly(tracks, documentTracks);
      }
      for (const { id, items } of documentTracks) {
        const geometries = tracks.get(id)?.geometries;
        if (geometries && geometries.size > items.length) keepOnly(geometries, items);
      }
    },
  };
}

const retentionBySource = new WeakMap<object, GeoJsonTimelineRetention>();

/** The retained work of a source collection, which lives as long as it does. */
export function geoJsonTimelineRetentionOf(source: object): GeoJsonTimelineRetention {
  let retention = retentionBySource.get(source);
  if (!retention) {
    retention = createGeoJsonTimelineRetention();
    retentionBySource.set(source, retention);
  }
  return retention;
}

function keepOnly(entries: Map<string, unknown>, kept: readonly { id: string }[]) {
  const ids = new Set(kept.map(({ id }) => id));
  for (const id of entries.keys()) {
    if (!ids.has(id)) entries.delete(id);
  }
}

function copyArrays(value: unknown): unknown {
  return Array.isArray(value) ? value.map(copyArrays) : value;
}

/** Equality of JSON-like values, key order included: features keep it when serialized. */
function equalValues(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equalValues(value, right[index], depth + 1))
    );
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    keys.length === rightKeys.length &&
    keys.every(
      (key, index) => key === rightKeys[index] && equalValues(left[key], right[key], depth + 1),
    )
  );
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}
