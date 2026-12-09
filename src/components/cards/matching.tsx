import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";
import { Loader2 } from "lucide-react";
import * as React from "react";
import { toast } from "react-toastify";

import { CandidatePlayToggles } from "@/components/CandidatePlayToggles";
import { QuestionCard } from "@/components/cards/base";
import {
    adminLevelGroups,
    applyLatLng,
    CustomInitChoiceDialog,
    DrawingEnableNotice,
    groupedTypeOptions,
    HidingZoneClickNotice,
    type QuestionCardComponentProps,
    questionCardControls,
    ResultRow,
    ungroupedTypeOptions,
    useAdminLevelsAt,
    useQuestionLabel,
} from "@/components/cards/shared";
import { FacilityOsmPlayToggles } from "@/components/FacilityOsmPlayToggles";
import { LatitudeLongitude } from "@/components/LatLngPicker";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import {
    MENU_ITEM_CLASSNAME,
    SidebarMenuItem,
} from "@/components/ui/sidebar-l";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useOverpassCandidateList } from "@/hooks/use-overpass-candidate-list";
import { useTerritoryRefreshToken } from "@/hooks/use-territory-refresh-token";
import {
    customInitPreference,
    displayHidingZones,
    expertMode,
    gameSize,
    hiderMode,
    isLoading,
    questionModified,
    trainStations,
    triggerLocalRefresh,
} from "@/lib/context";
import { EXPERT_MATCHING_TYPES, expertDegreeStep } from "@/lib/expert-mode";
import { getSubwayLineRefOptionsFromGtfs } from "@/lib/transit/line-membership";
import { cn } from "@/lib/utils";
import { trainLineRefsForStation } from "@/maps/api/overpass";
import { supportsPointPrefill } from "@/maps/questions/facility-full";
import {
    determineMatchingBoundary,
    findMatchingPlaces,
    listAirportMatchingCandidates,
    normalizeMatchingAirportIata,
} from "@/maps/questions/matching";
import {
    FULL_FACILITY_TYPES,
    HOME_GAME_FACILITY_TYPES,
    type MatchingQuestion,
    matchingQuestionSchema,
} from "@/maps/schema";

function AirportPlayToggles({
    data,
    questionKey,
}: {
    data: MatchingQuestion & { type: "airport" };
    questionKey: number;
}) {
    const $displayHidingZones = useStore(displayHidingZones);
    const $isLoading = useStore(isLoading);
    const refreshToken = useTerritoryRefreshToken(
        `${questionKey}|${data.activeOnly}|${data.type}`,
    );
    const loadCandidates = React.useCallback(
        () => listAirportMatchingCandidates(data),
        [data],
    );
    const { items: candidates, loading } = useOverpassCandidateList(
        $displayHidingZones,
        loadCandidates,
        refreshToken,
    );

    const disabledSet = new Set(
        (data.disabledAirportIatas ?? []).map(normalizeMatchingAirportIata),
    );

    return (
        <>
            <SidebarMenuItem className={MENU_ITEM_CLASSNAME}>
                <div className="flex flex-row items-center justify-between w-full">
                    <Label className="font-semibold">
                        Active airports only?
                    </Label>
                    <Checkbox
                        checked={data.activeOnly}
                        onCheckedChange={(v) =>
                            questionModified((data.activeOnly = !!v))
                        }
                        disabled={!data.drag || $isLoading}
                    />
                </div>
            </SidebarMenuItem>
            <CandidatePlayToggles
                candidates={candidates}
                loading={loading}
                enabled={$displayHidingZones}
                disabledOffMessage="Turn on hiding zones to load airports for this territory."
                emptyMessage="No IATA airports found in this territory."
                heading="Airports in play"
                description="Uncheck to exclude an airport from matching (e.g. TEB, FRG, HVN)."
                refFor={(candidate) =>
                    normalizeMatchingAirportIata(
                        String(
                            (candidate.properties as { iata?: string })?.iata ??
                                "",
                        ),
                    )
                }
                disabledRefs={disabledSet}
                onToggle={(iata, inPlay) => {
                    const next = new Set(
                        (data.disabledAirportIatas ?? []).map(
                            normalizeMatchingAirportIata,
                        ),
                    );
                    if (inPlay) next.delete(iata);
                    else next.add(iata);
                    data.disabledAirportIatas = [...next].sort();
                    questionModified();
                }}
                renderLabel={(iata, name) => (
                    <>
                        <span className="font-mono tabular-nums">{iata}</span>
                        {name !== iata ? (
                            <span className="text-muted-foreground">
                                {" "}
                                {name}
                            </span>
                        ) : null}
                    </>
                )}
                disabled={!data.drag || $isLoading}
            />
        </>
    );
}

/**
 * "same-admin-zone" runs exactly the same code as "zone", so offering both
 * read as a duplicate. Keep it in the schema so saved and shared games still
 * load, but only list it for a question that already uses it.
 */
const matchingTypeMenuOptions = (current: string, expert: boolean) => {
    const options = ungroupedTypeOptions(
        matchingQuestionSchema.options,
        "type",
    );
    if (current !== "same-admin-zone") delete options["same-admin-zone"];
    return expert ? expertOnly(options, current) : options;
};

/**
 * In Expert Mode, list only the types that implement an Expert matching
 * question — plus whatever this question already uses, so an older
 * question never shows a blank type.
 */
const expertOnly = (options: Record<string, string>, current: string) =>
    Object.fromEntries(
        Object.entries(options).filter(
            ([value]) => EXPERT_MATCHING_TYPES.has(value) || value === current,
        ),
    );

const expertGroups = (
    groups: Record<
        string,
        { disabled: boolean; options: Record<string, string> }
    >,
    current: string,
) =>
    Object.fromEntries(
        Object.entries(groups)
            .map(
                ([label, group]) =>
                    [
                        label,
                        {
                            ...group,
                            options: expertOnly(group.options, current),
                        },
                    ] as const,
            )
            .filter(([, group]) => Object.keys(group.options).length > 0),
    );

export const MatchingQuestionComponent = ({
    data,
    questionKey,
    sub,
    className,
}: QuestionCardComponentProps<MatchingQuestion>) => {
    useStore(triggerLocalRefresh);
    const $hiderMode = useStore(hiderMode);
    const $displayHidingZones = useStore(displayHidingZones);
    const $isLoading = useStore(isLoading);
    const $customInitPref = useStore(customInitPreference);
    const $trainStations = useStore(trainStations);
    const $expertMode = useStore(expertMode);
    const $gameSize = useStore(gameSize);
    const [customDialogOpen, setCustomDialogOpen] = React.useState(false);
    const [pendingCustomType, setPendingCustomType] = React.useState<
        "custom-zone" | "custom-points" | null
    >(null);
    const [trainLineOptions, setTrainLineOptions] = React.useState<string[]>(
        [],
    );
    const [trainLineOptionsLoading, setTrainLineOptionsLoading] =
        React.useState(false);
    const label = useQuestionLabel("matching", questionKey);

    let questionSpecific = <></>;

    const blankCustomGeo = (type: "custom-zone" | "custom-points") => {
        if (type === "custom-zone") {
            (data as any).geo = undefined;
            toast.info("Please draw the zone on the map.");
        } else {
            (data as any).geo = [];
            toast.info("Please draw the points on the map.");
        }
    };

    const prefillCustomGeo = async (type: "custom-zone" | "custom-points") => {
        try {
            if (type === "custom-zone") {
                (data as any).geo = await determineMatchingBoundary(data);
                return;
            }
            if (supportsPointPrefill(data.type)) {
                (data as any).geo = await findMatchingPlaces(data);
            } else {
                (data as any).geo = [];
                toast.info("Please draw the points on the map.");
            }
        } catch (error) {
            // A failed Overpass prefill must not leave the question stuck with
            // no geometry and no explanation — fall back to drawing by hand.
            console.error(
                "Prefilling the custom matching geometry failed",
                error,
            );
            toast.error(
                "Could not prefill from OpenStreetMap; starting blank.",
            );
            blankCustomGeo(type);
        }
    };

    /**
     * Switch the question to one of the custom types: seed its geometry per the
     * chosen mode, keep `cat` defined so a later zone question cannot throw,
     * then commit the type. Shared by the init dialog and the type picker.
     */
    const applyCustomType = async (
        type: "custom-zone" | "custom-points",
        choice: "blank" | "prefill",
    ) => {
        if (choice === "blank") {
            blankCustomGeo(type);
        } else {
            await prefillCustomGeo(type);
        }
        ensureZoneCategory();
        data.type = type;
    };

    // The category should be defined such that no error is thrown if this is a zone question.
    const ensureZoneCategory = () => {
        if (!(data as any).cat) {
            (data as any).cat = { adminLevel: 6 };
        }
    };

    const nearestTrainStationForLineQuestion = React.useMemo(() => {
        if (data.type !== "same-train-line") return null;
        if ($trainStations.length === 0) return null;
        try {
            const location = turf.point([data.lng, data.lat]);
            return turf.nearestPoint(
                location,
                turf.featureCollection(
                    $trainStations.map((station) => station.properties),
                ) as any,
            );
        } catch {
            return null;
        }
    }, [data.lng, data.lat, data.type, $trainStations]);

    const adminLevelsHere = useAdminLevelsAt(
        data.lat,
        data.lng,
        data.type === "zone" ||
            data.type === "same-admin-zone" ||
            data.type === "letter-zone",
    );

    const nearestTrainStationId =
        typeof nearestTrainStationForLineQuestion?.properties?.id === "string"
            ? nearestTrainStationForLineQuestion.properties.id
            : "";
    const nearestTrainStationName =
        (nearestTrainStationForLineQuestion?.properties?.["name:en"] as
            string | undefined) ??
        (nearestTrainStationForLineQuestion?.properties?.name as
            string | undefined) ??
        "nearest station";

    // Pulled out so the useMemo deps below stay statically analyzable
    // (@eslint-react/exhaustive-deps rejects ternaries in dep arrays).
    const trainLineRefForMemo =
        data.type === "same-train-line"
            ? ((data as { lineRef?: string }).lineRef ?? "")
            : "";

    const trainLineChips = React.useMemo(() => {
        if (data.type !== "same-train-line") return [];
        const manual = trainLineRefForMemo.trim();
        const seen = new Set<string>();
        const out: string[] = [];
        for (const r of trainLineOptions) {
            const k = r.toUpperCase();
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(r);
        }
        if (manual) {
            const k = manual.toUpperCase();
            if (!seen.has(k)) {
                seen.add(k);
                out.push(manual);
            }
        }
        return out.sort((a, b) =>
            a.localeCompare(b, undefined, { numeric: true }),
        );
    }, [data.type, trainLineOptions, trainLineRefForMemo]);

    React.useEffect(() => {
        // The synchronous setState calls in this effect are deliberate:
        // they reset the chip list when the question type changes or when
        // there's no station to query. @eslint-react/set-state-in-effect
        // wants async-gated updates, which would mean an extra render where
        // stale chips are briefly visible — worse UX than the warning.

        if (data.type !== "same-train-line") {
            setTrainLineOptions([]);
            setTrainLineOptionsLoading(false);
            return;
        }
        if (!nearestTrainStationId || !nearestTrainStationId.includes("/")) {
            setTrainLineOptions([]);
            setTrainLineOptionsLoading(false);
            return;
        }

        let cancelled = false;
        setTrainLineOptionsLoading(true);

        trainLineRefsForStation(nearestTrainStationId, {
            latitude: data.lat,
            longitude: data.lng,
        })
            .then(async (osmRefs) => {
                if (cancelled) return;
                const fromOsm = osmRefs.length > 0;
                const refs = fromOsm
                    ? osmRefs
                    : await getSubwayLineRefOptionsFromGtfs();
                if (cancelled) return;
                setTrainLineOptions(refs);
                const currentRef = (data.lineRef ?? "").trim();
                if (refs.length === 0) {
                    return;
                }
                if (!currentRef) {
                    if (fromOsm || refs.length === 1) {
                        questionModified((data.lineRef = refs[0]!));
                    }
                    return;
                }
                const fuzzy = refs.find(
                    (r) => r.toUpperCase() === currentRef.toUpperCase(),
                );
                if (fuzzy && fuzzy !== currentRef) {
                    questionModified((data.lineRef = fuzzy));
                    return;
                }
                if (fuzzy) {
                    return;
                }
                if (fromOsm) {
                    questionModified((data.lineRef = refs[0]!));
                }
            })
            .catch(async () => {
                if (cancelled) return;
                try {
                    const gtfs = await getSubwayLineRefOptionsFromGtfs();
                    if (!cancelled) setTrainLineOptions(gtfs);
                } catch {
                    if (!cancelled) setTrainLineOptions([]);
                }
            })
            .finally(() => {
                if (!cancelled) setTrainLineOptionsLoading(false);
            });

        return () => {
            cancelled = true;
        };
        // `data` isn't a dep on purpose: this effect mutates `data.lineRef`
        // via questionModified, so re-running on every lineRef change would
        // create a feedback loop. The granular deps below cover every input
        // that should re-trigger the fetch.
    }, [data.type, nearestTrainStationId, data.lat, data.lng]);

    // These two families are enumerated by the schema, so branch on the
    // schema's own lists rather than restating every literal as a `case` —
    // that is how measuring silently lost `hospital-nyc-full` before.
    if (data.type === "major-city" || FULL_FACILITY_TYPES.includes(data.type)) {
        questionSpecific = (
            <FacilityOsmPlayToggles data={data} questionKey={questionKey} />
        );
    } else if (HOME_GAME_FACILITY_TYPES.includes(data.type)) {
        questionSpecific = <HidingZoneClickNotice />;
    }

    switch (data.type) {
        case "pick-type":
            questionSpecific = (
                <p className="px-2 text-center text-sm text-muted-foreground">
                    Choose a matching type above. No Overpass or facility fetch
                    runs until you pick one.
                </p>
            );
            break;
        case "same-landmass":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    Uses island polygons when available; falls back to
                    county-ish mainland boundaries where island data is missing.
                </span>
            );
            break;
        case "same-zip":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    Uses OSM postal-code boundaries for the seeker location.
                </span>
            );
            break;
        case "same-latitude":
        case "same-longitude":
            questionSpecific = (
                <SidebarMenuItem className={MENU_ITEM_CLASSNAME}>
                    <Select
                        trigger="Precision"
                        options={{
                            "1": "Whole degree (large games)",
                            "0.1": "Tenth of a degree (small/medium)",
                        }}
                        value={String(data.degreeStep ?? 1)}
                        onValueChange={(value) =>
                            questionModified(
                                (data.degreeStep = value === "0.1" ? 0.1 : 1),
                            )
                        }
                        disabled={!data.drag || $isLoading}
                    />
                </SidebarMenuItem>
            );
            break;
        case "major-water":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    Nearest IHO sea area (Expert rule book p.39), by nearest
                    coastline: rivers and lakes never count. Europe only for
                    now. Sea areas from Marine Regions (marineregions.org, CC BY
                    4.0).
                </span>
            );
            break;
        case "rail-stops-in-zone":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    Photo question (Expert rule book p.28, large games): the
                    hider sends a photo of every other rail stop in their zone —
                    metro, tram, funicular, any rail. None keeps stations with
                    no other stop in their zone; Some keeps the rest. A
                    station&apos;s own platforms don&apos;t count.
                </span>
            );
            break;
        case "same-community-district":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    New York City&apos;s 2nd administrative division, below
                    boroughs (Expert rule book p.36). Uses City Planning&apos;s
                    59 community districts. Big parks and airports (Central
                    Park, JFK…) belong to none, so each counts as its own zone.
                </span>
            );
            break;
        case "same-district":
            questionSpecific = (
                <span className="px-2 text-center text-orange-500">
                    Uses tagged political districts when available; otherwise
                    falls back to county/state-level admin boundaries.
                </span>
            );
            break;
        case "zone":
        case "same-admin-zone":
        case "letter-zone":
            questionSpecific = (
                <>
                    <SidebarMenuItem className={MENU_ITEM_CLASSNAME}>
                        <Select
                            trigger="OSM Zone"
                            {...adminLevelGroups(adminLevelsHere)}
                            value={data.cat.adminLevel.toString()}
                            onValueChange={(value) =>
                                questionModified(
                                    (data.cat.adminLevel = parseInt(value) as
                                        2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10),
                                )
                            }
                            disabled={!data.drag || $isLoading}
                        />
                    </SidebarMenuItem>
                    {data.type === "letter-zone" && (
                        <span className="px-2 text-center text-orange-500">
                            Warning: The zone data has been simplified by
                            &plusmn;360 feet (100 meters) in order for the
                            browser to not crash.
                        </span>
                    )}
                </>
            );
            break;
        case "airport":
            questionSpecific = (
                <AirportPlayToggles
                    data={data as MatchingQuestion & { type: "airport" }}
                    questionKey={questionKey}
                />
            );
            break;
        case "same-train-line":
            questionSpecific = (
                <>
                    <SidebarMenuItem
                        className={`${MENU_ITEM_CLASSNAME} flex-col items-start gap-1.5`}
                    >
                        <Label className="font-semibold">
                            Line choices from {nearestTrainStationName}
                        </Label>
                        {trainLineOptionsLoading ? (
                            <div className="flex justify-center py-1 w-full">
                                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                            </div>
                        ) : trainLineChips.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5">
                                {trainLineChips.map((lineRef) => {
                                    const selected =
                                        (data.lineRef ?? "")
                                            .trim()
                                            .toUpperCase() ===
                                        lineRef.toUpperCase();
                                    return (
                                        <button
                                            key={lineRef}
                                            type="button"
                                            className={cn(
                                                "rounded-md border px-2 py-1 text-xs font-semibold",
                                                selected
                                                    ? "border-primary bg-primary/10 text-primary"
                                                    : "border-border bg-background text-foreground",
                                            )}
                                            onClick={() =>
                                                questionModified(
                                                    (data.lineRef = lineRef),
                                                )
                                            }
                                            disabled={!data.drag || $isLoading}
                                        >
                                            {lineRef}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : (
                            <p className="text-xs text-muted-foreground leading-tight">
                                No line list yet (Overpass offline or no GTFS
                                subway feed). Type a ref below (e.g. 7) or
                                install &quot;NYC Subway&quot; under transit.
                            </p>
                        )}
                    </SidebarMenuItem>
                    <SidebarMenuItem
                        className={`${MENU_ITEM_CLASSNAME} flex-col items-start gap-1.5`}
                    >
                        <Label className="font-semibold">
                            Exact line ref (optional)
                        </Label>
                        <Input
                            value={data.lineRef ?? ""}
                            placeholder="e.g. 7, A, N"
                            onChange={(event) =>
                                questionModified(
                                    (data.lineRef = event.target.value),
                                )
                            }
                            disabled={!data.drag || $isLoading}
                        />
                        <p className="text-xs text-muted-foreground leading-tight">
                            Set this to force exact line filtering. Leave blank
                            to use all lines connected to the selected station.
                        </p>
                    </SidebarMenuItem>
                    <span className="px-2 text-center text-orange-500">
                        Warning: The train line data is based on OpenStreetMap
                        and may have fewer train stations than expected. If you
                        are using this tool, ensure that the other players are
                        also using this tool.
                    </span>
                </>
            );
            break;
        case "custom-zone":
        case "custom-points":
            if (data.drag) {
                questionSpecific = (
                    <DrawingEnableNotice
                        subject={`the matching ${
                            data.type === "custom-zone" ? "zones" : "points"
                        }`}
                        questionKey={questionKey}
                        data={data}
                        presetTypeHint={data.type}
                        disabled={$isLoading}
                    />
                );
            }
    }

    return (
        <QuestionCard
            questionKey={questionKey}
            label={label}
            sub={sub}
            className={className}
            {...questionCardControls(data)}
        >
            <CustomInitChoiceDialog
                open={customDialogOpen}
                onOpenChange={setCustomDialogOpen}
                onChoice={async (choice) => {
                    if (!pendingCustomType) return;
                    await applyCustomType(pendingCustomType, choice);
                    questionModified();
                    setCustomDialogOpen(false);
                }}
            />
            <SidebarMenuItem className={MENU_ITEM_CLASSNAME}>
                <Select
                    trigger="Matching Type"
                    options={matchingTypeMenuOptions(data.type, $expertMode)}
                    groups={(() => {
                        const groups = groupedTypeOptions(
                            matchingQuestionSchema.options,
                            "type",
                            { disabled: !$displayHidingZones },
                        );
                        return $expertMode
                            ? expertGroups(groups, data.type)
                            : groups;
                    })()}
                    value={data.type}
                    onValueChange={async (value) => {
                        if (
                            value === "custom-zone" ||
                            value === "custom-points"
                        ) {
                            if ($customInitPref === "ask") {
                                setPendingCustomType(value);
                                setCustomDialogOpen(true);
                                return;
                            }
                            // Apply the remembered preference without asking.
                            await applyCustomType(
                                value,
                                $customInitPref === "prefill"
                                    ? "prefill"
                                    : "blank",
                            );
                            questionModified();
                            return;
                        }

                        if (
                            value === "same-latitude" ||
                            value === "same-longitude"
                        ) {
                            const withStep = data as { degreeStep?: 1 | 0.1 };
                            withStep.degreeStep = $expertMode
                                ? expertDegreeStep($gameSize)
                                : (withStep.degreeStep ?? 1);
                        }

                        if (value === "same-length-station") {
                            data.lengthComparison = "same";
                            data.same = true;
                        }

                        ensureZoneCategory();
                        questionModified((data.type = value));
                    }}
                    disabled={!data.drag || $isLoading}
                />
            </SidebarMenuItem>
            {questionSpecific}

            {data.type !== "custom-zone" &&
                data.type !== "rail-stops-in-zone" && (
                    <LatitudeLongitude
                        latitude={data.lat}
                        longitude={data.lng}
                        colorName={data.color}
                        onChange={applyLatLng(data)}
                        disabled={!data.drag || $isLoading}
                    />
                )}
            {data.type !== "pick-type" && (
                <ResultRow
                    className={cn(
                        data.type === "same-length-station" && "flex-col",
                    )}
                    labelClassName={cn(
                        data.type === "same-length-station" && "text-center",
                    )}
                >
                    {data.type === "same-length-station" ? (
                        <ToggleGroup
                            className="grow"
                            type="single"
                            // Legacy questions (saved before lengthComparison
                            // existed) carry only `same`; map same:false to
                            // "different" so they stay correct and selectable.
                            value={
                                data.lengthComparison ??
                                (data.same === false ? "different" : "same")
                            }
                            onValueChange={(
                                value:
                                    "shorter" | "same" | "longer" | "different",
                            ) => {
                                if (value === "shorter" || value === "longer") {
                                    questionModified(
                                        (data.lengthComparison = value),
                                    );
                                } else if (value === "same") {
                                    data.lengthComparison = "same";
                                    questionModified((data.same = true));
                                } else if (value === "different") {
                                    data.lengthComparison = "different";
                                    questionModified((data.same = false));
                                }
                            }}
                            disabled={!!$hiderMode || !data.drag || $isLoading}
                        >
                            <ToggleGroupItem value="shorter">
                                Shorter
                            </ToggleGroupItem>
                            <ToggleGroupItem value="same">Same</ToggleGroupItem>
                            <ToggleGroupItem value="longer">
                                Longer
                            </ToggleGroupItem>
                            <ToggleGroupItem value="different">
                                Different
                            </ToggleGroupItem>
                        </ToggleGroup>
                    ) : data.type === "rail-stops-in-zone" ? (
                        <ToggleGroup
                            className="grow"
                            type="single"
                            value={data.same ? "none" : "some"}
                            onValueChange={(value) => {
                                if (value === "none") {
                                    questionModified((data.same = true));
                                } else if (value === "some") {
                                    questionModified((data.same = false));
                                }
                            }}
                            disabled={!!$hiderMode || !data.drag || $isLoading}
                        >
                            <ToggleGroupItem value="none">None</ToggleGroupItem>
                            <ToggleGroupItem value="some">Some</ToggleGroupItem>
                        </ToggleGroup>
                    ) : (
                        <ToggleGroup
                            className="grow"
                            type="single"
                            value={data.same ? "same" : "different"}
                            onValueChange={(value) => {
                                if (value === "same") {
                                    questionModified((data.same = true));
                                } else if (value === "different") {
                                    questionModified((data.same = false));
                                }
                            }}
                            disabled={!!$hiderMode || !data.drag || $isLoading}
                        >
                            <ToggleGroupItem value="different">
                                Different
                            </ToggleGroupItem>
                            <ToggleGroupItem value="same">Same</ToggleGroupItem>
                        </ToggleGroup>
                    )}
                </ResultRow>
            )}
        </QuestionCard>
    );
};
