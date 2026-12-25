# Getting Started

## Install

For full React map usage:

```sh
bun add @moritzbrantner/maps @moritzbrantner/ui react react-dom
```

```sh
npm install @moritzbrantner/maps @moritzbrantner/ui react react-dom
```

For `EditableGeoJsonMap` (`@moritzbrantner/maps/editor`) and the GeoJSON
timeline exports (`@moritzbrantner/maps/timeline`):

```sh
bun add @moritzbrantner/timeline-editor
```

When using Git sources instead of registry packages, follow
[Timeline Editor's install contract](https://github.com/moritzbrantner/timeline-editor#install).
Trust the Timeline Editor source package in Bun. Match the UI peer to Timeline
Editor's built UI commit. Editor Core arrives transitively with built exports.

When updating the Maps checkout, check the published commits with
`git ls-remote https://github.com/moritzbrantner/ui refs/heads/dist/ui` and
`git ls-remote https://github.com/moritzbrantner/editor-core refs/heads/dist/editor-core`.
Choose a Timeline Editor commit that uses those revisions, update the three
development dependencies together and regenerate `bun.lock`. Run
`bun scripts/verify-editor-distribution.ts` after a clean
`bun install --frozen-lockfile --ignore-scripts` to check both resolution
paths before staging Timeline Editor's build.

For core-only server or data usage:

```sh
bun add @moritzbrantner/maps
```

Import the maps stylesheet once in the app shell:

```ts
import "@moritzbrantner/maps/styles.css";
```

The package stylesheet is compiled CSS and includes MapLibre GL CSS. Consumers do
not need to run Tailwind over `@moritzbrantner/maps/styles.css`. The default
stylesheet does not include Tailwind preflight/global reset.

The import order does not matter. The package keeps its Tailwind utilities below
the `utilities` layer, so an app's own classes, such as `xl:sticky`, win.

Popups and tooltips use the app's `--popover` and `--popover-foreground` colors
when they are defined, and dark text on white otherwise.

If an app relied on the legacy reset from earlier package styles, import the
compatibility stylesheet instead:

```ts
import "@moritzbrantner/maps/styles.full.css";
```

React, React DOM, and `@moritzbrantner/ui` are required peers for rendered map
components. The optional `@moritzbrantner/timeline-editor` peer is only required
when importing `@moritzbrantner/maps/editor` or `@moritzbrantner/maps/timeline`.

## Basic Clustered Map

```tsx
import { ClusteredMap, type MapPoint } from "@moritzbrantner/maps";

const points: MapPoint[] = [
  {
    id: "warehouse-a",
    latitude: 52.52,
    longitude: 13.405,
    metrics: { demand: 42 },
  },
];

export function FleetMap() {
  return <ClusteredMap points={points} style={{ height: 420 }} />;
}
```

Set `mapDisplay="globe"` to render the same data with MapLibre GL JS native
globe projection:

```tsx
<ClusteredMap mapDisplay="globe" points={points} style={{ height: 420 }} />
```

## Controlled Viewport

Every map accepts `viewState`, `defaultViewState`, and `onViewStateChange`.
Passing `viewState` makes the viewport controlled. Use `defaultViewState` for
an uncontrolled initial viewport.

```tsx
import { useState } from "react";
import { ClusteredMap, type MapViewState } from "@moritzbrantner/maps";

export function ControlledMap() {
  const [viewState, setViewState] = useState<MapViewState>({
    center: [13.405, 52.52],
    zoom: 8,
  });

  return (
    <ClusteredMap
      points={points}
      viewState={viewState}
      onViewStateChange={setViewState}
      style={{ height: 420 }}
    />
  );
}
```

`initialViewState` remains available as a legacy alias, but new code should use
`defaultViewState`.

`onMapControllerReady` exposes imperative helpers for user-driven camera
changes:

```tsx
import { useRef } from "react";
import { ClusteredMap, type MapSurfaceController } from "@moritzbrantner/maps";

export function FleetMap() {
  const controllerRef = useRef<MapSurfaceController | null>(null);

  return (
    <>
      <button type="button" onClick={() => controllerRef.current?.fitPoints(points)}>
        Fit
      </button>
      <ClusteredMap
        onMapControllerReady={(controller) => {
          controllerRef.current = controller;
        }}
        points={points}
      />
    </>
  );
}
```

Use `fitBounds(...)`, `fitPoints(...)`, `fitGeoJson(...)`, or `flyTo(...)` for
programmatic viewport changes.

## Controlled Feature State

Feature hover and selection can be controlled with IDs. Existing callbacks such
as `onFeatureSelect` and `onFeatureHover` still receive the full feature.

```tsx
const [selectedFeatureId, setSelectedFeatureId] = useState<string | null>(null);
const [hoveredFeatureId, setHoveredFeatureId] = useState<string | null>(null);

<ClusteredMap
  hoveredFeatureId={hoveredFeatureId}
  onHoveredFeatureIdChange={setHoveredFeatureId}
  onSelectedFeatureIdChange={setSelectedFeatureId}
  points={points}
  selectedFeatureId={selectedFeatureId}
/>;
```

## Legends

Legend components compose with the existing map overlay slots:

```tsx
import { HeatMap, MapColorRampLegend } from "@moritzbrantner/maps";

<HeatMap points={stations} valueMetric="temperature">
  <MapColorRampLegend
    stops={[[0, "#67e8f9"], [1, "#dc2626"]]}
    title="Temperature"
  />
</HeatMap>;
```

## Typed Properties

Use generics to preserve domain-specific properties through tooltips, popups,
and helper outputs.

```tsx
type StoreProperties = {
  demand: number;
  region: "north" | "south";
};

const stores: Array<MapPoint<StoreProperties>> = [
  {
    id: "store-a",
    latitude: 52.52,
    longitude: 13.405,
    properties: { demand: 42, region: "north" },
  },
];

<ClusteredMap<StoreProperties>
  points={stores}
  renderFeatureTooltip={(feature) => feature.point.properties.region}
/>;
```
