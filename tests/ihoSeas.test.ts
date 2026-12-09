import * as turf from "@turf/turf";
import { describe, expect, it } from "vitest";

import { findSeaRegionAtPoint } from "@/maps/api/iho-seas";

// The precomputed Europe map, checked against places whose nearest sea is clear.
const places: [string, number, number, string][] = [
    ["Genoa", 44.4056, 8.9463, "Ligurian Sea"],
    ["Rome", 41.9028, 12.4964, "Tyrrhenian Sea"],
    ["Naples", 40.8518, 14.2681, "Tyrrhenian Sea"],
    ["Venice", 45.4408, 12.3155, "Adriatic Sea"],
    ["Bari", 41.1171, 16.8719, "Adriatic Sea"],
    ["Taranto", 40.4644, 17.247, "Ionian Sea"],
    ["Milan (inland)", 45.4642, 9.19, "Ligurian Sea"],
    ["Bologna (inland)", 44.4949, 11.3426, "Adriatic Sea"],
];

describe("Major External Body of Water", () => {
    it.each(places)(
        "%s is nearest the expected sea",
        async (_, lat, lng, sea) => {
            expect(
                (await findSeaRegionAtPoint(lat, lng))?.properties.name,
            ).toBe(sea);
        },
    );

    it("gives the whole catchment, not just the pin", async () => {
        const rome = await findSeaRegionAtPoint(41.9028, 12.4964);
        const inside = (lat: number, lng: number) =>
            turf.booleanPointInPolygon([lng, lat], rome!);
        expect(inside(40.8518, 14.2681)).toBe(true); // Naples
        expect(inside(41.1171, 16.8719)).toBe(false); // Bari
        expect(inside(44.4056, 8.9463)).toBe(false); // Genoa
    });

    it("says nothing outside Europe", async () => {
        expect(await findSeaRegionAtPoint(40.7128, -74.006)).toBeNull(); // New York
    });
});
