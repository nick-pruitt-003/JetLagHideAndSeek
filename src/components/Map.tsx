import "leaflet/dist/leaflet.css";
import "leaflet-contextmenu/dist/leaflet.contextmenu.css";
import "leaflet-contextmenu";

import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";
import type { Feature, MultiPolygon, Polygon } from "geojson";
import * as L from "leaflet";
import { LocateFixed } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import {
    MapContainer,
    ScaleControl,
    TileLayer,
    useMap,
    useMapEvents,
} from "react-leaflet";
import { toast } from "react-toastify";

import { DraggableMarkers } from "@/components/DraggableMarkers";
import { LeafletFullScreenButton } from "@/components/LeafletFullScreenButton";
import { MapPrint } from "@/components/MapPrint";
import { PolygonDraw } from "@/components/PolygonDraw";
import {
    cartoStyleUrl,
    type CartoVectorStyle,
    type OpenFreeMapStyle,
    openFreeMapStyleUrl,
    thunderforestStyleUrl,
    type ThunderforestVectorStyle,
    VectorBasemap,
} from "@/components/VectorBasemap";
import {
    additionalMapGeoLocations,
    addQuestion,
    animateMapMovements,
    autoZoom,
    baseTileLayer,
    cartoApiKey,
    followMe,
    hiderMode,
    isLoading,
    leafletMapContext,
    mapGeoJSON,
    mapGeoLocation,
    mapPickMode,
    mapRefreshNonce,
    permanentOverlay,
    planningModeEnabled,
    playableTerritoryUnion,
    polyGeoJSON,
    questionFinishedMapData,
    questionModified,
    questions,
    startingLocation,
    thunderforestApiKey,
    triggerLocalRefresh,
} from "@/lib/context";
import { isDarkBasemap, MAP_CONTRAST } from "@/lib/map-contrast";
import { cn } from "@/lib/utils";
import { applyQuestionsToMapGeoData, holedMask, safeUnion } from "@/maps";
import { hiderifyQuestion } from "@/maps";
import {
    clearCache,
    currentCancelEpoch,
    determineMapBoundaries,
    wasCancelledSince,
} from "@/maps/api";

/**
 * CARTO Dark/Light used the non-`rastertiles` CDN paths while Voyager used
 * `rastertiles/` — those stacks render softer. Match Voyager's raster stack.
 */
const CARTO_LIGHT_RASTER =
    "https://{s}.basemaps.cartocdn.com/rastertiles/light_all/{z}/{x}/{y}{r}.png";
const CARTO_DARK_RASTER =
    "https://{s}.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png";
/** Basemap picker value -> CARTO GL style rendered by {@link VectorBasemap}. */
const CARTO_VECTOR_BY_LAYER: Record<string, CartoVectorStyle | undefined> = {
    "voyager-vector": "voyager",
    "light-vector": "positron",
    "dark-vector": "dark-matter",
};

/** Basemap picker value -> Thunderforest GL style. Neighbourhood is absent
 *  because Thunderforest has no vector version of it. */
const THUNDERFOREST_VECTOR_BY_LAYER: Record<
    string,
    ThunderforestVectorStyle | undefined
> = {
    "transport-vector": "transport",
    "transport-dark-vector": "transport-dark",
    "atlas-vector": "atlas",
};

/** Basemap picker value -> OpenFreeMap GL style. Keyless. */
const OPENFREEMAP_BY_LAYER: Record<string, OpenFreeMapStyle | undefined> = {
    "openfreemap-liberty": "liberty",
    "openfreemap-dark": "dark",
};

/**
 * Does this picker value actually render through MapLibre?
 *
 * Key-dependent: Thunderforest bakes the key into its style document, so
 * without one those styles fall through to raster tiles. Anything keying off
 * "is this vector" — print sizes, the map's zoom/bounds constraints — has to
 * ask the same question `getTileLayer` does, or a keyless Thunderforest
 * selection ends up drawing raster while being treated as vector.
 */
const isVectorLayer = (tileLayer: string, thunderforestApiKey: string) =>
    Boolean(
        CARTO_VECTOR_BY_LAYER[tileLayer] ||
        tileLayer === "openfreemap-liberty" ||
        (THUNDERFOREST_VECTOR_BY_LAYER[tileLayer] && thunderforestApiKey),
    );

const CARTO_VOYAGER_RASTER =
    "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png";

/**
 * CARTO raster tiles stamp an "API KEY REQUIRED" watermark unless the request
 * carries a `key` parameter, so append the user's key when one is configured.
 */
const withCartoKey = (url: string, key: string) =>
    key ? `${url}?key=${encodeURIComponent(key)}` : url;

/**
 * Keyless CARTO tiles render watermarked rather than failing outright, which
 * leaves an unusable-looking map with no explanation. Degrade to the standard
 * OSM raster (no key, no quota) instead whenever a CARTO style is selected
 * without a key — same fallback shape as the Thunderforest styles.
 */
const OSM_FALLBACK_TILE_LAYER = (
    <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; Powered by Esri and Turf.js'
        url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        maxZoom={19}
        minZoom={2}
        noWrap
    />
);

/**
 * Default Leaflet GeoJSON fill (#3388ff @ 0.2) reads as a milky haze on dark
 * basemaps and dulls markers / tiles; tune per basemap theme.
 */
/**
 * Styling for the elimination mask (a world rectangle with the playable area
 * cut out), tuned to WCAG 2.1 AA.
 *
 * SC 1.4.11 Non-text Contrast asks for 3:1 between a meaningful graphical
 * object and the colours next to it. Two things carry that here: the boundary
 * stroke, and the wash over eliminated ground.
 *
 * The wash is why dark mode could not simply be "darker". Over CARTO's
 * near-black ground (~#0e1013) no darkening reaches 3:1 — black at 82% opacity
 * measures 1.08:1, i.e. invisible. Fogging the eliminated area *lighter*
 * inverts the usual instinct but is the only way to clear the bar on a dark
 * basemap. Ratios are asserted in tests/mapContrast.test.ts.
 */
function eliminationMaskPathOptions(theme: string): L.PathOptions {
    // "dark" and "dark-vector" are the same cartography.
    if (isDarkBasemap(theme)) {
        return {
            interactive: false,
            stroke: true,
            color: MAP_CONTRAST.darkBoundary, // 13.2:1 on dark ground
            weight: 2,
            opacity: 0.85,
            fillColor: MAP_CONTRAST.darkWash, // 3.4:1 at this opacity
            fillOpacity: MAP_CONTRAST.darkWashOpacity,
        };
    }
    return {
        interactive: false,
        stroke: true,
        color: MAP_CONTRAST.lightBoundary, // 6.2:1 on light ground
        weight: 2,
        opacity: 0.7,
        fillColor: MAP_CONTRAST.lightWash, // 3.3:1 at this opacity
        fillOpacity: MAP_CONTRAST.lightWashOpacity,
    };
}

const getTileLayer = (
    tileLayer: string,
    thunderforestApiKey: string,
    cartoApiKey: string,
) => {
    // Vector styles render keyless today (CARTO enforces the key on raster
    // only, so far), and VectorBasemap stamps the key on every request once
    // one is configured — so unlike raster there is nothing to fall back from.
    const cartoVectorStyle = CARTO_VECTOR_BY_LAYER[tileLayer];
    if (cartoVectorStyle) {
        return (
            <VectorBasemap
                styleUrl={cartoStyleUrl(cartoVectorStyle, cartoApiKey)}
                apiKey={cartoApiKey}
            />
        );
    }

    // OpenFreeMap needs no key at all. It is a basemap option in its own
    // right, not the no-key fallback: OSM_FALLBACK_TILE_LAYER stays raster so
    // the emergency path never depends on WebGL or on maplibre loading.
    const openFreeMapStyle = OPENFREEMAP_BY_LAYER[tileLayer];
    if (openFreeMapStyle) {
        return (
            <VectorBasemap
                styleUrl={openFreeMapStyleUrl(openFreeMapStyle)}
                apiKey=""
                provider="openfreemap"
            />
        );
    }

    // Thunderforest bakes the key into its style document, so without one
    // there is nothing to render — same as their raster styles, which simply
    // fall through to the default basemap below.
    const thunderforestVectorStyle = THUNDERFOREST_VECTOR_BY_LAYER[tileLayer];
    if (thunderforestVectorStyle && thunderforestApiKey) {
        return (
            <VectorBasemap
                styleUrl={thunderforestStyleUrl(
                    thunderforestVectorStyle,
                    thunderforestApiKey,
                )}
                apiKey={thunderforestApiKey}
                provider="thunderforest"
            />
        );
    }

    if (
        !cartoApiKey &&
        (tileLayer === "light" ||
            tileLayer === "dark" ||
            tileLayer === "voyager")
    ) {
        return OSM_FALLBACK_TILE_LAYER;
    }

    switch (tileLayer) {
        case "light":
            return (
                <TileLayer
                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="https://carto.com/attributions">CARTO</a>; Powered by Esri and Turf.js'
                    url={withCartoKey(CARTO_LIGHT_RASTER, cartoApiKey)}
                    subdomains="abcd"
                    maxZoom={20} // This technically should be 6, but once the ratelimiting starts this can take over
                    minZoom={2}
                    noWrap
                />
            );

        case "dark":
            return (
                <TileLayer
                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="https://carto.com/attributions">CARTO</a>; Powered by Esri and Turf.js'
                    url={withCartoKey(CARTO_DARK_RASTER, cartoApiKey)}
                    subdomains="abcd"
                    maxZoom={20} // This technically should be 6, but once the ratelimiting starts this can take over
                    minZoom={2}
                    noWrap
                />
            );

        case "transport":
            if (thunderforestApiKey)
                return (
                    <TileLayer
                        url={`https://tile.thunderforest.com/transport/{z}/{x}/{y}.png?apikey=${thunderforestApiKey}`}
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="http://www.thunderforest.com/">Thunderforest</a>; Powered by Esri and Turf.js'
                        maxZoom={22}
                        minZoom={2}
                        noWrap
                    />
                );
            break;

        case "pioneer":
            // Raster only: https://api.thunderforest.com/styles/pioneer/
            // style.json 404s, so there is no vector version to offer.
            if (thunderforestApiKey)
                return (
                    <TileLayer
                        url={`https://tile.thunderforest.com/pioneer/{z}/{x}/{y}.png?apikey=${thunderforestApiKey}`}
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="http://www.thunderforest.com/">Thunderforest</a>; Powered by Esri and Turf.js'
                        maxZoom={22}
                        minZoom={2}
                        noWrap
                    />
                );
            break;

        case "neighbourhood":
            if (thunderforestApiKey)
                return (
                    <TileLayer
                        url={`https://tile.thunderforest.com/neighbourhood/{z}/{x}/{y}.png?apikey=${thunderforestApiKey}`}
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="http://www.thunderforest.com/">Thunderforest</a>; Powered by Esri and Turf.js'
                        maxZoom={22}
                        minZoom={2}
                        noWrap
                    />
                );
            break;

        case "osmcarto":
            return (
                <TileLayer
                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; Powered by Esri and Turf.js'
                    url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                    maxZoom={19}
                    minZoom={2}
                    noWrap
                />
            );
    }

    if (!cartoApiKey) return OSM_FALLBACK_TILE_LAYER;

    return (
        <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors; &copy; <a href="https://carto.com/attributions">CARTO</a>; Powered by Esri and Turf.js'
            url={withCartoKey(CARTO_VOYAGER_RASTER, cartoApiKey)}
            subdomains="abcd"
            maxZoom={20} // This technically should be 6, but once the ratelimiting starts this can take over
            minZoom={2}
            noWrap
        />
    );
};

/**
 * On touch/coarse-pointer devices (iOS, Android) the leaflet-contextmenu
 * plugin requires a long-press to open. This handler intercepts a plain tap
 * (click) and immediately shows the context menu at that location so the
 * user doesn't have to hold. Skips when pick mode is active so thermometer
 * end-point placement still works normally.
 *
 * Also skips while a Leaflet.draw tool (draw, edit or delete) is active.
 * Each tap that places a polygon corner is also a map click, so without this
 * the menu popped up over every other corner and swallowed the next tap.
 */
const MapTapMenuHandler = () => {
    const map = useMap();
    const drawToolActive = useRef(false);
    // The tap that closes a polygon ends the draw tool on touchend, and its
    // click reaches the map right after. Ignore clicks briefly after a stop.
    const drawToolStoppedAt = useRef(0);

    useEffect(() => {
        const start = () => {
            drawToolActive.current = true;
            (map as any).contextmenu?.hide();
        };
        const stop = () => {
            drawToolActive.current = false;
            drawToolStoppedAt.current = Date.now();
        };
        const startEvents = "draw:drawstart draw:editstart draw:deletestart";
        const stopEvents = "draw:drawstop draw:editstop draw:deletestop";
        map.on(startEvents, start);
        map.on(stopEvents, stop);
        return () => {
            map.off(startEvents, start);
            map.off(stopEvents, stop);
        };
    }, [map]);

    useMapEvents({
        click(e) {
            if (!window.matchMedia("(pointer: coarse)").matches) return;
            if (mapPickMode.get()) return;
            if (drawToolActive.current) return;
            if (Date.now() - drawToolStoppedAt.current < 500) return;
            const cm = (map as any).contextmenu;
            if (!cm) return;
            if (cm.isVisible()) {
                cm.hide();
            } else {
                cm.showAt(e.containerPoint, {
                    latlng: e.latlng,
                    layerPoint: e.layerPoint,
                    containerPoint: e.containerPoint,
                });
            }
        },
    });
    return null;
};

/**
 * Rendered inside MapContainer. When `mapPickMode` is set, this intercepts
 * the next map left-click, passes the coordinates to the stored callback,
 * then clears the atom. Also shows a banner and sets a crosshair cursor so
 * the user knows the map is waiting for a tap.
 */
const MapPickModeHandler = () => {
    const $mapPickMode = useStore(mapPickMode);
    const map = useMap();

    useMapEvents({
        click(e) {
            const handler = mapPickMode.get();
            if (!handler) return;
            handler(e.latlng.lat, e.latlng.lng);
            mapPickMode.set(null);
        },
    });

    useEffect(() => {
        const container = map.getContainer();
        if ($mapPickMode) {
            container.style.cursor = "crosshair";
        } else {
            container.style.cursor = "";
        }
        return () => {
            container.style.cursor = "";
        };
    }, [$mapPickMode, map]);

    useEffect(() => {
        if (!$mapPickMode) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") mapPickMode.set(null);
        };
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [$mapPickMode]);

    if (!$mapPickMode) return null;

    return (
        <div
            className="leaflet-top leaflet-left"
            style={{ pointerEvents: "none" }}
        >
            {/* <output> carries an implicit role="status" natively — more
                reliably announced than role on a div. .leaflet-control floats
                it, so the block-level spacing (m-3) is preserved. */}
            <output
                aria-live="polite"
                className="leaflet-control m-3 rounded-lg bg-black/80 px-3 py-2 text-sm font-medium text-white shadow-lg"
            >
                Tap the map to choose a location · Esc to cancel
            </output>
        </div>
    );
};

export const Map = ({ className }: { className?: string }) => {
    const $additionalMapGeoLocations = useStore(additionalMapGeoLocations);
    const $mapGeoLocation = useStore(mapGeoLocation);
    const $questions = useStore(questions);
    const $baseTileLayer = useStore(baseTileLayer);
    const $thunderforestApiKey = useStore(thunderforestApiKey);
    const $cartoApiKey = useStore(cartoApiKey);
    const $hiderMode = useStore(hiderMode);
    const $followMe = useStore(followMe);
    const $permanentOverlay = useStore(permanentOverlay);
    const $mapRefreshNonce = useStore(mapRefreshNonce);
    const map = useStore(leafletMapContext);

    const followMeMarkerRef = useMemo(
        () => ({ current: null as L.Marker | null }),
        [],
    );
    const geoWatchIdRef = useMemo(
        () => ({ current: null as number | null }),
        [],
    );
    // Follow Me extras: the latest fix (for "centre on me"), the circle that
    // shows how far off that fix may be, and a pending centre request made
    // before the first fix arrived.
    const lastFixRef = useRef<L.LatLng | null>(null);
    const accuracyCircleRef = useRef<L.Circle | null>(null);
    const centreOnNextFixRef = useRef(false);

    const centreOnMe = () => {
        if (!map) return;
        if ($followMe && lastFixRef.current) {
            map.flyTo(lastFixRef.current, Math.max(map.getZoom(), 15));
            return;
        }
        if (!("geolocation" in navigator)) {
            toast.error("This browser can't share your location.");
            return;
        }
        // Turning Follow Me on starts the GPS watch; the first fix centres.
        centreOnNextFixRef.current = true;
        toast.info("Finding your location…", { toastId: "centre-on-me" });
        followMe.set(true);
    };
    const refreshGenRef = useRef(0);
    const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const eliminationLayerRef = useRef<L.GeoJSON | null>(null);
    // Map-local "a refresh is currently running" flag. Coalescing must gate on
    // THIS, not the shared `isLoading` atom — LatLngPicker's geolocation /
    // clipboard flows also flip `isLoading`, so gating on it would make a
    // location change stash into pendingRefreshRef while no map refresh is
    // actually in flight to flush it, dropping the change until something else
    // triggered a refresh. `isLoading` is still driven below for the progress
    // bar UI.
    const refreshInFlightRef = useRef(false);
    // If a refresh is requested while one is already running, we record it
    // here instead of dropping it. When the in-flight refresh finishes it
    // re-runs once with the latest state. Without this, a new location/region
    // chosen during a slow (10-40s) boundary fetch was silently discarded and
    // wouldn't apply until the map was closed/reopened.
    const pendingRefreshRef = useRef<{ focus: boolean } | null>(null);

    const refreshQuestions = async (focus: boolean = false) => {
        if (!map) return;

        if (refreshInFlightRef.current) {
            // Don't drop this request — coalesce it. finishLoading() will
            // re-run once the current refresh completes, so a location change
            // made during a slow boundary fetch still takes effect.
            pendingRefreshRef.current = { focus };
            return;
        }

        refreshInFlightRef.current = true;
        isLoading.set(true);

        // Centralized "refresh finished" handler: clears the loading flags and,
        // if a refresh was requested while we were busy, kicks off exactly one
        // follow-up with the latest state (deferred a tick to let state settle
        // and avoid synchronous recursion).
        const finishLoading = () => {
            const next = pendingRefreshRef.current;
            refreshInFlightRef.current = false;
            isLoading.set(false);
            if (next) {
                pendingRefreshRef.current = null;
                setTimeout(() => refreshQuestions(next.focus), 0);
            }
        };

        const gen = ++refreshGenRef.current;
        // A cancel (Cancel button, or deleting/hiding a question mid-load)
        // empties every in-flight query; drawing from that would eliminate
        // the wrong areas. Skip the draw and let the follow-up refresh redo it.
        const cancelEpoch = currentCancelEpoch();

        // Read questions/hiderMode LIVE at execution time, not the render
        // snapshot this closure captured. The coalesced rerun (see
        // finishLoading) reuses this same closure instance, so a refresh queued
        // while another was in flight must apply the user's newest edits — not
        // the stale state from when the closure was created. (Location reads
        // below already use live `.get()` via locationsSignature.)
        const liveQuestions = questions.get();
        const liveHiderMode = hiderMode.get();

        if (liveQuestions.length === 0) {
            await clearCache();
        }

        let mapGeoData = mapGeoJSON.get();

        if (!mapGeoData) {
            const polyGeoData = polyGeoJSON.get();
            if (polyGeoData) {
                mapGeoData = polyGeoData;
                mapGeoJSON.set(polyGeoData);
            } else {
                // Signature of the location set this boundary pull is FOR.
                // If the user adds/removes a location while the pull is in
                // flight, PlacePicker nulls mapGeoJSON and the new request is
                // coalesced into pendingRefreshRef — but this pull would then
                // complete and mapGeoJSON.set() would OVERWRITE that null with
                // a territory missing the new location. The queued refresh
                // would see a non-null mapGeoJSON, skip recomputation, and the
                // new county would never render until a full page reload.
                // Publishing only when the location set is unchanged lets the
                // queued refresh recompute from scratch instead.
                const locationsSignature = () =>
                    JSON.stringify([
                        mapGeoLocation.get()?.properties?.osm_id,
                        ...additionalMapGeoLocations
                            .get()
                            .map(
                                (entry) =>
                                    `${entry.added}:${entry.location.properties.osm_id}`,
                            ),
                    ]);
                const signatureAtStart = locationsSignature();
                await toast.promise(
                    determineMapBoundaries()
                        .then((x) => {
                            if (locationsSignature() !== signatureAtStart) {
                                // Stale: locations changed mid-pull. Leave
                                // mapGeoJSON as PlacePicker set it (null) so
                                // the coalesced follow-up refresh recomputes
                                // with the full, current location set.
                                return;
                            }
                            mapGeoJSON.set(x);
                            mapGeoData = x;
                        })
                        .catch((error) => {
                            // Previously this was silently console.log'd,
                            // which made "map outline missing" almost
                            // impossible to diagnose in prod (no polygon
                            // rendered, no error surfaced). Surface it.
                            console.error(
                                "determineMapBoundaries failed:",
                                error,
                            );
                            toast.error(
                                `Couldn't build game territory: ${
                                    error?.message ?? "unknown error"
                                }`,
                                { toastId: "map-boundary-error" },
                            );
                        }),
                    {
                        error: "Error refreshing map data",
                    },
                );
            }
        }

        if (!mapGeoData) {
            playableTerritoryUnion.set(null);
            finishLoading();
            return;
        }

        if (liveHiderMode !== false) {
            for (const question of liveQuestions) {
                await hiderifyQuestion(question);
            }

            triggerLocalRefresh.set(Math.random()); // Refresh the question sidebar with new information but not this map
        }

        if (gen !== refreshGenRef.current || wasCancelledSince(cancelEpoch)) {
            finishLoading();
            return;
        }

        map.eachLayer((layer: any) => {
            if (layer.questionKey || layer.questionKey === 0) {
                map.removeLayer(layer);
            }
        });

        try {
            mapGeoData = await applyQuestionsToMapGeoData(
                liveQuestions,
                mapGeoData,
                planningModeEnabled.get(),
                (geoJSONObj, question) => {
                    const geoJSONPlane = L.geoJSON(geoJSONObj);
                    // @ts-expect-error This is a check such that only this type of layer is removed
                    geoJSONPlane.questionKey = question.key;
                    geoJSONPlane.addTo(map);
                },
            );

            const territoryBeforeHoled = mapGeoData;
            /** Playable area for fitBounds — never use holed elimination geometry (world bbox). */
            let zoomTargetFeature: Feature<Polygon | MultiPolygon> | null =
                null;
            try {
                const unioned = safeUnion(territoryBeforeHoled!) as Feature<
                    Polygon | MultiPolygon
                >;
                playableTerritoryUnion.set(unioned);
                if ((territoryBeforeHoled?.features?.length ?? 0) > 0) {
                    zoomTargetFeature = unioned;
                }
            } catch {
                playableTerritoryUnion.set(null);
                if (territoryBeforeHoled?.features?.[0]?.geometry) {
                    zoomTargetFeature = territoryBeforeHoled
                        .features[0] as Feature<Polygon | MultiPolygon>;
                }
            }

            let maskedTerritory = holedMask(territoryBeforeHoled!);
            if (!maskedTerritory) {
                try {
                    const unioned = safeUnion(territoryBeforeHoled!) as Feature<
                        Polygon | MultiPolygon
                    >;
                    const masked = turf.mask(unioned as any) as
                        Feature<Polygon | MultiPolygon> | null | undefined;
                    if (masked?.geometry) maskedTerritory = masked;
                } catch {
                    /* fall through */
                }
            }
            if (!maskedTerritory) {
                maskedTerritory = safeUnion(territoryBeforeHoled!) as Feature<
                    Polygon | MultiPolygon
                >;
            }
            mapGeoData = {
                type: "FeatureCollection",
                features: [maskedTerritory],
            };

            map.eachLayer((layer: any) => {
                if (layer.eliminationGeoJSON) {
                    // Hopefully only geoJSON layers
                    map.removeLayer(layer);
                }
            });

            const g = L.geoJSON(mapGeoData, {
                style: () => eliminationMaskPathOptions($baseTileLayer),
            });
            // @ts-expect-error This is a check such that only this type of layer is removed
            g.eliminationGeoJSON = true;
            g.addTo(map);
            eliminationLayerRef.current = g;

            questionFinishedMapData.set(mapGeoData);

            if (autoZoom.get() && focus && zoomTargetFeature?.geometry) {
                const bbox = turf.bbox(zoomTargetFeature as any);
                const [west, south, east, north] = bbox;
                const latSpan = north - south;
                const lngSpan = east - west;
                const bboxOk =
                    Number.isFinite(west) &&
                    Number.isFinite(south) &&
                    Number.isFinite(east) &&
                    Number.isFinite(north) &&
                    latSpan > 1e-6 &&
                    lngSpan > 1e-6 &&
                    latSpan < 170 &&
                    lngSpan < 300;

                if (bboxOk) {
                    const bounds = [
                        [south, west],
                        [north, east],
                    ];
                    if (animateMapMovements.get()) {
                        map.flyToBounds(bounds as any);
                    } else {
                        map.fitBounds(bounds as any);
                    }
                }
            }
        } catch (error) {
            console.log(error);
            playableTerritoryUnion.set(null);
            // isLoading is cleared in `finally` via finishLoading().
            // Previously this only fired if no other toast was visible —
            // fragile (could silently swallow the error while an unrelated
            // toast was on-screen) and opaque (users never saw what broke).
            // Use toastId so Toastify itself dedupes repeated re-renders,
            // and always surface something.
            const msg =
                error instanceof Error && error.message
                    ? error.message
                    : "No solutions found / error occurred";
            toast.error(msg, {
                toastId: "map-apply-questions-failed",
                autoClose: 6000,
            });
        } finally {
            finishLoading();
        }
    };

    const displayMap = useMemo(
        () => (
            <MapContainer
                // NOTE: we explicitly do NOT set `preferCanvas={true}`
                // here. Canvas renders simple polygons faster, but
                // Leaflet's canvas path has known issues drawing
                // polygons-with-holes, which is exactly the shape the
                // game-territory mask uses (world outer ring with a
                // region-shaped hole cut out of it). Forcing canvas
                // made the mask invisible on Railway even though the
                // geometry was correct. SVG is plenty fast now that
                // Nominatim returns pre-simplified boundaries.
                center={$mapGeoLocation.geometry.coordinates}
                zoom={5}
                className={cn("w-full h-full", className)}
                ref={leafletMapContext.set}
                // @ts-expect-error Typing doesn't update from react-contextmenu
                contextmenu={true}
                contextmenuWidth={180}
                contextmenuItems={[
                    {
                        text: "Add Radius",
                        callback: (e: any) =>
                            addQuestion({
                                id: "radius",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                },
                            }),
                    },
                    {
                        text: "Add Thermometer",
                        callback: (e: any) => {
                            // Place both pins at the tapped location. Pick
                            // mode immediately activates so the next tap on
                            // the map sets the end point.
                            addQuestion({
                                id: "thermometer",
                                data: {
                                    latA: e.latlng.lat,
                                    lngA: e.latlng.lng,
                                    latB: e.latlng.lat,
                                    lngB: e.latlng.lng,
                                },
                            });
                            // Capture THIS thermometer's key now, so the second
                            // tap updates exactly the question we just created —
                            // not whatever happens to be last in the list then
                            // (the list can change between the two taps).
                            const qsAfterAdd = questions.get();
                            const thermometerKey =
                                qsAfterAdd[qsAfterAdd.length - 1]?.key;
                            mapPickMode.set((lat, lng) => {
                                const target = questions
                                    .get()
                                    .find((q) => q.key === thermometerKey);
                                if (target?.id === "thermometer") {
                                    target.data.latB = lat;
                                    target.data.lngB = lng;
                                    questionModified();
                                }
                            });
                        },
                    },
                    {
                        text: "Add Tentacles",
                        callback: (e: any) => {
                            addQuestion({
                                id: "tentacles",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                },
                            });
                        },
                    },
                    {
                        text: "Add Matching",
                        callback: (e: any) => {
                            addQuestion({
                                id: "matching",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                },
                            });
                        },
                    },
                    {
                        text: "Add Measuring",
                        callback: (e: any) => {
                            addQuestion({
                                id: "measuring",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                },
                            });
                        },
                    },
                    {
                        text: "Add Weather",
                        callback: (e: any) => {
                            addQuestion({
                                id: "weather",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                },
                            });
                        },
                    },
                    {
                        text: "Set starting location",
                        callback: (e: any) => {
                            startingLocation.set({
                                latitude: e.latlng.lat,
                                longitude: e.latlng.lng,
                            });
                            toast.success(
                                "Starting location set — used for transit reachability.",
                                { toastId: "starting-location-set" },
                            );
                        },
                    },
                    {
                        text: "Exclude Country",
                        callback: (e: any) => {
                            addQuestion({
                                id: "matching",
                                data: {
                                    lat: e.latlng.lat,
                                    lng: e.latlng.lng,
                                    same: false,
                                    cat: {
                                        adminLevel: 2,
                                    },
                                    type: "zone",
                                },
                            });
                        },
                    },
                    {
                        text: "Copy Coordinates",
                        callback: (e: any) => {
                            if (!navigator || !navigator.clipboard) {
                                toast.error(
                                    "Clipboard API not supported in your browser",
                                );
                                return;
                            }

                            const latitude = e.latlng.lat;
                            const longitude = e.latlng.lng;

                            toast.promise(
                                navigator.clipboard.writeText(
                                    `${Math.abs(latitude)}°${latitude > 0 ? "N" : "S"}, ${Math.abs(
                                        longitude,
                                    )}°${longitude > 0 ? "E" : "W"}`,
                                ),
                                {
                                    pending: "Writing to clipboard...",
                                    success: "Coordinates copied!",
                                    error: "An error occurred while copying",
                                },
                                { autoClose: 1000 },
                            );
                        },
                    },
                ]}
            >
                {getTileLayer(
                    $baseTileLayer,
                    $thunderforestApiKey,
                    $cartoApiKey,
                )}
                <MapTapMenuHandler />
                <MapPickModeHandler />
                <DraggableMarkers />
                <div className="leaflet-top leaflet-right">
                    <div className="leaflet-control flex-col flex gap-2">
                        <LeafletFullScreenButton />
                        <button
                            type="button"
                            onClick={centreOnMe}
                            title="Centre the map on my location"
                            aria-label="Centre the map on my location"
                            className="bg-white hover:bg-[#f4f4f4] w-[30px] h-[30px] rounded-sm flex items-center justify-center border-2 border-black/30 cursor-pointer text-black"
                        >
                            <LocateFixed
                                className="w-5 h-5"
                                aria-hidden="true"
                            />
                        </button>
                    </div>
                </div>
                <PolygonDraw />
                <ScaleControl position="bottomleft" />
                <MapPrint
                    // leaflet-easyprint reads its options once, when the
                    // control is added, and MapContainer is reconciled rather
                    // than remounted when the basemap changes — so without a
                    // key that flips with the mode, switching raster->vector
                    // mid-session would keep the old size list (and leave the
                    // broken "Current" button on a vector basemap).
                    key={
                        isVectorLayer($baseTileLayer, $thunderforestApiKey)
                            ? "print-vector"
                            : "print-raster"
                    }
                    position="topright"
                    // "Current" is dropped for the vector basemaps:
                    // leaflet-easyprint captures that mode straight from the
                    // live container with no resize, and the resulting PNG
                    // comes back without the WebGL canvas (and stale — a
                    // deliberately injected element never showed up in it).
                    // The A4 modes resize the container first, which forces a
                    // fresh capture, and they do include the basemap.
                    sizeModes={
                        isVectorLayer($baseTileLayer, $thunderforestApiKey)
                            ? ["A4Portrait", "A4Landscape"]
                            : ["Current", "A4Portrait", "A4Landscape"]
                    }
                    hideControlContainer={false}
                    hideClasses={[
                        "leaflet-full-screen-specific-name",
                        "leaflet-top",
                        "leaflet-control-easyPrint",
                        "leaflet-draw",
                    ]}
                    title="Print"
                />
            </MapContainer>
        ),
        // `$mapGeoLocation.geometry.coordinates` is the *initial* map
        // center — Leaflet ignores subsequent changes to the `center`
        // prop so there's no benefit to reactively re-creating the
        // container. Same story for `className`, which is passed from
        // Astro as a static string.

        [map, $baseTileLayer, $thunderforestApiKey, $cartoApiKey],
    );

    useEffect(() => {
        if (!map) return;

        if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = setTimeout(() => {
            refreshTimerRef.current = null;
            refreshQuestions(true);
        }, 120);

        return () => {
            if (refreshTimerRef.current) {
                clearTimeout(refreshTimerRef.current);
                refreshTimerRef.current = null;
            }
        };
        // `refreshQuestions` is defined in the component body and
        // closes over live store reads (`questions.get()` etc.), so its
        // identity changes on every render. Putting it in deps would
        // kick the debounce on every state change. We want the debounce
        // to fire only on the real inputs listed below.
    }, [
        $questions,
        map,
        $hiderMode,
        $mapGeoLocation,
        $additionalMapGeoLocations,
        // Bumped by the detailed-boundary upgrade flow after it swaps
        // in the Overpass polygon, so we re-render the new geometry
        // without waiting on some other dep to change.
        $mapRefreshNonce,
    ]);

    useEffect(() => {
        const handleFullscreenChange = () => {
            const mainElement: HTMLElement | null =
                document.querySelector("main");

            if (mainElement) {
                if (document.fullscreenElement) {
                    mainElement.classList.add("fullscreen");
                } else {
                    mainElement.classList.remove("fullscreen");
                }
            }
        };

        document.addEventListener("fullscreenchange", handleFullscreenChange);

        return () => {
            document.removeEventListener(
                "fullscreenchange",
                handleFullscreenChange,
            );
        };
    }, []);

    useEffect(() => {
        if (!map) return;

        const stopFollowingMe = () => {
            if (followMeMarkerRef.current) {
                map.removeLayer(followMeMarkerRef.current);
                followMeMarkerRef.current = null;
            }
            if (accuracyCircleRef.current) {
                map.removeLayer(accuracyCircleRef.current);
                accuracyCircleRef.current = null;
            }
            lastFixRef.current = null;
            if (geoWatchIdRef.current !== null) {
                navigator.geolocation.clearWatch(geoWatchIdRef.current);
                geoWatchIdRef.current = null;
            }
        };

        if (!$followMe) {
            stopFollowingMe();
            return;
        }

        geoWatchIdRef.current = navigator.geolocation.watchPosition(
            (pos) => {
                const lat = pos.coords.latitude;
                const lng = pos.coords.longitude;
                lastFixRef.current = L.latLng(lat, lng);

                // A 10 m fix and a 500 m one look identical as a dot; the
                // circle shows how far off this one may be.
                if (accuracyCircleRef.current) {
                    accuracyCircleRef.current
                        .setLatLng([lat, lng])
                        .setRadius(pos.coords.accuracy);
                } else {
                    accuracyCircleRef.current = L.circle([lat, lng], {
                        radius: pos.coords.accuracy,
                        color: "#2A81CB",
                        weight: 1,
                        fillOpacity: 0.12,
                        interactive: false,
                    }).addTo(map);
                }

                if (centreOnNextFixRef.current) {
                    centreOnNextFixRef.current = false;
                    toast.dismiss("centre-on-me");
                    map.flyTo([lat, lng], Math.max(map.getZoom(), 15));
                }
                if (followMeMarkerRef.current) {
                    followMeMarkerRef.current.setLatLng([lat, lng]);
                } else {
                    const marker = L.marker([lat, lng], {
                        icon: L.divIcon({
                            html: `<div class="text-blue-700 bg-white rounded-full border-2 border-blue-700 shadow-sm w-5 h-5 flex items-center justify-center"><svg width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#2A81CB" opacity="0.5"/><circle cx="8" cy="8" r="3" fill="#2A81CB"/></svg></div>`,
                            className: "",
                        }),
                        zIndexOffset: 1000,
                    });
                    marker.addTo(map);
                    followMeMarkerRef.current = marker;
                }
            },
            () => {
                centreOnNextFixRef.current = false;
                toast.dismiss("centre-on-me");
                toast.error("Unable to access your location.");
                followMe.set(false);
            },
            { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
        );
        return stopFollowingMe;
        // `followMeMarkerRef` and `geoWatchIdRef` are refs, not values;
        // including them in deps would be a hook-rules false positive.
    }, [$followMe, map]);

    // The raster TileLayers carry their own zoom limits and `noWrap`; the GL
    // layer has neither, so the vector styles need those constraints on the map
    // itself. They can't ride on MapContainer — Leaflet reads its options once
    // at creation and ignores later prop changes — so apply them imperatively
    // whenever the basemap changes, and clear them again for raster.
    useEffect(() => {
        if (!map) return;

        if (isVectorLayer($baseTileLayer, $thunderforestApiKey)) {
            map.setMinZoom(2);
            map.setMaxZoom(20);
            map.options.maxBoundsViscosity = 1;
            map.setMaxBounds(
                L.latLngBounds(L.latLng(-90, -180), L.latLng(90, 180)),
            );
        } else {
            // `undefined` hands the limits back to whatever the active tile
            // layer declares, which is where the raster styles set theirs.
            map.setMinZoom(undefined as unknown as number);
            map.setMaxZoom(undefined as unknown as number);
            map.options.maxBoundsViscosity = 0;
            map.setMaxBounds(null as unknown as L.LatLngBounds);
        }
    }, [map, $baseTileLayer, $thunderforestApiKey]);

    // Re-style the elimination mask when the user switches basemap theme
    // without triggering a full refreshQuestions cycle.
    useEffect(() => {
        eliminationLayerRef.current?.setStyle(
            eliminationMaskPathOptions($baseTileLayer),
        );
    }, [$baseTileLayer]);

    useEffect(() => {
        if (!map) return;

        map.eachLayer((layer: any) => {
            if (layer.permanentGeoJSON) map.removeLayer(layer);
        });

        if ($permanentOverlay === null) return;

        try {
            const overlay = L.geoJSON($permanentOverlay, {
                interactive: false,

                // @ts-expect-error Type hints force a Layer to be returned, but Leaflet accepts null as well
                pointToLayer(_geoJsonPoint, _latlng) {
                    return null;
                },

                style(feature) {
                    return {
                        color: feature?.properties?.stroke,
                        weight: feature?.properties?.["stroke-width"],
                        opacity: feature?.properties?.["stroke-opacity"],
                        fillColor: feature?.properties?.fill,
                        fillOpacity: feature?.properties?.["fill-opacity"],
                    };
                },
            });
            // @ts-expect-error This is a check such that only this type of layer is removed
            overlay.permanentGeoJSON = true;
            overlay.addTo(map);
            overlay.bringToBack();
        } catch (e) {
            toast.error(`Failed to display GeoJSON overlay: ${e}`);
        }
    }, [$permanentOverlay, map]);

    return displayMap;
};
