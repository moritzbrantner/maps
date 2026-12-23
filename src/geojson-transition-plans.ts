import {
  createGeoJsonTransitionPlan,
  type GeoJsonTransitionOptions,
  type GeoJsonTransitionPlan,
} from "./geojson-transition";
import type { TemporalGeoJsonGeometryFeature } from "./temporal-geojson-types";

// Transition plans kept between samples of one scene (#173). A plan is reused only while the
// features and options it was made from are equal by value, so edits need no invalidation call,
// not even edits made in place.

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

export type RetainedTransitionPlans = {
  /** How often a plan was made, and how often one was asked for. */
  readonly counts: { prepared: number; requested: number };
  /** The plan between two scenes of a track. The plans keep the features: do not change them. */
  plan<TProperties extends Record<string, unknown>>(
    trackId: string,
    from: TemporalGeoJsonGeometryFeature<TProperties>[],
    to: TemporalGeoJsonGeometryFeature<TProperties>[],
    options: GeoJsonTransitionOptions,
  ): GeoJsonTransitionPlan<TProperties>;
  /** Drops the plans of tracks a document no longer has. */
  retainTracks(trackIds: readonly string[]): void;
};

export function createRetainedTransitionPlans(): RetainedTransitionPlans {
  /** Most recently used first. */
  const tracks = new Map<string, RetainedPlan[]>();
  const counts = { prepared: 0, requested: 0 };

  return {
    counts,
    plan<TProperties extends Record<string, unknown>>(
      trackId: string,
      from: TemporalGeoJsonGeometryFeature<TProperties>[],
      to: TemporalGeoJsonGeometryFeature<TProperties>[],
      options: GeoJsonTransitionOptions,
    ) {
      counts.requested += 1;
      const retained = tracks.get(trackId) ?? [];
      const index = retained.findIndex(
        (entry) =>
          equalValues(entry.options, options) &&
          equalValues(entry.from, from) &&
          equalValues(entry.to, to),
      );
      let entry = retained[index];
      if (entry) {
        retained.splice(index, 1);
      } else {
        counts.prepared += 1;
        const plan = createGeoJsonTransitionPlan(
          { features: from, type: "FeatureCollection" },
          { features: to, type: "FeatureCollection" },
          options,
        );
        entry = { from, options, plan: plan as GeoJsonTransitionPlan, to };
      }
      tracks.set(trackId, [entry, ...retained].slice(0, PLANS_PER_TRACK));
      // The plan was made from features equal to these, so it carries the same properties.
      return entry.plan as GeoJsonTransitionPlan<TProperties>;
    },
    retainTracks(trackIds) {
      if (tracks.size <= trackIds.length) return;
      const kept = new Set(trackIds);
      for (const trackId of tracks.keys()) {
        if (!kept.has(trackId)) tracks.delete(trackId);
      }
    },
  };
}

const plansBySource = new WeakMap<object, RetainedTransitionPlans>();

/** The plans of a source collection, which live as long as it does. */
export function retainedTransitionPlansOf(source: object): RetainedTransitionPlans {
  let plans = plansBySource.get(source);
  if (!plans) {
    plans = createRetainedTransitionPlans();
    plansBySource.set(source, plans);
  }
  return plans;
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
