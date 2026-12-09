import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "react-toastify";

import { LatitudeLongitude } from "@/components/LatLngPicker";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
    Drawer,
    DrawerContent,
    DrawerHeader,
    DrawerTitle,
    DrawerTrigger,
} from "@/components/ui/drawer";
import { Input, RawInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { SidebarMenu } from "@/components/ui/sidebar-l";
import { UnitSelect } from "@/components/UnitSelect";
import { getBundledStationPlaces } from "@/data/bundled-stations";
import {
    additionalMapGeoLocations,
    animateMapMovements,
    autoZoom,
    baseTileLayer,
    cartoApiKey,
    customInitPreference,
    customPresets,
    customStations,
    defaultCustomQuestions,
    defaultUnit,
    disabledStations,
    displayHidingZonesOptions,
    enableBusHubs,
    expertMode,
    followMe,
    fullStationList,
    type GameSize,
    gameSize,
    hiderMode,
    hidingRadius,
    hidingRadiusUnits,
    hidingZone,
    includeDefaultStations,
    isCurrentGameArea,
    leafletMapContext,
    mapGeoJSON,
    mapGeoLocation,
    permanentOverlay,
    planningModeEnabled,
    polyGeoJSON,
    questions,
    reachabilityBudgetMinutes,
    reachabilityDepartureCustomISO,
    reachabilityDeparturePreset,
    reachabilityMaxWalkLegMinutes,
    reachabilityOverrides,
    reachabilitySelectedSystemIds,
    reachabilityWalkSpeedMph,
    servedStationsDate,
    showTutorial,
    startingLocation,
    thunderforestApiKey,
    triggerLocalRefresh,
    useCustomStations,
    weatherAt,
} from "@/lib/context";
import { expertHidingRadius, GAME_SIZE_LABELS } from "@/lib/expert-mode";
import { parseReachabilityPayload } from "@/lib/share/reachability-payload";
import { cn, compress, decompress, shareOrFallback } from "@/lib/utils";
import {
    describeWeatherMoment,
    normalizeWeatherMoment,
} from "@/maps/api/weather";
import {
    stationsByCentrality,
    topSpots,
} from "@/maps/geo-utils/centralStation";
import { areaPolygons } from "@/maps/geo-utils/operators";
import {
    hasTrainsThatDay,
    inManhattan,
    MANHATTAN,
    TRAIN_DATA_DATE,
    TRAIN_TIMES_DATE,
} from "@/maps/geo-utils/trainService";
import { questionsSchema } from "@/maps/schema";

const HIDING_ZONE_URL_PARAM = "hz";
const HIDING_ZONE_COMPRESSED_URL_PARAM = "hzc";
/** Retired Pastebin share links; recognised only to explain they no longer work. */
const PASTEBIN_URL_PARAM = "pb";
/**
 * Above this, share data goes after `#` instead of `?`. The query string is
 * sent to the server, and Node rejects request headers over ~16 KB, so a big
 * hand-drawn territory would 431 on load; the fragment never leaves the
 * browser. Short links keep `?` so players on an older cached build can still
 * open them.
 */
const MAX_QUERY_SHARE_URL = 2000;

/** Expert zones are ¼ mi (small/medium) or ½ mi (large) [p.6]. */
const applyExpertHidingRadius = (size: GameSize) => {
    hidingRadius.set(expertHidingRadius(size, hidingRadiusUnits.get()));
};

type CentralRegion = "anywhere" | "Manhattan" | "outside Manhattan";

/** Put the starting pin on the station with the lowest average distance to the rest. */
const startAtCentralStation = (region: CentralRegion) => {
    const area = polyGeoJSON.get() ?? mapGeoJSON.get();
    if (!area) {
        toast.error("Choose or draw your game area first.");
        return;
    }
    const full = fullStationList.get();
    const loaded =
        full && isCurrentGameArea(full.area)
            ? stationsByCentrality(
                  area,
                  full.stations.map((circle) => circle.properties),
              )
            : [];
    if (
        loaded.length === 0 &&
        useCustomStations.get() &&
        !includeDefaultStations.get()
    ) {
        // The built-in list would suggest a station that isn't in this game.
        toast.error(
            "None of your custom stations are loaded in this area. Turn on hiding zones to load them, then try again.",
        );
        return;
    }
    const everywhere =
        loaded.length > 0
            ? loaded
            : stationsByCentrality(
                  area,
                  getBundledStationPlaces(null).filter(
                      (place) =>
                          servedStationsDate.get() !== TRAIN_DATA_DATE ||
                          hasTrainsThatDay(place),
                  ),
              );
    // Averages still cover the whole area; only the pick is limited.
    const ranked = everywhere.filter(
        ({ place }) =>
            region === "anywhere" ||
            inManhattan(place) === (region === "Manhattan"),
    );
    const [best] = ranked;
    if (!best && everywhere.length > 0) {
        toast.error(
            `No stations ${region === "Manhattan" ? "in " : ""}${region} in your game area.`,
        );
        return;
    }
    if (!best) {
        toast.error(
            "No stations found in your game area. Turn on hiding zones to load them, then try again.",
        );
        return;
    }
    const list = (stations: typeof ranked) =>
        topSpots(stations, 3)
            .map(
                ({ place, miles, minutes }) =>
                    `${place.properties.name ?? "Unnamed station"} (${miles.toFixed(1)} mi${
                        minutes === null ? "" : `, ${Math.round(minutes)} min`
                    })`,
            )
            .join(", ");
    const byTime = ranked
        .filter((station) => station.minutes !== null)
        .sort((a, b) => a.minutes! - b.minutes!);
    const [longitude, latitude] = best.place.geometry.coordinates;
    startingLocation.set({ latitude, longitude });
    leafletMapContext.get()?.setView([latitude, longitude], 14);
    toast.success(
        `Pin set to ${best.place.properties.name ?? "an unnamed station"}${
            region === "anywhere" ? "" : ` (${region} only)`
        }. Lowest average distance to the other ${
            byTime.length > 0 ? "subway, LIRR and Metro-North " : ""
        }stations: ${list(ranked)}.${
            byTime.length > 0
                ? ` Lowest average train time (${TRAIN_TIMES_DATE}, 10am-6pm): ${list(byTime)}.`
                : ""
        }${loaded.length > 0 ? "" : " Used the built-in station list."}`,
        { autoClose: 20000 },
    );
};

/**
 * A full-width yes/no row: question on the left, box on the right, and the
 * whole 44px-tall row tappable. The old 24px centred headings made the
 * panel hard to scan on a phone.
 */
const SWITCH_ROW_CLASSNAME =
    "flex w-full max-w-sm min-h-11 items-center justify-between gap-3 cursor-pointer text-base sm:text-xl font-semibold font-poppins";

export const OptionDrawers = ({ className }: { className?: string }) => {
    useStore(triggerLocalRefresh);
    const $defaultCustomQuestions = useStore(defaultCustomQuestions);
    const $defaultUnit = useStore(defaultUnit);
    const $animateMapMovements = useStore(animateMapMovements);
    const $autoZoom = useStore(autoZoom);
    const $hiderMode = useStore(hiderMode);
    const $startingLocation = useStore(startingLocation);
    const $drawnArea = useStore(polyGeoJSON);
    const $placeArea = useStore(mapGeoJSON);
    const touchesManhattan = useMemo(() => {
        const area = $drawnArea ?? $placeArea;
        if (!area) return false;
        try {
            return areaPolygons(area).some((shape) =>
                turf.booleanIntersects(
                    turf.bboxPolygon(turf.bbox(shape)),
                    MANHATTAN,
                ),
            );
        } catch {
            // A pasted area can be anything; this panel is how to replace it.
            return false;
        }
    }, [$drawnArea, $placeArea]);
    const $hidingZone = useStore(hidingZone);
    const $planningMode = useStore(planningModeEnabled);
    const $baseTileLayer = useStore(baseTileLayer);
    const $thunderforestApiKey = useStore(thunderforestApiKey);
    const $cartoApiKey = useStore(cartoApiKey);
    const $followMe = useStore(followMe);
    const $customInitPref = useStore(customInitPreference);
    const $expertMode = useStore(expertMode);
    const $weatherAt = useStore(weatherAt);
    // What's typed in the date box. Kept apart from the setting so a
    // half-typed or browser-specific value never wipes the box; the setting
    // only changes once there's a complete date and time.
    const [weatherDraft, setWeatherDraft] = useState($weatherAt ?? "");
    useEffect(() => {
        if (normalizeWeatherMoment(weatherDraft) !== $weatherAt) {
            setWeatherDraft($weatherAt ?? "");
        }
        // Only follow outside changes (Now, a shared link), not typing.
    }, [$weatherAt]);
    const $gameSize = useStore(gameSize);
    const lastDefaultUnitRef = useRef($defaultUnit);
    const hasSyncedInitialUnitRef = useRef(false);
    const [isOptionsOpen, setIsOptionsOpen] = useState(false);

    useEffect(() => {
        const currentDefault = $defaultUnit;

        if (!hasSyncedInitialUnitRef.current) {
            hasSyncedInitialUnitRef.current = true;
            if (hidingRadiusUnits.get() !== currentDefault) {
                hidingRadiusUnits.set(currentDefault);
            }
        } else if (lastDefaultUnitRef.current !== currentDefault) {
            hidingRadiusUnits.set(currentDefault);
        }

        lastDefaultUnitRef.current = currentDefault;
    }, [$defaultUnit]);

    useEffect(() => {
        const params = new URL(window.location.toString()).searchParams;
        const fragment = new URLSearchParams(window.location.hash.slice(1));
        const hidingZoneOld = params.get(HIDING_ZONE_URL_PARAM);
        const hidingZoneCompressed =
            params.get(HIDING_ZONE_COMPRESSED_URL_PARAM) ??
            fragment.get(HIDING_ZONE_COMPRESSED_URL_PARAM);
        const pastebinId = params.get(PASTEBIN_URL_PARAM);

        if (hidingZoneOld !== null) {
            // Legacy base64 encoding
            try {
                loadHidingZone(atob(hidingZoneOld));
                // Remove hiding zone parameter after initial load
                window.history.replaceState({}, "", window.location.pathname);
            } catch (e) {
                toast.error(`Invalid hiding zone settings: ${e}`);
            }
        } else if (hidingZoneCompressed !== null) {
            // Modern compressed format
            decompress(hidingZoneCompressed).then((data) => {
                try {
                    loadHidingZone(data);
                    // Remove hiding zone parameter after initial load
                    window.history.replaceState(
                        {},
                        "",
                        window.location.pathname,
                    );
                } catch (e) {
                    toast.error(`Invalid hiding zone settings: ${e}`);
                }
            });
        } else if (pastebinId !== null) {
            toast.error(
                "Pastebin share links are no longer supported. Ask for a new share link.",
            );
            window.history.replaceState({}, "", window.location.pathname);
        }
    }, []);

    const loadHidingZone = (hidingZone: string) => {
        try {
            const geojson = JSON.parse(hidingZone);

            if (
                geojson.properties &&
                geojson.properties.isHidingZone === true
            ) {
                questions.set(
                    questionsSchema.parse(geojson.properties.questions ?? []),
                );
                mapGeoLocation.set(geojson);
                mapGeoJSON.set(null);
                polyGeoJSON.set(null);

                if (geojson.alternateLocations) {
                    additionalMapGeoLocations.set(geojson.alternateLocations);
                } else {
                    additionalMapGeoLocations.set([]);
                }
            } else {
                if (geojson.questions) {
                    questions.set(questionsSchema.parse(geojson.questions));
                    delete geojson.questions;

                    mapGeoJSON.set(geojson);
                    polyGeoJSON.set(geojson);
                } else {
                    questions.set([]);
                    mapGeoJSON.set(geojson);
                    polyGeoJSON.set(geojson);
                }
            }

            const incomingPresets =
                geojson.presets ?? geojson.properties?.presets;
            if (incomingPresets && Array.isArray(incomingPresets)) {
                try {
                    const normalized = (incomingPresets as any[])
                        .filter((p) => p && p.data)
                        .map((p) => {
                            return {
                                id:
                                    p.id ??
                                    (typeof crypto !== "undefined" &&
                                    typeof (crypto as any).randomUUID ===
                                        "function"
                                        ? (crypto as any).randomUUID()
                                        : String(Date.now()) + Math.random()),
                                name: p.name ?? "Imported preset",
                                type: p.type ?? "custom",
                                data: p.data,
                                createdAt:
                                    p.createdAt ?? new Date().toISOString(),
                            };
                        });
                    if (normalized.length > 0) {
                        customPresets.set(normalized);
                        toast.info(`Imported ${normalized.length} preset(s)`);
                    }
                } catch (err) {
                    console.warn("Failed to import presets", err);
                    // Share loaded, but the user's custom presets didn't
                    // round-trip — warn them explicitly so they don't
                    // assume everything came through cleanly.
                    toast.warning(
                        "Couldn't import shared presets; the rest of the share loaded successfully.",
                        {
                            toastId: "preset-import-failed",
                            autoClose: 6000,
                        },
                    );
                }
            }

            if (
                geojson.disabledStations !== null &&
                geojson.disabledStations.constructor === Array
            ) {
                disabledStations.set(geojson.disabledStations);
            }

            if (geojson.hidingRadius !== null) {
                hidingRadius.set(geojson.hidingRadius);
            }

            // Sent only when on, like Expert Mode.
            const trainDate = geojson.servedStationsDate;
            servedStationsDate.set(
                trainDate === TRAIN_DATA_DATE ? trainDate : null,
            );
            if (trainDate && trainDate !== TRAIN_DATA_DATE) {
                // YYYYMMDD strings compare in date order.
                toast.warning(
                    trainDate < TRAIN_DATA_DATE
                        ? `This game hid stations with no trains on an earlier day. That's off now; turn it on in Hiding Zones to use ${TRAIN_TIMES_DATE} instead.`
                        : "This game hides stations with no trains on its day, but your app has older train data. Reload the app, then open the game again.",
                    { toastId: "train-date-mismatch", autoClose: 12000 },
                );
            }

            // Sent only when set, so its absence means the weather right now.
            weatherAt.set(normalizeWeatherMoment(geojson.weatherAt));

            // Sent only when Expert Mode is on, so its absence means classic.
            expertMode.set(geojson.expertMode === true);
            if (
                geojson.gameSize === "small" ||
                geojson.gameSize === "medium" ||
                geojson.gameSize === "large"
            ) {
                gameSize.set(geojson.gameSize);
            }

            if (geojson.zoneOptions) {
                displayHidingZonesOptions.set(geojson.zoneOptions ?? []);
            }

            if (typeof geojson.useCustomStations === "boolean") {
                useCustomStations.set(geojson.useCustomStations);
            }

            if (
                geojson.customStations &&
                geojson.customStations.constructor === Array
            ) {
                customStations.set(geojson.customStations);
            }

            if (typeof geojson.includeDefaultStations === "boolean") {
                includeDefaultStations.set(geojson.includeDefaultStations);
            }

            if (typeof geojson.busHubs === "boolean") {
                enableBusHubs.set(geojson.busHubs);
            }

            if (geojson.permanentOverlay) {
                permanentOverlay.set(geojson.permanentOverlay);
            } else {
                permanentOverlay.set(null);
            }

            // Starting location (also used as the reachability origin).
            // Older share payloads predate this field; leave the atom
            // alone in that case so the guest keeps whatever they had.
            if (
                geojson.startingLocation === false ||
                (geojson.startingLocation &&
                    typeof geojson.startingLocation === "object" &&
                    typeof geojson.startingLocation.latitude === "number" &&
                    typeof geojson.startingLocation.longitude === "number")
            ) {
                startingLocation.set(geojson.startingLocation);
            }

            // Reachability query + per-station overrides. The parser
            // validates version + field types, so anything it returns
            // is safe to write straight to the persistent atoms.
            const reachability = parseReachabilityPayload(geojson.reachability);
            if (reachability) {
                if (reachability.budgetMinutes !== undefined) {
                    reachabilityBudgetMinutes.set(reachability.budgetMinutes);
                }
                if (reachability.walkSpeedMph !== undefined) {
                    reachabilityWalkSpeedMph.set(reachability.walkSpeedMph);
                }
                if (reachability.maxWalkLegMinutes !== undefined) {
                    reachabilityMaxWalkLegMinutes.set(
                        reachability.maxWalkLegMinutes,
                    );
                }
                if (reachability.departurePreset !== undefined) {
                    reachabilityDeparturePreset.set(
                        reachability.departurePreset,
                    );
                }
                if (reachability.departureCustomISO !== undefined) {
                    reachabilityDepartureCustomISO.set(
                        reachability.departureCustomISO,
                    );
                }
                if (reachability.selectedSystemIds !== undefined) {
                    reachabilitySelectedSystemIds.set(
                        reachability.selectedSystemIds,
                    );
                }
                if (reachability.overrides !== undefined) {
                    reachabilityOverrides.set(reachability.overrides);
                }
            }

            toast.success("Hiding zone loaded successfully", {
                autoClose: 2000,
            });
        } catch (e) {
            toast.error(`Invalid hiding zone settings: ${e}`);
        }
    };

    return (
        <div
            className={cn(
                "flex justify-end gap-2 max-[412px]:mb-4! max-[340px]:flex-col",
                className,
            )}
        >
            <Button
                className="shadow-md"
                onClick={async () => {
                    const hidingZoneString = JSON.stringify($hidingZone);
                    let compressedData;
                    try {
                        compressedData = await compress(hidingZoneString);
                    } catch (error) {
                        console.error("Compression failed:", error);
                        toast.error(`Failed to prepare data for sharing`);
                        return;
                    }

                    const baseUrl = `${window.location.protocol}//${window.location.host}${window.location.pathname}`;
                    let shareUrl = `${baseUrl}?${HIDING_ZONE_COMPRESSED_URL_PARAM}=${compressedData}`;
                    if (shareUrl.length > MAX_QUERY_SHARE_URL) {
                        shareUrl = `${baseUrl}#${HIDING_ZONE_COMPRESSED_URL_PARAM}=${compressedData}`;
                    }

                    // Show platform native share sheet if possible
                    await shareOrFallback(shareUrl).then((result) => {
                        if (result === "cancelled") return;

                        if (result === false) {
                            return toast.error(
                                `Clipboard not supported. Try manually copying/pasting: ${shareUrl}`,
                                { className: "p-0 w-[1000px]" },
                            );
                        }

                        if (result === "clipboard") {
                            toast.success(
                                "Hiding zone URL copied to clipboard",
                                {
                                    autoClose: 2000,
                                },
                            );
                        }
                    });
                }}
                data-tutorial-id="share-questions-button"
            >
                Share
            </Button>
            <Button
                className="w-24 shadow-md"
                onClick={() => {
                    showTutorial.set(true);
                }}
            >
                Tutorial
            </Button>
            <Drawer open={isOptionsOpen} onOpenChange={setIsOptionsOpen}>
                <DrawerTrigger className="w-24" asChild>
                    <Button
                        className="w-24 shadow-md"
                        data-tutorial-id="option-questions-button"
                    >
                        Options
                    </Button>
                </DrawerTrigger>
                <DrawerContent>
                    <div className="flex flex-col items-center gap-4 mb-4">
                        <DrawerHeader>
                            <DrawerTitle className="text-2xl sm:text-4xl font-semibold font-poppins">
                                Options
                            </DrawerTitle>
                        </DrawerHeader>
                        <div className="overflow-y-scroll max-h-[40vh] max-md:max-h-[65vh] flex flex-col items-center gap-4 max-w-[1000px] w-full px-4 sm:px-12">
                            <div className="flex flex-row max-[330px]:flex-col gap-4">
                                <Button
                                    onClick={() => {
                                        if (!navigator || !navigator.clipboard)
                                            return toast.error(
                                                "Clipboard not supported",
                                            );
                                        navigator.clipboard.writeText(
                                            JSON.stringify($hidingZone),
                                        );
                                        toast.success(
                                            "Hiding zone copied successfully",
                                            {
                                                autoClose: 2000,
                                            },
                                        );
                                    }}
                                >
                                    Copy Hiding Zone
                                </Button>
                                <Button
                                    onClick={() => {
                                        if (!navigator || !navigator.clipboard)
                                            return toast.error(
                                                "Clipboard not supported",
                                            );
                                        navigator.clipboard
                                            .readText()
                                            .then(loadHidingZone);
                                    }}
                                >
                                    Paste Hiding Zone
                                </Button>
                            </div>
                            {/* Same JSON as Copy/Paste, as a file: no size
                                limit, and it survives chat apps that mangle
                                long links. */}
                            <div className="flex flex-row max-[330px]:flex-col gap-4">
                                <Button
                                    onClick={() => {
                                        const blob = new Blob(
                                            [JSON.stringify($hidingZone)],
                                            { type: "application/json" },
                                        );
                                        const url = URL.createObjectURL(blob);
                                        const link =
                                            document.createElement("a");
                                        link.href = url;
                                        link.download = `jetlag-game-${new Date()
                                            .toISOString()
                                            .slice(0, 10)}.json`;
                                        link.click();
                                        setTimeout(
                                            () => URL.revokeObjectURL(url),
                                            1000,
                                        );
                                    }}
                                >
                                    Save Game to File
                                </Button>
                                <Button asChild>
                                    <label className="cursor-pointer">
                                        Open Game File
                                        <input
                                            type="file"
                                            accept=".json,application/json"
                                            className="sr-only"
                                            onChange={async (e) => {
                                                const file =
                                                    e.target.files?.[0];
                                                e.target.value = "";
                                                if (!file) return;
                                                try {
                                                    loadHidingZone(
                                                        await file.text(),
                                                    );
                                                } catch (error) {
                                                    toast.error(
                                                        `Couldn't read that file: ${error}`,
                                                    );
                                                }
                                            }}
                                        />
                                    </label>
                                </Button>
                            </div>
                            <Separator className="bg-slate-300 w-[280px]" />
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Starting location?
                                <Checkbox
                                    checked={!!$startingLocation}
                                    onCheckedChange={() => {
                                        if ($startingLocation === false) {
                                            const $leafletMapContext =
                                                leafletMapContext.get();

                                            if ($leafletMapContext) {
                                                const center =
                                                    $leafletMapContext.getCenter();
                                                startingLocation.set({
                                                    latitude: center.lat,
                                                    longitude: center.lng,
                                                });
                                            } else {
                                                startingLocation.set({
                                                    latitude: 0,
                                                    longitude: 0,
                                                });
                                            }
                                        } else {
                                            startingLocation.set(false);
                                        }
                                    }}
                                />
                            </label>
                            {$startingLocation !== false && (
                                <SidebarMenu>
                                    <LatitudeLongitude
                                        latitude={$startingLocation.latitude}
                                        longitude={$startingLocation.longitude}
                                        inlineEdit
                                        onChange={(latitude, longitude) => {
                                            $startingLocation.latitude =
                                                latitude ??
                                                $startingLocation.latitude;
                                            $startingLocation.longitude =
                                                longitude ??
                                                $startingLocation.longitude;

                                            startingLocation.set({
                                                ...$startingLocation,
                                            });
                                        }}
                                        label="Starting Location"
                                    />
                                </SidebarMenu>
                            )}
                            {(touchesManhattan
                                ? ([
                                      "anywhere",
                                      "Manhattan",
                                      "outside Manhattan",
                                  ] as const)
                                : (["anywhere"] as const)
                            ).map((region) => (
                                <Button
                                    key={region}
                                    variant="outline"
                                    onClick={() => {
                                        startAtCentralStation(region);
                                        // Show the pin, not the drawer over it.
                                        setIsOptionsOpen(false);
                                    }}
                                >
                                    {region === "anywhere"
                                        ? "Start at the most central station"
                                        : `Most central, ${region}`}
                                </Button>
                            ))}
                            <Separator className="bg-slate-300 w-[280px]" />
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Expert Mode?
                                <Checkbox
                                    checked={$expertMode}
                                    onCheckedChange={() => {
                                        const next = !$expertMode;
                                        expertMode.set(next);
                                        if (next) {
                                            applyExpertHidingRadius($gameSize);
                                        }
                                    }}
                                />
                            </label>
                            {$expertMode && (
                                <>
                                    <Label>Expert game size</Label>
                                    <Select
                                        trigger="Game size"
                                        options={GAME_SIZE_LABELS}
                                        value={$gameSize}
                                        onValueChange={(v) => {
                                            gameSize.set(v as GameSize);
                                            applyExpertHidingRadius(
                                                v as GameSize,
                                            );
                                        }}
                                    />
                                    <p className="text-xs text-muted-foreground w-[280px] text-center">
                                        Sets the hiding zone (¼ mi small/medium,
                                        ½ mi large), hides Tentacles and
                                        Measuring, adds Weather, and offers the
                                        Expert radar, thermometer and matching
                                        lists. Existing questions are kept.
                                    </p>
                                </>
                            )}
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Label htmlFor="weatherAt">
                                Weather date and time
                            </Label>
                            <div className="flex flex-row gap-2 w-[280px]">
                                {/* Not the debounced Input: it reports a change only
                                    after half a second, so a date picked just before
                                    closing Options was lost. */}
                                <RawInput
                                    type="datetime-local"
                                    id="weatherAt"
                                    // The app is always dark; without this
                                    // the calendar icon is black on black.
                                    className="[color-scheme:dark]"
                                    max={(() => {
                                        // Local "now", in datetime-local form.
                                        const d = new Date();
                                        d.setMinutes(
                                            d.getMinutes() -
                                                d.getTimezoneOffset(),
                                        );
                                        return d.toISOString().slice(0, 16);
                                    })()}
                                    value={weatherDraft}
                                    onChange={(e) => {
                                        setWeatherDraft(e.target.value);
                                        const at = normalizeWeatherMoment(
                                            e.target.value,
                                        );
                                        if (at) weatherAt.set(at);
                                        // Empty and not mid-entry: cleared.
                                        else if (
                                            !e.target.value &&
                                            !e.target.validity.badInput
                                        )
                                            weatherAt.set(null);
                                    }}
                                />
                                <Button
                                    variant="outline"
                                    onClick={() => {
                                        setWeatherDraft("");
                                        weatherAt.set(null);
                                    }}
                                    disabled={!$weatherAt && !weatherDraft}
                                >
                                    Now
                                </Button>
                            </div>
                            <p
                                className={`text-sm w-[280px] text-center ${$weatherAt ? "font-semibold text-orange-500" : "text-muted-foreground"}`}
                            >
                                {$weatherAt
                                    ? `Using the weather on ${describeWeatherMoment($weatherAt)}`
                                    : "Using the weather right now"}
                            </p>
                            <p className="text-xs text-muted-foreground w-[280px] text-center">
                                Set it to replay a past game: weather questions
                                use that hour, in the play area&apos;s local
                                time. History starts in 2021; air quality in Aug
                                2022; chance of rain only in May 2024. Tap
                                Refresh on existing weather questions.
                            </p>
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Label>Default Unit</Label>
                            <UnitSelect
                                unit={$defaultUnit}
                                onChange={defaultUnit.set}
                            />
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Label>New Custom Question Defaults</Label>
                            <Select
                                trigger="New custom default"
                                options={{
                                    ask: "Ask each time",
                                    blank: "Start blank",
                                    prefill: "Copy from current",
                                }}
                                value={$customInitPref}
                                onValueChange={(v) =>
                                    customInitPreference.set(v as any)
                                }
                            />
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Label>Base map style</Label>
                            <Select
                                trigger="Base map style"
                                groups={{
                                    // Grouped by provider, vector first within
                                    // each: the list is long enough now that a
                                    // flat one buries the raster/vector pairs.
                                    CARTO: {
                                        "voyager-vector": "Voyager",
                                        "light-vector": "Light",
                                        "dark-vector": "Dark",
                                        voyager: "Voyager (raster)",
                                        light: "Light (raster)",
                                        dark: "Dark (raster)",
                                    },
                                    Thunderforest: {
                                        "transport-vector": "Transport",
                                        "transport-dark-vector":
                                            "Transport Dark",
                                        "atlas-vector": "Atlas",
                                        transport: "Transport (raster)",
                                        neighbourhood: "Neighbourhood (raster)",
                                        pioneer: "Pioneer (raster)",
                                    },
                                    OpenFreeMap: {
                                        "openfreemap-liberty": "Liberty",
                                        "openfreemap-dark": "Dark",
                                    },
                                    OpenStreetMap: {
                                        osmcarto: "Carto (raster)",
                                    },
                                }}
                                value={$baseTileLayer}
                                onValueChange={(v) =>
                                    baseTileLayer.set(v as any)
                                }
                            />
                            <div className="flex flex-col items-center gap-2">
                                <Label htmlFor="cartoApiKey">
                                    CARTO API Key
                                </Label>
                                <Input
                                    type="text"
                                    value={$cartoApiKey}
                                    id="cartoApiKey"
                                    onChange={(e) =>
                                        cartoApiKey.set(e.target.value)
                                    }
                                    placeholder="Enter your CARTO API key"
                                />
                                <p className="text-xs text-muted-foreground">
                                    Needed for the CARTO raster styles — without
                                    it they fall back to plain OpenStreetMap
                                    tiles. The vector styles work either way,
                                    are sharper at high zoom, and are what CARTO
                                    is moving to; the same key covers both. Get
                                    a free key from the{" "}
                                    <a
                                        href="https://carto.com/basemaps/apikey"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-blue-500 cursor-pointer"
                                    >
                                        CARTO Basemaps API key page
                                    </a>
                                    .
                                </p>
                            </div>
                            <Separator className="bg-slate-300 w-[280px]" />
                            <div className="flex flex-col items-center gap-2">
                                <Label htmlFor="thunderforestApiKey">
                                    Thunderforest API Key
                                </Label>
                                <Input
                                    type="text"
                                    value={$thunderforestApiKey}
                                    id="thunderforestApiKey"
                                    onChange={(e) =>
                                        thunderforestApiKey.set(e.target.value)
                                    }
                                    placeholder="Enter your Thunderforest API key"
                                />
                                <p className="text-xs text-muted-foreground">
                                    Needed for Thunderforest map styles. Create
                                    a key on the{" "}
                                    <a
                                        href="https://manage.thunderforest.com/users/sign_up?price=hobby-project-usd"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-blue-500 cursor-pointer"
                                    >
                                        Thunderforest sign-up page
                                    </a>
                                    . Don&apos;t worry, it&apos;s free.
                                </p>
                            </div>
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Separator className="bg-slate-300 w-[280px]" />
                            <Label>Permanent Map Overlay</Label>
                            <div className="flex flex-row max-[330px]:flex-col gap-4">
                                <Button
                                    onClick={() => permanentOverlay.set(null)}
                                >
                                    Remove
                                </Button>
                                <Button
                                    onClick={async () => {
                                        if (!navigator || !navigator.clipboard)
                                            return toast.error(
                                                "Clipboard not supported",
                                            );

                                        try {
                                            const clipboard =
                                                await navigator.clipboard.readText();
                                            const geojson =
                                                JSON.parse(clipboard);
                                            permanentOverlay.set(geojson);
                                        } catch (e) {
                                            toast.error(
                                                `Invalid GeoJSON overlay: ${e}`,
                                            );
                                        }
                                    }}
                                >
                                    Paste GeoJSON
                                </Button>
                            </div>
                            <Separator className="bg-slate-300 w-[280px]" />
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Animate map movements?
                                <Checkbox
                                    checked={$animateMapMovements}
                                    onCheckedChange={() => {
                                        animateMapMovements.set(
                                            !$animateMapMovements,
                                        );
                                    }}
                                />
                            </label>
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Enable planning mode?
                                <Checkbox
                                    checked={$planningMode}
                                    onCheckedChange={() => {
                                        if ($planningMode === true) {
                                            const map = leafletMapContext.get();

                                            if (map) {
                                                map.eachLayer((layer: any) => {
                                                    if (
                                                        layer.questionKey ||
                                                        layer.questionKey === 0
                                                    ) {
                                                        map.removeLayer(layer);
                                                    }
                                                });
                                            }
                                        } else {
                                            questions.set([...questions.get()]); // I think that this should always be auto-saved
                                        }

                                        planningModeEnabled.set(!$planningMode);
                                    }}
                                />
                            </label>
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Auto zoom?
                                <Checkbox
                                    checked={$autoZoom}
                                    onCheckedChange={() =>
                                        autoZoom.set(!$autoZoom)
                                    }
                                />
                            </label>
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Follow Me (GPS)?
                                <Checkbox
                                    checked={$followMe}
                                    onCheckedChange={() =>
                                        followMe.set(!$followMe)
                                    }
                                />
                            </label>
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Default to custom questions?
                                <Checkbox
                                    checked={$defaultCustomQuestions}
                                    onCheckedChange={() =>
                                        defaultCustomQuestions.set(
                                            !$defaultCustomQuestions,
                                        )
                                    }
                                />
                            </label>
                            <label className={SWITCH_ROW_CLASSNAME}>
                                Hider mode?
                                <Checkbox
                                    checked={!!$hiderMode}
                                    onCheckedChange={() => {
                                        if ($hiderMode === false) {
                                            const $leafletMapContext =
                                                leafletMapContext.get();

                                            if ($leafletMapContext) {
                                                const center =
                                                    $leafletMapContext.getCenter();
                                                hiderMode.set({
                                                    latitude: center.lat,
                                                    longitude: center.lng,
                                                });
                                            } else {
                                                hiderMode.set({
                                                    latitude: 0,
                                                    longitude: 0,
                                                });
                                            }
                                        } else {
                                            hiderMode.set(false);
                                        }
                                    }}
                                />
                            </label>
                            {$hiderMode !== false && (
                                <SidebarMenu>
                                    <LatitudeLongitude
                                        latitude={$hiderMode.latitude}
                                        longitude={$hiderMode.longitude}
                                        inlineEdit
                                        onChange={(latitude, longitude) => {
                                            $hiderMode.latitude =
                                                latitude ?? $hiderMode.latitude;
                                            $hiderMode.longitude =
                                                longitude ??
                                                $hiderMode.longitude;

                                            hiderMode.set({
                                                ...$hiderMode,
                                            });
                                        }}
                                        label="Hider Location"
                                    />
                                </SidebarMenu>
                            )}
                        </div>
                    </div>
                </DrawerContent>
            </Drawer>
        </div>
    );
};
