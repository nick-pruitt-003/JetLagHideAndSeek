import { describe, expect, it } from "vitest";

import type { StationPlace } from "@/maps/api";
import {
    communityDistricts,
    findCommunityDistrictAtPoint,
} from "@/maps/api/community-districts";
import {
    applyQuestionFilters,
    buildCirclesFromPlaces,
} from "@/maps/geo-utils/zonePipeline";
import type { Question } from "@/maps/schema";

const at = async (lng: number, lat: number) =>
    (await findCommunityDistrictAtPoint(lat, lng))?.properties ?? null;

describe("community district lookup", () => {
    it("bundles all 59 districts plus the parks and airports in none", async () => {
        const all = (await communityDistricts()).features;
        expect(all.filter((f) => f.properties.district)).toHaveLength(59);
        expect(all).toHaveLength(71);
    });

    it("finds the district at a point", async () => {
        expect((await at(-73.98, 40.672))?.code).toBe(306); // Park Slope
        expect((await at(-74.01, 40.677))?.code).toBe(306); // Red Hook
        expect((await at(-73.9835, 40.7725))?.name).toBe(
            "Manhattan Community District 7",
        ); // Lincoln Center
    });

    it("treats a big park as its own zone, and outside NYC as none", async () => {
        expect(await at(-73.9665, 40.7812)).toMatchObject({
            code: 164,
            name: "Central Park",
            district: false,
        });
        expect(await at(-74.03, 40.72)).toBeNull(); // Jersey City
    });

    it("snaps a pin on a pier or just offshore to the nearest district", async () => {
        // In the East River off Brooklyn Heights, about 110 m from the shore.
        expect((await at(-74.004, 40.6955))?.code).toBe(302);
        // Mid-harbor, far from any shore: still nothing.
        expect(await at(-74.04, 40.66)).toBeNull();
    });
});

describe("Same community district question", () => {
    const place = (id: string, lng: number, lat: number) =>
        ({
            type: "Feature",
            geometry: { type: "Point", coordinates: [lng, lat] },
            properties: { id, name: id },
        }) as StationPlace;
    const circles = buildCirclesFromPlaces(
        [
            place("park-slope", -73.98, 40.672), // Brooklyn CD 6
            place("carroll-gardens", -73.995, 40.68), // Brooklyn CD 6
            place("times-sq", -73.9855, 40.758), // Manhattan CD 5
        ],
        { radius: 0.1, units: "miles" },
    );
    const run = (same: boolean) =>
        applyQuestionFilters({
            circles,
            questions: [
                {
                    id: "matching",
                    key: 1,
                    data: {
                        type: "same-community-district",
                        lat: 40.671,
                        lng: -73.985,
                        same,
                        drag: false,
                        color: "black",
                        collapsed: false,
                    },
                },
            ] as unknown as Question[],
            measuringPoiCache: new Map(),
            matchingFacilityCache: new Map(),
            matchingZoneKey: "fixture-cd",
            hidingRadius: 0.1,
            useCustomStations: false,
            includeDefaultStations: true,
            planningModeEnabled: false,
        }).then((out) => out.map((c) => c.properties.properties.id).sort());

    it("keeps stations in the seeker's district for Same", async () => {
        expect(await run(true)).toEqual(["carroll-gardens", "park-slope"]);
    });

    it("keeps the others for Different", async () => {
        expect(await run(false)).toEqual(["times-sq"]);
    });
});
