"use client";

import { validateMapsTileset, type MapsTileset } from "./maps-tileset";
import {
  resolveTilesetInteractiveLayerIds,
  type MapsTilesetFeature,
  type MapsTilesetLayers,
  type MapsVectorBasemapStyle,
} from "./maps-tileset-style";

import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { getBoundsFromPoints, type ViewportAggregationQuery } from "./aggregation";
import { MapsCanvasFlatRuntime, type MapsCanvasFlatRuntimeController } from "./canvas-flat-runtime";
import type { MapsRelief, MapsRendererStats } from "./maps-browser-runtime";
import {
  FeatureOverlays,
  type ContextMenuOverlayState,
  type FeatureOverlayState,
} from "./feature-overlays";
import { getBoundsFromGeoJson, type GeoJsonMapSource } from "./geojson-source";
import { splitMapViewChildren } from "./map-components";
import {
  defaultRasterMapStyle,
  joinClassNames,
  normalizeMapMaxZoom,
  resolveTileLayerOptions,
  type MapBounds,
  type MapFitBoundsOptions,
  type MapFlyToOptions,
  type MapSurfaceController,
  type MapViewState,
  type MapViewStateChangeReason,
  type RasterMapStyle,
} from "./map-display";
import type { MapContextMenuContext, MapFeatureContextMenuContext } from "./map-interaction";
import type { MapScreenInteractionState, MapScreenRenderFrame } from "./map-screen-render-frame";
import {
  MapsOverlayLayers,
  MapsInteractionLayers,
  type MapsOverlayLayersController,
  type MapsOverlayPopupSource,
  type MapsOverlayRetainedPoints,
  type MapsProjectCoordinate,
} from "./maps-overlay-layers";
import {
  MapHoverContext,
  MapSurfaceContext,
  MapViewStateContext,
  createMapHoverStore,
  isMapFeatureHovered,
  type MapSurfaceContextValue,
  type MapInteractionMode,
} from "./map-surface-context";
import { areMapViewStatesEqual, useControllableMapViewState } from "./map-view-state";
import { getFeatureCoordinate, isBlockedHoverPosition } from "./map-view-utils";
import type { MapsTileImageLoader } from "./maps-browser-runtime";
import type { MapViewProps as LegacyMapViewProps } from "./map-view-maplibre";

import type { MapsLayerInteraction, MapsLayerInteractionEvent } from "./maps-layer-interaction";

export type MapsMapViewProps = Omit<LegacyMapViewProps, "flatRuntime"> & {
  flatRuntime?: "maps";
  tileset?: MapsTileset;
  tilesetStyle?: MapsVectorBasemapStyle;
  /** MapLibre `circle`/`symbol` layers drawn over the Tileset, supported by flatRuntime="maps" only. */
  tilesetLayers?: MapsTilesetLayers;
  /**
   * Opt in to keeping downloaded Tileset bytes in browser Cache Storage across sessions
   * (flatRuntime="maps" only). Off by default; `budgetBytes` targets about 250 MiB.
   */
  tilePersistence?: boolean | import("./maps-tile-persistence").MapsTilePersistenceOptions;
  tileLimits?: import("./flat-runtime-wasm").MapsFlatRasterRuntimeConfig["limits"];
  /** Decoder for tile pixels, scoped to this Map View runtime. */
  createTileImageLoader?: () => MapsTileImageLoader;
};

/** MapLibre's default `clickTolerance`: pointer travel at which a press is a drag. */
const MAP_CLICK_TOLERANCE_PX = 3;

export function MapsMapView({
  children,
  className,
  createTileImageLoader,
  tileset,
  tilesetStyle,
  tilesetLayers,
  tilePersistence,
  tileLimits,
  dataBounds = null,
  defaultViewState,
  fitBoundsPadding = 56,
  fitToData = true,
  flatRuntime = "maps",
  initialViewState,
  mapDisplay = "flat",
  mapLabel = "Interactive map",
  mapStyle = defaultRasterMapStyle,
  maxBounds,
  maxZoom,
  onMapControllerReady,
  onMapContextMenu,
  onMapReady,
  onViewStateChange,
  renderMapContextMenu,
  showAttributionControl = true,
  style,
  viewState,
}: MapsMapViewProps) {
  const activeTileset = useMemo(() => tileset ? validateMapsTileset(tileset) : undefined, [tileset]);
  const resolvedMapStyle = useMemo(() => activeTileset ? { tiles: false as const } : resolveMapsRuntimeStyle(mapStyle), [mapStyle, activeTileset]);
  const sprite = useMemo(() => resolveMapsRuntimeSprite(mapStyle), [mapStyle]);
  const relief = useMemo(() => resolveMapsRuntimeRelief(mapStyle), [mapStyle]);
  const sky = useMemo(() => resolveMapsRuntimeSky(mapStyle), [mapStyle]);
  const background = useMemo(
    () => (activeTileset ? undefined : resolveMapsRuntimeBackground(mapStyle)),
    [activeTileset, mapStyle],
  );
  const tileSource = useMemo(() => resolveTileLayerOptions(resolvedMapStyle), [resolvedMapStyle]);
  const mapChildren = useMemo(() => splitMapViewChildren(children), [children]);
  // Unknown ids and layers other than circle/symbol fail closed before anything renders.
  const tilesetInteractiveLayerIds = useMemo(
    () => resolveTilesetInteractiveLayerIds(tilesetLayers),
    [tilesetLayers],
  );
  const tilesetInteractionRef = useRef({ ids: tilesetInteractiveLayerIds, layers: tilesetLayers });
  useLayoutEffect(() => {
    tilesetInteractionRef.current = { ids: tilesetInteractiveLayerIds, layers: tilesetLayers };
  }, [tilesetInteractiveLayerIds, tilesetLayers]);
  /** Whether a Tileset style feature is hovered, so leaving it reports one clear. */
  const tilesetHoveredRef = useRef(false);
  const runtimeControllerRef = useRef<MapsCanvasFlatRuntimeController | null>(null);
  const overlayControllerRef = useRef<MapsOverlayLayersController | null>(null);
  /** Where the primary pointer went down; a click that travelled farther is a drag end. */
  const pointerDownPositionRef = useRef<{ x: number; y: number } | null>(null);
  const lastFitBoundsKeyRef = useRef<string | null>(null);
  const blockedHoverPositionRef = useRef<{ x: number; y: number } | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [runtimeError, setRuntimeError] = useState<unknown>(null);
  // Hover and camera are separate subscriptions; the surface value stays stable (#119).
  const [hoverStore] = useState(createMapHoverStore);
  const setHovered = hoverStore.set;
  const [tooltip, setTooltip] = useState<FeatureOverlayState | null>(null);
  // `wasSelected`: a controlled selection has selected the popup's Map Feature since it opened.
  const [popup, setPopup] = useState<(FeatureOverlayState & { wasSelected?: boolean }) | null>(
    null,
  );
  const [contextMenu, setContextMenu] = useState<ContextMenuOverlayState | null>(null);
  const {
    controlled,
    setViewState,
    viewState: currentViewState,
  } = useControllableMapViewState({
    defaultViewState,
    display: "flat",
    fallback: { center: [12, 25], zoom: 1.6 },
    initialViewState,
    maxZoom,
    onViewStateChange,
    viewState,
  });
  // A saved controller outlives its Map View; once unmounted its commands are inert, not
  // camera changes delivered to an application that already released the map.
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  const interactionModesRef = useRef(new Map<string, { mode: Exclude<MapInteractionMode, "none"> }>());
  const interactionModeRef = useRef<MapInteractionMode>("none");
  const [interactionMode, setInteractionMode] = useState<MapInteractionMode>("none");
  const [interactionListeners] = useState(() => new Set<(event: MapsLayerInteractionEvent) => boolean | void>());
  const emitInteraction = useCallback((event: MapsLayerInteractionEvent) => {
    let consumed = false;
    for (const listener of interactionListeners) {
      consumed = listener(event) === true || consumed;
    }
    return consumed;
  }, [interactionListeners]);
  const rootRef = useRef<HTMLDivElement>(null);
  const ownedPointerRef = useRef<number | null>(null);
  const cancelledClickRef = useRef(false);
  const cancelInteraction = useCallback(() => {
    const pointer = ownedPointerRef.current;
    cancelledClickRef.current = pointer !== null || pointerDownPositionRef.current !== null;
    ownedPointerRef.current = null;
    pointerDownPositionRef.current = null;
    if (pointer !== null && rootRef.current?.hasPointerCapture?.(pointer)) {
      rootRef.current.releasePointerCapture(pointer);
    }
    emitInteraction({ type: "cancel" });
  }, [emitInteraction]);
  const registerInteractionMode = useCallback((id: string, mode: Exclude<MapInteractionMode, "none">) => {
    const modes = interactionModesRef.current;
    const token = { mode };
    // Registration identity keeps an old cleanup from releasing a newer owner with the same ID.
    const sync = () => {
      const values = Array.from(modes.values(), (entry) => entry.mode);
      let next: MapInteractionMode = "none";
      if (values.includes("editing")) {
        next = "editing";
      } else if (values.includes("measurement")) {
        next = "measurement";
      }
      if (next !== interactionModeRef.current) {
        cancelInteraction();
        runtimeControllerRef.current?.cancelNavigation?.();
        interactionModeRef.current = next;
        setInteractionMode(next);
      }
    };
    modes.set(id, token);
    sync();
    return () => {
      if (modes.get(id) === token) {
        modes.delete(id);
        sync();
      }
    };
  }, [cancelInteraction]);
  const measurementReleaseRef = useRef<(() => void) | null>(null);
  const setMeasurementActive = useCallback((active: boolean) => {
    measurementReleaseRef.current?.();
    measurementReleaseRef.current = active ? registerInteractionMode("__measurement", "measurement") : null;
  }, [registerInteractionMode]);
  const [mapsInteraction] = useState<MapsLayerInteraction>(() => ({
    getMode: () => interactionModeRef.current,
    getPitch: () => runtimeControllerRef.current?.getViewState().pitch ?? 0,
    project: (coordinate) => runtimeControllerRef.current?.project(coordinate) ?? null,
    subscribe(listener) {
      interactionListeners.add(listener);
      return () => { interactionListeners.delete(listener); };
    },
  }));
  useEffect(() => () => { emitInteraction({ type: "cancel" }); }, [emitInteraction]);
  const emitPointerInteraction = (type: "click" | "move", clientX: number, clientY: number) => {
    const root = rootRef.current;
    const runtime = runtimeControllerRef.current;
    if (!root || !runtime || interactionListeners.size === 0) return false;
    // Moves refer to the presented camera; flushing here would drain a pending pan per pointer event.
    if (type === "click") runtime.flushCameraFrame();
    if ((runtime.getViewState().pitch ?? 0) !== 0 && interactionModeRef.current !== "none") {
      cancelInteraction();
      return true;
    }
    const bounds = root.getBoundingClientRect();
    const position = { x: clientX - bounds.left, y: clientY - bounds.top };
    const coordinates =
      runtime.terrain?.()?.unproject(position.x, position.y) ??
      runtime.unproject(position.x, position.y);
    return emitInteraction({ type, position, coordinates });
  };
  const resolvedMaxZoom = normalizeMapMaxZoom(maxZoom);

  // React constrains the controlled prop before it reaches the runtime, so the runtime's
  // own correction never fires: the owner hears here that a limit changed its camera.
  useEffect(() => {
    if (viewState && !areMapViewStatesEqual(viewState, currentViewState)) {
      setViewState(currentViewState, "prop-change");
    }
  }, [currentViewState, setViewState, viewState]);
  const currentViewStateRef = useRef(currentViewState);
  useLayoutEffect(() => {
    currentViewStateRef.current = currentViewState;
  });

  // An uncontrolled camera leads its view state, as MapLibre's: the runtime moves and renders
  // it imperatively and `onViewStateChange` fires every camera frame, while React state (and
  // the view-state consumers) follow once the camera settles, as on MapLibre's `moveend`
  // (#343). A controlled view follows its prop every frame.
  const setViewStateRef = useRef(setViewState);
  useLayoutEffect(() => {
    setViewStateRef.current = setViewState;
  });
  const cameraSettleRef = useRef<{
    frame: number | null;
    moved: boolean;
    pending: { next: MapViewState; reason: MapViewStateChangeReason } | null;
  }>({ frame: null, moved: false, pending: null });
  useEffect(() => {
    const settle = cameraSettleRef.current;
    return () => {
      if (settle.frame !== null) cancelAnimationFrame(settle.frame);
      settle.frame = null;
      settle.pending = null;
    };
  }, []);
  const handleRuntimeViewState = useCallback(
    (next: MapViewState, reason: MapViewStateChangeReason) => {
      if (controlled) {
        setViewState(next, reason);
        return;
      }
      setViewState(next, reason, { commit: false });
      const settle = cameraSettleRef.current;
      settle.pending = { next, reason };
      settle.moved = true;
      if (settle.frame !== null) return;
      const check = () => {
        // Settled once a whole animation frame passed without a camera change.
        if (settle.moved) {
          settle.moved = false;
          settle.frame = requestAnimationFrame(check);
          return;
        }
        settle.frame = null;
        const pending = settle.pending;
        settle.pending = null;
        if (pending) setViewStateRef.current(pending.next, pending.reason);
      };
      settle.frame = requestAnimationFrame(check);
    },
    [controlled, setViewState],
  );

  const getFeatureId = useCallback((feature: unknown, getId?: (feature: never) => string) => {
    if (getId) {
      return getId(feature as never);
    }

    if (feature && typeof feature === "object") {
      const record = feature as Record<string, unknown>;
      const point = record.point as Record<string, unknown> | undefined;
      const flow = record.flow as Record<string, unknown> | undefined;

      return String(point?.id ?? flow?.id ?? record.id ?? record.clusterId ?? "");
    }

    return "";
  }, []);

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const closeFeaturePopup = useCallback(() => {
    setPopup(null);
  }, []);

  /**
   * Whether the committed controlled selection selects a rendered Map Feature, so a popup
   * opened for an already selected feature closes once that selection moves away.
   */
  const isOverlaySelectedRef = useRef<(overlayKey: string) => boolean>(() => false);

  /** Closes feature overlays whose Map Feature is no longer rendered. */
  const retireFeatureOverlays = useCallback(
    (
      isRendered: (overlayKey: string) => boolean,
      latestPopup?: (overlayKey: string) => MapsOverlayPopupSource | undefined,
      isSelected?: (overlayKey: string) => boolean,
    ) => {
      isOverlaySelectedRef.current = isSelected ?? (() => false);
      const keep = <TOverlay extends { overlayKey?: string } | null>(overlay: TOverlay) =>
        overlay?.overlayKey === undefined || isRendered(overlay.overlayKey) ? overlay : null;
      setPopup((overlay) => {
        let kept = keep(overlay);
        const overlayKey = kept?.overlayKey;
        if (!kept || overlayKey === undefined) return kept;
        // A popup whose feature the controlled selection selected closes once it no longer does.
        const selected = isSelected?.(overlayKey) === true;
        if (kept.wasSelected && !selected) return null;
        if (selected && !kept.wasSelected) kept = { ...kept, wasSelected: true };
        const latest = latestPopup?.(overlayKey);
        return latest && (latest.render !== kept.render || latest.feature !== kept.feature)
          ? { ...kept, feature: latest.feature, render: latest.render }
          : kept;
      });
      setContextMenu(keep);
    },
    [],
  );

  const handleBackgroundClick = useCallback(() => {
    blockedHoverPositionRef.current = null;
    setHovered(null);
    setTooltip(null);
    setPopup(null);
    setContextMenu(null);
  }, []);

  const fitBoundsNow = useCallback(
    (
      bounds: MapBounds | null,
      options: MapFitBoundsOptions & { reason?: MapViewStateChangeReason } = {},
    ) => {
      const runtime = runtimeControllerRef.current;
      if (!bounds || !runtime) {
        return;
      }

      runtime.fitBounds(bounds, {
        ...options,
        maxZoom: options.maxZoom ?? resolvedMaxZoom,
        padding: options.padding ?? fitBoundsPadding,
      });
    },
    [fitBoundsPadding, resolvedMaxZoom],
  );

  const fitToDataNow = useCallback(() => {
    fitBoundsNow(dataBounds, { padding: fitBoundsPadding, reason: "fit-to-data" });
  }, [dataBounds, fitBoundsNow, fitBoundsPadding]);

  const flyToNow = useCallback(
    (next: MapViewState, options: MapFlyToOptions = {}) => {
      const runtime = runtimeControllerRef.current;

      if (runtime) {
        // `animate: false` is an immediate jump; otherwise the runtime animates the flight
        // (#433). React only issues the command and follows the presented frames.
        if (options.animate === false) {
          runtime.setViewState(next, "fly-to");
        } else {
          runtime.flyTo(
            next,
            options.durationMs === undefined ? {} : { durationMs: options.durationMs },
          );
        }
        return;
      }

      if (!unmountedRef.current) setViewState(next, "fly-to");
    },
    [setViewState],
  );

  const setSurfaceViewState = useCallback(
    (next: MapViewState, reason: MapViewStateChangeReason = "programmatic") => {
      const runtime = runtimeControllerRef.current;
      // A cluster expansion keeps the presented bearing and pitch.
      const camera =
        reason === "cluster-expand"
          ? (runtime?.getViewState() ?? currentViewStateRef.current)
          : null;
      const resolvedNext = camera
        ? {
            ...next,
            ...(camera.bearing === undefined ? {} : { bearing: camera.bearing }),
            ...(camera.pitch === undefined ? {} : { pitch: camera.pitch }),
          }
        : next;

      if (runtime) {
        runtime.setViewState(resolvedNext, reason);
        return;
      }

      if (!unmountedRef.current) setViewState(resolvedNext, reason);
    },
    [setViewState],
  );

  const projectCoordinate = useMemo<MapsProjectCoordinate>(() => {
    const project = ((coordinates: [longitude: number, latitude: number]) =>
      runtimeControllerRef.current?.project(coordinates) ?? null) as MapsProjectCoordinate;
    project.projectPacked = (coordinates) =>
      runtimeControllerRef.current?.projectPacked(coordinates) ?? null;
    return project;
  }, [isReady]);

  const unprojectCoordinate = useCallback(
    (x: number, y: number) => {
      return runtimeControllerRef.current?.unproject(x, y) ?? null;
    },
    [isReady],
  );

  const terrainSurface = useCallback(
    () => runtimeControllerRef.current?.terrain?.() ?? null,
    [],
  );

  const mapPlaneScale = useCallback(
    (x: number, y: number) => runtimeControllerRef.current?.mapPlaneScale?.(x, y) ?? null,
    [],
  );

  const canvasPatternSource = useCallback(
    () => runtimeControllerRef.current?.getCanvasPatternSource?.() ?? null,
    [],
  );

  const renderApplicationFrame = useCallback(
    (frame: MapScreenRenderFrame<unknown>, interaction: MapScreenInteractionState) =>
      runtimeControllerRef.current?.renderApplicationFrame?.(frame, interaction) ?? false,
    [],
  );

  const retainedPoints = useMemo<MapsOverlayRetainedPoints>(
    () => ({
      active: () => runtimeControllerRef.current?.isRetainedApplicationPointsActive?.() ?? false,
      render: (frame, interaction, size) =>
        runtimeControllerRef.current?.renderRetainedApplicationPoints?.(frame, interaction, size) ??
        false,
    }),
    [],
  );

  const getViewportAggregationQuery = useCallback(
    (_width: number, _height: number): ViewportAggregationQuery | null => {
      const runtime = runtimeControllerRef.current;
      if (!runtime) return null;

      return {
        bounds: runtime.getVisibleBounds(),
        spansFullWorld: runtime.getVisibleSpansFullWorld(),
        zoom: runtime.getViewState().zoom,
      };
    },
    [isReady],
  );

  const handleMapContextMenu = useCallback(
    (input: {
      client: { x: number; y: number };
      coordinates: [longitude: number, latitude: number];
      position: { x: number; y: number };
    }) => {
      // The runtime delivers this on release and drops it after a rotate drag (MapLibre's
      // rotate semantics), so a right-drag never opens a feature menu or selects a feature.
      if (overlayControllerRef.current?.handleContextMenuAtClientPoint(input.client.x, input.client.y)) {
        return;
      }
      const context: MapContextMenuContext = {
        close: closeContextMenu,
        coordinates: input.coordinates,
        position: input.position,
      };

      blockedHoverPositionRef.current = null;
      setHovered(null);
      setTooltip(null);
      setPopup(null);

      startTransition(() => {
        onMapContextMenu?.(context);
      });

      if (!renderMapContextMenu) {
        setContextMenu(null);
        return;
      }

      setContextMenu({
        context,
        position: input.position,
        render: renderMapContextMenu as (context: unknown) => ReactNode,
      });
    },
    [closeContextMenu, onMapContextMenu, renderMapContextMenu],
  );

  // Controller identity describes runtime availability, not camera frequency.
  // Publish current actions only after commit; saved controller handles continue
  // to use the newest bounds/options without speculative-render side effects.
  const controllerActions = useRef({ fitBoundsNow, fitToDataNow, flyToNow, setSurfaceViewState });
  useLayoutEffect(() => {
    controllerActions.current = { fitBoundsNow, fitToDataNow, flyToNow, setSurfaceViewState };
  });
  const [controller] = useState<
    MapSurfaceController &
      Pick<
        MapsCanvasFlatRuntimeController,
        "getRetainedVectorBasemap" | "getVisibleTiles" | "subscribeBaseRenderer"
      > & { getRendererStats(): MapsRendererStats | null }
  >(() => ({
    display: "flat",
    fitToData: () => controllerActions.current.fitToDataNow(),
    fitBounds: (bounds, options) => controllerActions.current.fitBoundsNow(bounds, options),
    fitPoints: (points, options) =>
      controllerActions.current.fitBoundsNow(getBoundsFromPoints(points), options),
    fitGeoJson: (source, options) =>
      controllerActions.current.fitBoundsNow(
        getBoundsFromGeoJson(source as GeoJsonMapSource),
        options,
      ),
    flyTo: (next, options) => controllerActions.current.flyToNow(next, options),
    // A read after `setViewState` sees the new camera, as MapLibre's after `jumpTo`.
    getViewState: () => {
      const runtime = runtimeControllerRef.current;
      if (!runtime) return currentViewStateRef.current;
      runtime.flushCameraFrame();
      return runtime.getViewState();
    },
    getRendererStats: () => runtimeControllerRef.current?.getRendererStats() ?? null,
    getRetainedVectorBasemap: () =>
      runtimeControllerRef.current?.getRetainedVectorBasemap() ?? null,
    getVisibleTiles: () => runtimeControllerRef.current?.getVisibleTiles() ?? [],
    setViewState: (next, reason) => controllerActions.current.setSurfaceViewState(next, reason),
    subscribeBaseRenderer: (listener) =>
      runtimeControllerRef.current?.subscribeBaseRenderer(listener) ?? (() => {}),
  }));
  useLayoutEffect(() => {
    if (isReady) onMapControllerReady?.(controller);
  }, [controller, isReady, onMapControllerReady]);

  useEffect(() => {
    if (!isReady || !fitToData || controlled || initialViewState || defaultViewState || viewState) {
      return;
    }

    const boundsKey = dataBounds?.map((value) => Number(value.toFixed(6))).join(",") ?? null;

    if (!boundsKey || lastFitBoundsKeyRef.current === boundsKey) {
      return;
    }

    lastFitBoundsKeyRef.current = boundsKey;
    fitToDataNow();
  }, [
    controlled,
    dataBounds,
    defaultViewState,
    fitToData,
    fitToDataNow,
    initialViewState,
    isReady,
    viewState,
  ]);

  const surface = useMemo<MapSurfaceContextValue>(
    () => ({
      closeFeaturePopup,
      display: "flat",
      handleBackgroundClick,
      handleFeatureClick(feature, position, options) {
        if (options?.suppress) {
          return;
        }

        const featureId = getFeatureId(feature, options?.getFeatureId as never) || null;

        setContextMenu(null);
        setHovered(null);
        setTooltip(null);
        blockedHoverPositionRef.current = position;

        startTransition(() => {
          options?.onFeatureSelect?.(feature);
          options?.onSelectedFeatureIdChange?.(featureId, {
            feature,
            featureId,
            source: "click",
          });
        });

        if (options?.renderFeaturePopup) {
          setPopup({
            feature,
            position,
            overlayKey: options?.overlayKey,
            render: options.renderFeaturePopup as (feature: unknown) => ReactNode,
            wasSelected:
              options.overlayKey !== undefined && isOverlaySelectedRef.current(options.overlayKey),
          });
        }
      },
      handleFeatureContextMenu(feature, position, options) {
        if (options?.suppress) {
          return;
        }

        const featureId = getFeatureId(feature, options?.getFeatureId as never) || null;
        const coordinates = options?.coordinates ?? getFeatureCoordinate(feature);
        const featureContext: MapFeatureContextMenuContext<typeof feature> = {
          close: closeContextMenu,
          coordinates,
          feature,
          position,
        };

        blockedHoverPositionRef.current = position;
        setHovered(null);
        setTooltip(null);

        startTransition(() => {
          options?.onFeatureContextMenu?.(feature);
          options?.onFeatureSelect?.(feature);
          options?.onSelectedFeatureIdChange?.(featureId, {
            feature,
            featureId,
            source: "context-menu",
          });
        });

        if (options?.renderFeatureContextMenu) {
          setPopup(null);
          setContextMenu({
            context: featureContext,
            position,
            overlayKey: options?.overlayKey,
            render: (value) =>
              options.renderFeatureContextMenu!(
                (value as MapFeatureContextMenuContext<typeof feature>).feature,
                value as MapFeatureContextMenuContext<typeof feature>,
              ),
          });
          return;
        }

        setContextMenu(null);

        if (options?.renderFeaturePopup) {
          setPopup({
            feature,
            position,
            overlayKey: options?.overlayKey,
            render: options.renderFeaturePopup as (feature: unknown) => ReactNode,
            wasSelected:
              options.overlayKey !== undefined && isOverlaySelectedRef.current(options.overlayKey),
          });
        }
      },
      handleFeatureHover(feature, position, options) {
        const featureId = feature
          ? getFeatureId(feature, options?.getFeatureId as never) || null
          : null;

        startTransition(() => {
          options?.onFeatureHover?.(feature);
          options?.onHoveredFeatureIdChange?.(featureId, {
            feature,
            featureId,
            source: feature ? "hover" : "clear",
          });
        });

        if (!feature || !position) {
          blockedHoverPositionRef.current = null;
          setHovered(null);
          setTooltip(null);
          return;
        }

        if (isBlockedHoverPosition(blockedHoverPositionRef.current, position)) {
          return;
        }

        blockedHoverPositionRef.current = null;
        setHovered({ feature, id: featureId });

        if (options?.renderFeatureTooltip) {
          setTooltip({
            feature,
            position,
            render: options.renderFeatureTooltip as (feature: unknown) => ReactNode,
          });
        }
      },
      isFeatureHovered(feature, hoveredFeatureId, getId) {
        if (hoveredFeatureId) {
          return getFeatureId(feature, getId as never) === hoveredFeatureId;
        }

        return isMapFeatureHovered(
          hoverStore.get(),
          getFeatureId(feature, getId as never),
          feature,
        );
      },
      isFeatureSelected(feature, selectedFeatureId, getId) {
        if (!selectedFeatureId) {
          return false;
        }

        return getFeatureId(feature, getId as never) === selectedFeatureId;
      },
      mapsInteraction,
      isMeasuring: interactionMode === "measurement",
      interactionMode,
      flatMap: null,
      maplibre: null,
      maplibreMap: null,
      registerMapLibreLayer() {
        throwUnsupportedMapsInteraction();
      },
      registerInteractionMode,
      requestRender: () => undefined,
      setMeasurementActive,
      setViewState: setSurfaceViewState,
    }),
    [
      closeContextMenu,
      closeFeaturePopup,
      interactionMode,
      mapsInteraction,
      registerInteractionMode,
      setMeasurementActive,
      getFeatureId,
      handleBackgroundClick,
      hoverStore,
      setHovered,
      setSurfaceViewState,
    ],
  );

  /**
   * The topmost feature of the interactive Tileset style layers under a client point, as Rust
   * placed and drew it (#346), with the point in viewport CSS px.
   */
  const pickTilesetFeature = (
    root: HTMLElement,
    clientX: number,
    clientY: number,
  ): { feature: MapsTilesetFeature | null; position: { x: number; y: number } } | null => {
    const { ids } = tilesetInteractionRef.current;
    const controller = runtimeControllerRef.current;
    if (ids.length === 0 || !controller) return null;
    const rect = root.getBoundingClientRect();
    const position = { x: clientX - rect.left, y: clientY - rect.top };
    return { feature: controller.queryRenderedFeatures(position, ids)[0] ?? null, position };
  };
  const clearTilesetHover = () => {
    if (!tilesetHoveredRef.current) return;
    tilesetHoveredRef.current = false;
    surface.handleFeatureHover(null, null, tilesetInteractionRef.current.layers);
  };
  /** Style layers draw under the overlay layers, so their hover applies first. */
  const hoverTilesetFeature = (root: HTMLElement, clientX: number, clientY: number) => {
    const pick = pickTilesetFeature(root, clientX, clientY);
    if (!pick?.feature) {
      clearTilesetHover();
      return false;
    }
    tilesetHoveredRef.current = true;
    surface.handleFeatureHover(pick.feature, pick.position, tilesetInteractionRef.current.layers);
    return true;
  };
  const clickTilesetFeature = (root: HTMLElement, clientX: number, clientY: number) => {
    const pick = pickTilesetFeature(root, clientX, clientY);
    if (!pick?.feature) return false;
    surface.handleFeatureClick(pick.feature, pick.position, tilesetInteractionRef.current.layers);
    return true;
  };

  if (runtimeError) {
    throw normalizeRuntimeError(runtimeError);
  }
  if (mapDisplay !== "flat" || flatRuntime !== "maps") {
    throw new Error("The Maps runtime only supports flat MapView execution.");
  }
  if (onMapReady) {
    throw new Error(
      'onMapReady is MapLibre-specific and is unavailable with flatRuntime="maps"; use onMapControllerReady instead.',
    );
  }

  const rootClassName = joinClassNames("mb-maps", className);
  const attribution = activeTileset?.attribution ?? (
    tileSource?.options.attribution ??
    (typeof resolvedMapStyle !== "string" &&
    "attribution" in resolvedMapStyle &&
    typeof resolvedMapStyle.attribution === "string"
      ? resolvedMapStyle.attribution
      : undefined));
  const fallbackCursor = typeof style?.cursor === "string" ? style.cursor : "";

  return (
    <MapSurfaceContext.Provider value={surface}>
      <MapViewStateContext.Provider value={currentViewState}>
      <MapHoverContext.Provider value={hoverStore}>
      <div
        ref={rootRef}
        tabIndex={0}
        data-map-interaction-mode={interactionMode}
        aria-label={mapLabel}
        className={rootClassName}
        data-map-ready={isReady ? "true" : "false"}
        data-map-runtime="maps"
        onClickCapture={(event) => {
          if (!isMapsSurfaceEventTarget(event.target, event.currentTarget)) return;
          if (cancelledClickRef.current) {
            cancelledClickRef.current = false;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const down = pointerDownPositionRef.current;
          pointerDownPositionRef.current = null;

          // MapLibre's clickTolerance: a release this far from the press ends a drag and
          // clicks nothing, neither a feature nor the background.
          if (
            down &&
            Math.hypot(event.clientX - down.x, event.clientY - down.y) >= MAP_CLICK_TOLERANCE_PX
          ) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }

          const consumed = emitPointerInteraction("click", event.clientX, event.clientY);
          if (consumed || interactionModeRef.current !== "none") {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          // Layer-scoped, as MapLibre's: the style layers and the overlay layers each pick.
          const styleClicked = clickTilesetFeature(event.currentTarget, event.clientX, event.clientY);
          const overlayClicked =
            overlayControllerRef.current?.handleClickAtClientPoint(event.clientX, event.clientY) ??
            false;
          if (styleClicked || overlayClicked) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onKeyDownCapture={(event) => {
          if (event.key === "Escape") cancelInteraction();
        }}
        onPointerCancelCapture={cancelInteraction}
        onLostPointerCapture={(event) => {
          if (ownedPointerRef.current === event.pointerId) cancelInteraction();
        }}
        onPointerUpCapture={(event) => {
          if (ownedPointerRef.current !== event.pointerId) return;
          ownedPointerRef.current = null;
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerDownCapture={(event) => {
          if (!isMapsSurfaceEventTarget(event.target, event.currentTarget)) return;
          cancelledClickRef.current = false;
          if (interactionModeRef.current !== "none" && event.button === 0 && !event.ctrlKey) {
            if (ownedPointerRef.current !== null) {
              cancelInteraction();
            } else {
              ownedPointerRef.current = event.pointerId;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }
            event.stopPropagation();
          }
          pointerDownPositionRef.current =
            event.pointerType === "mouse" && event.button !== 0
              ? null
              : { x: event.clientX, y: event.clientY };
        }}
        onPointerLeave={(event) => {
          clearTilesetHover();
          overlayControllerRef.current?.clearHover();
          event.currentTarget.style.cursor = fallbackCursor;
        }}
        onPointerMoveCapture={(event) => {
          if (!isMapsSurfaceEventTarget(event.target, event.currentTarget)) return;
          emitPointerInteraction("move", event.clientX, event.clientY);
          if (ownedPointerRef.current !== null) event.stopPropagation();
        }}
        onPointerMove={(event) => {
          if (interactionModeRef.current !== "none") {
            event.currentTarget.style.cursor = "crosshair";
            return;
          }
          if (!isMapsSurfaceEventTarget(event.target, event.currentTarget)) {
            clearTilesetHover();
            overlayControllerRef.current?.clearHover();
            event.currentTarget.style.cursor = fallbackCursor;
            return;
          }

          const target = event.target;
          // As in MapLibre, pointer moves owned by a camera gesture fire no hover changes:
          // the feature under the pointer moves with it.
          if (
            target instanceof HTMLCanvasElement &&
            typeof target.hasPointerCapture === "function" &&
            target.hasPointerCapture(event.pointerId)
          ) {
            return;
          }
          const styleHit = hoverTilesetFeature(event.currentTarget, event.clientX, event.clientY);
          const hit =
            overlayControllerRef.current?.handleHoverAtClientPoint(event.clientX, event.clientY) ??
            null;
          event.currentTarget.style.cursor = hit || styleHit ? "pointer" : fallbackCursor;
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget || event.target instanceof HTMLCanvasElement) {
            handleBackgroundClick();
          }
        }}
        style={{
          minHeight: 480,
          position: "relative",
          width: "100%",
          ...style,
        }}
      >
        <MapsCanvasFlatRuntime
          tileset={activeTileset}
          tilesetStyle={tilesetStyle}
          tilesetLayers={tilesetLayers}
          tilePersistence={tilePersistence}
          sprite={sprite}
          relief={relief}
          sky={sky}
          background={background}
          tileLimits={tileLimits}
          createTileImageLoader={createTileImageLoader}
          mapStyle={resolvedMapStyle}
          maxBounds={maxBounds}
          maxZoom={resolvedMaxZoom}
          onTerrainFrame={() => overlayControllerRef.current?.redrawOnTerrain()}
          onCameraFrame={() => {
            overlayControllerRef.current?.redraw();
            // Only an active measurement/editing mode is restricted to an unpitched camera;
            // cancelling otherwise would swallow ordinary clicks on a pitched map.
            if (
              interactionModeRef.current !== "none" &&
              (runtimeControllerRef.current?.getViewState().pitch ?? 0) !== 0
            ) {
              cancelInteraction();
            }
            emitInteraction({ type: "camera" });
          }}
          onContextMenu={handleMapContextMenu}
          onControllerReady={(controller) => {
            runtimeControllerRef.current = controller;
            if (!controller) {
              setIsReady(false);
            }
          }}
          onError={(error) => {
            if (!isReady) {
              setRuntimeError(error);
            }
          }}
          onReady={() => {
            setIsReady(true);
          }}
          onViewStateChange={handleRuntimeViewState}
          viewState={currentViewState}
        />
        <MapsOverlayLayers
          ref={overlayControllerRef}
          getViewport={getViewportAggregationQuery}
          mapPlaneScale={mapPlaneScale}
          project={projectCoordinate}
          renderApplicationFrame={renderApplicationFrame}
          canvasPatternSource={canvasPatternSource}
          retainedPoints={retainedPoints}
          retireFeatureOverlays={retireFeatureOverlays}
          surface={surface}
          terrain={terrainSurface}
          unproject={unprojectCoordinate}
        >
          {mapChildren.layers}
        </MapsOverlayLayers>
        <MapsInteractionLayers>{mapChildren.layers}</MapsInteractionLayers>
        {showAttributionControl && attribution ? (
          <div
            className="mb-maps__attribution"
            style={{
              bottom: 4,
              fontSize: 11,
              position: "absolute",
              right: 6,
              zIndex: 2,
            }}
          >
            {attribution}
          </div>
        ) : null}
        {mapChildren.overlays.length > 0 ? (
          <div className="mb-maps__overlays">{mapChildren.overlays}</div>
        ) : null}
        <FeatureOverlays
          contextMenu={contextMenu}
          popup={popup}
          tooltip={tooltip}
          onCloseContextMenu={closeContextMenu}
          onClosePopup={closeFeaturePopup}
        />
      </div>
      </MapHoverContext.Provider>
      </MapViewStateContext.Provider>
    </MapSurfaceContext.Provider>
  );
}

function isMapsSurfaceEventTarget(target: EventTarget | null, root: HTMLDivElement) {
  return (
    target === root ||
    (target instanceof HTMLCanvasElement && target.dataset.flatRuntime === "maps")
  );
}

/**
 * The style's `sprite` URL (#323), read from the same MapLibre style object MapLibre gets,
 * whatever basemap Maps draws. Multi-sprite arrays are not supported yet.
 */
function resolveMapsRuntimeSprite(mapStyle: string | RasterMapStyle): string | undefined {
  if (typeof mapStyle === "string") return undefined;
  const sprite = (mapStyle as { sprite?: unknown }).sprite;
  if (sprite === undefined || typeof sprite === "string") return sprite;
  throw new Error('flatRuntime="maps" supports a single sprite URL, not sprite arrays.');
}

/** The style's `sky`, for the band above the horizon (#379); undefined when it has none. */
function resolveMapsRuntimeSky(mapStyle: string | RasterMapStyle): string | undefined {
  if (typeof mapStyle === "string" || !("version" in mapStyle)) return undefined;
  const sky = (mapStyle as unknown as { sky?: unknown }).sky;
  return sky === undefined ? undefined : JSON.stringify({ sky });
}

/**
 * The style's relief (#324): `hillshade` layers on `raster-dem` sources and `terrain`, read
 * from the same MapLibre style object MapLibre gets. Undefined when the style has neither.
 */
function resolveMapsRuntimeRelief(mapStyle: string | RasterMapStyle): MapsRelief | undefined {
  if (typeof mapStyle === "string" || !("version" in mapStyle)) return undefined;
  const style = mapStyle as unknown as {
    layers?: readonly { type?: unknown }[];
    sources?: Record<string, { type?: unknown; tiles?: unknown }>;
    terrain?: unknown;
  };
  const hasRelief =
    Boolean(style.terrain) || (style.layers ?? []).some((layer) => layer.type === "hillshade");
  if (!hasRelief) return undefined;
  const sources: MapsRelief["sources"] = {};
  for (const [id, source] of Object.entries(style.sources ?? {})) {
    if (source?.type !== "raster" && source?.type !== "raster-dem") continue;
    if (!Array.isArray(source.tiles) || typeof source.tiles[0] !== "string") {
      throw new Error(`flatRuntime="maps" needs a tiles array on relief source "${id}".`);
    }
    sources[id] = { dem: source.type === "raster-dem", url: source.tiles[0] };
  }
  return {
    sources,
    style: JSON.stringify({ layers: style.layers, sources: style.sources, terrain: style.terrain }),
  };
}

type MapsStyleBackgroundLayer = {
  id?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
  type?: unknown;
} & Record<string, unknown>;

/**
 * A background layer is accepted only as the sole layer of a source-free style, painting one
 * literal color. Anything else stays MapLibre-owned: this is not style evaluation (#170).
 */
function assertConstantBackgroundOnlyStyle(style: {
  layers?: readonly MapsStyleBackgroundLayer[];
  sources?: Record<string, unknown>;
  terrain?: unknown;
}) {
  const layers = style.layers ?? [];
  if (layers.length !== 1 || Object.keys(style.sources ?? {}).length !== 0 || style.terrain) {
    throw new Error(
      'flatRuntime="maps" accepts a background layer only as the sole layer of a source-free style; styles combining it with other layers or sources remain MapLibre-owned.',
    );
  }
  const layer = layers[0]!;
  const allowedLayerKeys = new Set(["id", "layout", "metadata", "paint", "type"]);
  const unsupportedKey = Object.keys(layer).find((key) => !allowedLayerKeys.has(key));
  if (unsupportedKey !== undefined) {
    throw new Error(
      `flatRuntime="maps" does not support "${unsupportedKey}" on a background layer; it needs a constant background-color only.`,
    );
  }
  const layoutEntries = Object.entries(layer.layout ?? {});
  if (layoutEntries.some(([key, value]) => key !== "visibility" || value !== "visible")) {
    throw new Error(
      'flatRuntime="maps" only draws a visible background layer; other background layout remains MapLibre-owned.',
    );
  }
  const paint = layer.paint ?? {};
  const unsupportedPaint = Object.keys(paint).find((key) => key !== "background-color");
  if (unsupportedPaint !== undefined) {
    throw new Error(
      `flatRuntime="maps" does not support background paint property "${unsupportedPaint}"; only a constant background-color is drawn.`,
    );
  }
  const color = paint["background-color"];
  if (color !== undefined && typeof color !== "string") {
    throw new Error(
      'flatRuntime="maps" requires background-color to be a literal color; expressions and zoom functions remain MapLibre-owned.',
    );
  }
}

/** The constant color of an accepted background-only style; undefined for any other style. */
function resolveMapsRuntimeBackground(mapStyle: string | RasterMapStyle): string | undefined {
  if (typeof mapStyle === "string" || !("version" in mapStyle)) return undefined;
  const layers = (mapStyle as unknown as { layers?: readonly MapsStyleBackgroundLayer[] }).layers;
  const layer = layers?.[0];
  if (layers?.length !== 1 || layer?.type !== "background") return undefined;
  return JSON.stringify({ "background-color": layer.paint?.["background-color"] });
}

function resolveMapsRuntimeStyle(mapStyle: string | RasterMapStyle): RasterMapStyle {
  if (typeof mapStyle === "string") {
    throw new Error(
      'flatRuntime="maps" requires an explicit raster tile style; MapLibre style URLs are not interpreted as tile templates.',
    );
  }

  if (!("version" in mapStyle)) {
    return mapStyle;
  }

  const style = mapStyle as unknown as {
    layers?: readonly { source?: unknown; type?: unknown }[];
    sources?: Record<string, unknown>;
  };
  if ((style.layers ?? []).some((layer) => layer.type === "background")) {
    assertConstantBackgroundOnlyStyle(style as Parameters<typeof assertConstantBackgroundOnlyStyle>[0]);
    return mapStyle;
  }

  // Relief (#324) draws from `raster-dem` sources through `resolveMapsRuntimeRelief`.
  const layers = (style.layers ?? []).filter((layer) => layer.type !== "hillshade");
  const sources = Object.fromEntries(
    Object.entries(style.sources ?? {}).filter(
      ([, source]) => (source as { type?: unknown } | null)?.type !== "raster-dem",
    ),
  );
  const rasterSources = Object.entries(sources).filter(([, source]) => {
    return Boolean(
      source && typeof source === "object" && "type" in source && source.type === "raster",
    );
  });

  if (layers.length === 0 && Object.keys(sources).length === 0) {
    return mapStyle;
  }

  if (layers.length !== 1 || layers[0]?.type !== "raster" || rasterSources.length !== 1) {
    throw new Error(
      'flatRuntime="maps" currently accepts exactly one explicit raster layer/source; vector or multi-layer MapLibre styles remain MapLibre-owned.',
    );
  }

  const [sourceId, source] = rasterSources[0]!;
  const rasterSource = source as { tiles?: unknown };

  if (typeof layers[0].source === "string" && layers[0].source !== sourceId) {
    throw new Error(
      'flatRuntime="maps" raster layer must reference its single raster source directly.',
    );
  }
  if (!Array.isArray(rasterSource.tiles) || typeof rasterSource.tiles[0] !== "string") {
    throw new Error(
      'flatRuntime="maps" requires an explicit raster tiles array; TileJSON and other indirect source forms are not supported yet.',
    );
  }

  return mapStyle;
}

function throwUnsupportedMapsInteraction(): never {
  throw new Error(
    'flatRuntime="maps" does not support MapLibre-backed layer registration; use a supported first-party Map Layer.',
  );
}

function normalizeRuntimeError(error: unknown) {
  return error instanceof Error
    ? error
    : new Error(`Maps flat runtime initialization failed: ${String(error)}`);
}
