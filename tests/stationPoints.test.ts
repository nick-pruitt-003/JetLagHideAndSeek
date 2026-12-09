import { describe, expect, it } from "vitest";

import { asStationPoints } from "@/maps/geo-utils/stationPoints";

describe("asStationPoints", () => {
    it("uses a way's centre when its own nodes made it a line", () => {
        // Genoa's "Porto Passeggeri" ferry terminal: the way comes with its
        // centre, and two of its nodes match the query too.
        const places = asStationPoints({
            elements: [
                {
                    type: "way",
                    id: 148700345,
                    center: { lat: 44.4106717, lon: 8.9133322 },
                    nodes: [1, 2],
                    tags: {
                        amenity: "ferry_terminal",
                        name: "Porto Passeggeri",
                    },
                },
                {
                    type: "node",
                    id: 1,
                    lat: 44.4136,
                    lon: 8.9159,
                    tags: { public_transport: "platform", platform: "ferry" },
                },
                { type: "node", id: 2, lat: 44.4128, lon: 8.9132 },
                {
                    type: "node",
                    id: 3,
                    lat: 40.674,
                    lon: 14.7268,
                    tags: { railway: "halt", name: "Vietri sul Mare-Amalfi" },
                },
            ],
        });
        expect(places.every((p) => p.geometry.type === "Point")).toBe(true);
        const terminal = places.find(
            (p) => p.properties.name === "Porto Passeggeri",
        );
        expect(terminal?.geometry.coordinates).toEqual([8.9133322, 44.4106717]);
        expect(
            places.some((p) => p.properties.name === "Vietri sul Mare-Amalfi"),
        ).toBe(true);
    });
});
