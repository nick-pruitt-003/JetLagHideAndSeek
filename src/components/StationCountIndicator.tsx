/**
 * Persistent map overlay showing how many stations a hider could still be at
 * inside the current playable territory.
 *
 * The count comes from {@link trainStations} — the same Overpass-derived set
 * that draws the hiding-zone circles on the map, i.e. *every* qualifying
 * station, since a team may hide at any subway station rather than only the
 * major ones. Until zones have been computed there is nothing live to count,
 * so the panel falls back to a bundled regional rail list and says so.
 *
 * Covers: NYC Subway, MTA LIRR, MTA Metro-North, NJ Transit (rail + light
 * rail), SEPTA, Amtrak, and Hartford Line — useful for NJ/NY/CT/PA games.
 */

import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";
import { useEffect, useMemo, useState } from "react";

import { METRO_AREA_RAIL_STATIONS } from "@/data/metro-area-rail-stations";
import { NYC_MAJOR_SUBWAY_STATIONS } from "@/data/nyc-subway-major-stations";
import { useIsMobile } from "@/hooks/use-mobile";
import {
    playableTerritoryUnion,
    questions,
    reachabilityResult,
    stationCountBaseline,
    trainStations,
} from "@/lib/context";
import { countByOperator } from "@/lib/station-grouping";
import { cn } from "@/lib/utils";

// Bundled fallback, used only before any hiding zones have been computed.
// Each entry just needs { lat, lng } for the point-in-polygon check.
const FALLBACK_STATIONS = [
    ...NYC_MAJOR_SUBWAY_STATIONS.map((s) => ({
        lat: s.lat,
        lng: s.lng,
        system: "Subway" as const,
    })),
    ...METRO_AREA_RAIL_STATIONS.map((s) => ({
        lat: s.lat,
        lng: s.lng,
        system: s.system,
    })),
];

const FALLBACK_TOTAL = FALLBACK_STATIONS.length;

// Display-friendly label for each bundled system key. The subway entry is the
// curated "major stations" list (the one the random-start draw uses), which is
// a fraction of the ~470-station system — qualify it so the fallback number
// isn't read as "every subway station".
const SYSTEM_LABEL: Record<string, string> = {
    Subway: "NYC Subway (major only)",
    LIRR: "LIRR",
    MNR: "Metro-North",
    NJT: "NJ Transit",
    NJLR: "NJ Light Rail",
    SEPTA: "SEPTA",
    Amtrak: "Amtrak",
    HartfordLine: "Hartford Line",
};

export const StationCountIndicator = () => {
    const $territory = useStore(playableTerritoryUnion);
    const $trainStations = useStore(trainStations);
    const $baseline = useStore(stationCountBaseline);
    const $questions = useStore(questions);
    const $reachability = useStore(reachabilityResult);
    // On a phone the full panel was ~220px tall and sat on top of the Share
    // and Tutorial buttons. Show just the count there; tap for the breakdown.
    const isMobile = useIsMobile();
    const [expanded, setExpanded] = useState(false);
    const showDetails = !isMobile || expanded;

    const liveCount = $trainStations.length;
    const hasLiveStations = liveCount > 0;

    // Remember the largest field this game has had so the gauge has an honest
    // denominator. Before anything has narrowed the field, that is simply the
    // current count: a bigger remembered one belongs to a previous area.
    const untouched = $questions.length === 0 && !$reachability;
    useEffect(() => {
        if (!hasLiveStations) return;
        if ($baseline === null || liveCount > $baseline || untouched) {
            stationCountBaseline.set(liveCount);
        }
    }, [hasLiveStations, liveCount, $baseline, untouched]);

    const fallback = useMemo(() => {
        if (hasLiveStations) return null;

        const bySystem: Record<string, number> = {};
        if (!$territory) {
            for (const s of FALLBACK_STATIONS) {
                bySystem[s.system] = (bySystem[s.system] ?? 0) + 1;
            }
            return {
                activeCount: FALLBACK_TOTAL,
                total: FALLBACK_TOTAL,
                bySystem,
            };
        }

        let activeCount = 0;
        for (const s of FALLBACK_STATIONS) {
            if (
                turf.booleanPointInPolygon(
                    turf.point([s.lng, s.lat]),
                    $territory,
                )
            ) {
                activeCount++;
                bySystem[s.system] = (bySystem[s.system] ?? 0) + 1;
            }
        }
        return { activeCount, total: FALLBACK_TOTAL, bySystem };
    }, [$territory, hasLiveStations]);

    const byOperator = useMemo(
        () => (hasLiveStations ? countByOperator($trainStations) : {}),
        [$trainStations, hasLiveStations],
    );

    const activeCount = hasLiveStations
        ? liveCount
        : (fallback?.activeCount ?? 0);
    const total = hasLiveStations
        ? Math.max($baseline ?? liveCount, liveCount)
        : (fallback?.total ?? 0);
    const breakdown = hasLiveStations ? byOperator : (fallback?.bySystem ?? {});

    const pct = total > 0 ? activeCount / total : 0;
    const eliminated = Math.max(total - activeCount, 0);

    const countColor =
        pct > 0.5
            ? "text-emerald-400"
            : pct > 0.2
              ? "text-yellow-400"
              : "text-red-400";

    const barColor =
        pct > 0.5
            ? "bg-emerald-500"
            : pct > 0.2
              ? "bg-yellow-500"
              : "bg-red-500";

    // Only show rows that still have stations remaining, largest first. More
    // than five networks would crowd the panel, so the tail is summed into one
    // row — otherwise the breakdown silently fails to add up to the headline.
    const allRows = Object.entries(breakdown)
        .filter(([, n]) => n > 0)
        .sort(([, a], [, b]) => b - a);
    const rows = allRows.slice(0, 5);
    const otherCount = allRows.slice(5).reduce((total, [, n]) => total + n, 0);

    // On mobile the panel is a native <button>, which may only hold phrasing
    // content — hence spans (with `block`/`flex`) rather than divs inside.
    const Panel = isMobile ? "button" : "div";

    return (
        <Panel
            {...(isMobile && {
                type: "button" as const,
                onClick: () => setExpanded((open) => !open),
                "aria-expanded": expanded,
                "aria-label": `${activeCount} of ${total} stations remaining. ${expanded ? "Hide" : "Show"} breakdown`,
            })}
            className={cn(
                "block rounded-xl bg-black/80 px-3 py-2 text-left shadow-lg backdrop-blur-sm select-none",
                // The wrapper ignores pointer events so the map stays
                // draggable around the panel; only the tappable version opts
                // back in.
                isMobile
                    ? "pointer-events-auto min-w-[168px]"
                    : "min-w-[200px]",
            )}
        >
            {/* Header */}
            <span className="flex items-baseline justify-between gap-3 mb-1">
                <span className="text-xs font-medium text-white/60 tracking-wide uppercase whitespace-nowrap">
                    {hasLiveStations ? "Hiding stations" : "Rail + Subway"}
                </span>
                <span className="text-xs text-white/50 whitespace-nowrap">
                    −{eliminated.toLocaleString()}
                    {isMobile ? "" : " eliminated"}
                </span>
            </span>

            {/* Big count */}
            <span className="flex items-baseline gap-1.5">
                <span
                    className={cn(
                        "text-2xl font-bold tabular-nums leading-none",
                        countColor,
                    )}
                >
                    {activeCount.toLocaleString()}
                </span>
                <span className="text-sm text-white/60">
                    / {total.toLocaleString()} stations
                </span>
            </span>

            {/* Progress bar */}
            <span className="mt-2 block h-1.5 w-full rounded-full bg-white/10">
                <span
                    className={cn(
                        "block h-full rounded-full transition-all duration-500",
                        barColor,
                    )}
                    style={{
                        width:
                            activeCount === 0
                                ? "0%"
                                : `${Math.max(pct * 100, 1)}%`,
                    }}
                />
            </span>

            {showDetails && !hasLiveStations && (
                <span className="mt-2 block border-t border-white/10 pt-1.5 text-[11px] text-white/60">
                    Reference list — open hiding zones for the live count
                </span>
            )}

            {/* Per-operator (live) or per-system (fallback) breakdown */}
            {showDetails && (rows.length > 0 || otherCount > 0) && (
                <span className="mt-2 block space-y-0.5 border-t border-white/10 pt-1.5">
                    {rows.map(([key, n]) => (
                        <span
                            key={key}
                            className="flex justify-between gap-3 text-[11px] text-white/50"
                        >
                            <span className="truncate">
                                {/* SYSTEM_LABEL describes the bundled list —
                                    its "Subway" entry is the curated
                                    major-stations set. Live keys are OSM
                                    network tags and must not borrow those
                                    labels, or an untagged-subway group would
                                    be captioned "(major only)" when it is
                                    nothing of the sort. */}
                                {hasLiveStations
                                    ? key
                                    : (SYSTEM_LABEL[key] ?? key)}
                            </span>
                            <span className="tabular-nums shrink-0">{n}</span>
                        </span>
                    ))}
                    {otherCount > 0 && (
                        <span className="flex justify-between gap-3 text-[11px] text-white/50">
                            <span className="truncate">
                                Other networks ({allRows.length - rows.length})
                            </span>
                            <span className="tabular-nums shrink-0">
                                {otherCount}
                            </span>
                        </span>
                    )}
                </span>
            )}
        </Panel>
    );
};
