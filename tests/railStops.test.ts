import * as turf from "@turf/turf";
import type { Feature, Point } from "geojson";
import { describe, expect, it, vi } from "vitest";

import type { StationPlace } from "@/maps/api";
import {
    applyQuestionFilters,
    buildCirclesFromPlaces,
} from "@/maps/geo-utils/zonePipeline";
import { hasOtherRailStop } from "@/maps/questions/rail-stops";
import type { Question } from "@/maps/schema";

// Along 41.9°N (Rome). Quarter-mile hiding zones.
const mile = 1 / (69.17 * Math.cos((41.9 * Math.PI) / 180));
const at = (miles: number) => 12.5 + miles * mile;
const place = (id: string, x: number, name = id) =>
    ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [x, 41.9] },
        properties: { id, name },
    }) as StationPlace;
const stop = (x: number, name: string) =>
    turf.point([x, 41.9], { name }) as Feature<Point>;

// Stations: "alone" has only its own platforms nearby; "busy" has a tram
// stop 0.2 mi away; "named" has a same-named stop just outside 150 m.
const stops = turf.featureCollection([
    stop(at(0.02), "Alone"), // its own platform
    stop(at(5.2), "Via Nazionale"), // tram stop in busy's zone
    stop(at(10.12), "Named"), // same name, ~190 m away: still its own
    stop(at(20), "Far Away"),
    // Roma Termini's metro and tram stops are part of it; Farini is not.
    stop(at(30.2), "Termini"),
    stop(at(30.15), "Termini (MA-MB-FS)"),
]);

describe("Every Rail Stop In Your Zone", () => {
    const circles = buildCirclesFromPlaces(
        [
            place("alone", at(0), "Alone"),
            place("busy", at(5), "Busy"),
            place("named", at(10), "Named"),
        ],
        { radius: 0.25, units: "miles" },
    );

    it("spots another rail stop in a zone, ignoring the station's own", () => {
        const has = (i: number) =>
            hasOtherRailStop(
                circles[i] as any,
                circles[i]!.properties as any,
                stops,
            );
        expect(has(0)).toBe(false);
        expect(has(1)).toBe(true);
        expect(has(2)).toBe(false);
    });

    it("counts a metro or tram stop sharing the station's name as its own", () => {
        const [termini] = buildCirclesFromPlaces(
            [place("termini", at(30), "Roma Termini")],
            { radius: 0.25, units: "miles" },
        );
        const check = (extra: Feature<Point>[]) =>
            hasOtherRailStop(
                termini as any,
                termini!.properties as any,
                turf.featureCollection([...stops.features, ...extra]),
            );
        expect(check([])).toBe(false);
        expect(check([stop(at(30.2), "Farini")])).toBe(true);
    });

    const data = {
        type: "rail-stops-in-zone" as const,
        lat: 41.9,
        lng: 12.5,
        same: true,
        drag: false,
        color: "black",
        collapsed: false,
    };
    // In a game, the other stops are the other hiding zones.
    const zones = buildCirclesFromPlaces(
        [
            place("alone", at(0), "Alone"),
            place("busy", at(5), "Busy"),
            place("nazionale", at(5.2), "Via Nazionale"),
            place("named", at(10), "Named"),
            place("named-platform", at(10.12), "Named"),
            place("far", at(20), "Far Away"),
        ],
        { radius: 0.25, units: "miles" },
    );
    const run = (none: boolean) =>
        applyQuestionFilters({
            circles: zones,
            questions: [
                { id: "matching", key: 1, data: { ...data, same: none } },
            ] as unknown as Question[],
            measuringPoiCache: new Map(),
            matchingFacilityCache: new Map(),
            matchingZoneKey: "fixture-rail-stops",
            hidingRadius: 0.25,
            useCustomStations: false,
            includeDefaultStations: true,
            planningModeEnabled: false,
        }).then((out) => out.map((c) => c.properties.properties.id).sort());

    it("None keeps only zones with no other hiding zone inside", async () => {
        expect(await run(true)).toEqual([
            "alone",
            "far",
            "named",
            "named-platform",
        ]);
    });

    it("Some keeps the others", async () => {
        expect(await run(false)).toEqual(["busy", "nazionale"]);
    });

    it("needs no map data beyond the hiding zones", async () => {
        const fetch = vi.fn(async () => new Response("{}"));
        vi.stubGlobal("fetch", fetch);
        try {
            await run(true);
            expect(fetch).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
