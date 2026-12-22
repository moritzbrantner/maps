import type { ReactElement } from "react";

import type { MapRuntimeDataset } from "./map-runtime";

export const MAP_LAYER_COMPONENT_KIND = Symbol("@moritzbrantner/maps/layer-component-kind");

/**
 * Marks a wrapper Map Layer that the first-party Maps runtime can resolve to the layer it renders.
 *
 * The Maps runtime reads layer elements instead of mounting them, so a wrapper (`HeatFieldLayer`,
 * the Native Map Data layers) declares this pure, hook-free translation from its props to the
 * underlying layer element. Its React render uses the same translation.
 */
export const MAP_LAYER_COMPONENT_RESOLVE = Symbol("@moritzbrantner/maps/layer-component-resolve");

export type MapLayerResolveContext = {
  /** Looks up a registered Native Map Data dataset; throws outside a `MapEngineProvider`. */
  getDataset(datasetId: string): MapRuntimeDataset | null;
};

export type MapLayerResolver = (
  props: never,
  context: MapLayerResolveContext,
) => ReactElement | null;

export type MapLayerComponent = {
  /** `dataset` marks `MapDataset`: it registers data and renders no layer. */
  [MAP_LAYER_COMPONENT_KIND]?: "dataset" | "heat" | "measurement";
  [MAP_LAYER_COMPONENT_RESOLVE]?: MapLayerResolver;
};

export function defineMapLayerResolver<TProps>(
  component: unknown,
  resolve: (props: TProps, context: MapLayerResolveContext) => ReactElement | null,
) {
  Object.defineProperty(component, MAP_LAYER_COMPONENT_RESOLVE, { value: resolve });
}
