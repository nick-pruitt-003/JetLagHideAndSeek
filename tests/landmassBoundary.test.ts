import * as turf from "@turf/turf";
import type { Feature, MultiPolygon, Point, Polygon } from "geojson";
import { describe, expect, it } from "vitest";

import {
    deriveLandmassComponents,
    landmassSeparatorElements,
    pickLandmassForPoint,
} from "@/maps/api/overpass";

type PolyFeature = Feature<Polygon | MultiPolygon>;

describe("deriveLandmassComponents", () => {
    it("splits connected territory into distinct landmasses by water polygons", () => {
        const territory = turf.polygon([
            [
                [-74.03, 40.67],
                [-73.84, 40.67],
                [-73.84, 40.9],
                [-74.03, 40.9],
                [-74.03, 40.67],
            ],
        ]) as PolyFeature;

        // Two north/south water channels, making three land components
        // (west/mainland-ish, center/manhattan-ish, east/roosevelt-ish).
        const westChannel = turf.polygon([
            [
                [-73.99, 40.67],
                [-73.975, 40.67],
                [-73.975, 40.9],
                [-73.99, 40.9],
                [-73.99, 40.67],
            ],
        ]) as PolyFeature;
        const eastChannel = turf.polygon([
            [
                [-73.955, 40.67],
                [-73.945, 40.67],
                [-73.945, 40.9],
                [-73.955, 40.9],
                [-73.955, 40.67],
            ],
        ]) as PolyFeature;

        const parts = deriveLandmassComponents(territory, [
            westChannel,
            eastChannel,
        ]);

        expect(parts.length).toBe(3);

        const ptMainland = turf.point([-74.01, 40.78]);
        const ptManhattan = turf.point([-73.968, 40.78]);
        const ptRoosevelt = turf.point([-73.94, 40.78]);

        const containingIdx = (pt: Feature<Point>) =>
            parts.findIndex((p) => turf.booleanPointInPolygon(pt, p));

        const iMain = containingIdx(ptMainland);
        const iMan = containingIdx(ptManhattan);
        const iRoo = containingIdx(ptRoosevelt);

        expect(iMain).toBeGreaterThanOrEqual(0);
        expect(iMan).toBeGreaterThanOrEqual(0);
        expect(iRoo).toBeGreaterThanOrEqual(0);
        expect(new Set([iMain, iMan, iRoo]).size).toBe(3);
    });

    it("also splits landmasses when separators are water lines (not polygons)", () => {
        const territory = turf.polygon([
            [
                [-74.03, 40.67],
                [-73.84, 40.67],
                [-73.84, 40.9],
                [-74.03, 40.9],
                [-74.03, 40.67],
            ],
        ]) as PolyFeature;

        const westChannelLine = turf.lineString([
            [-73.982, 40.67],
            [-73.982, 40.9],
        ]);
        const eastChannelLine = turf.lineString([
            [-73.95, 40.67],
            [-73.95, 40.9],
        ]);

        const parts = deriveLandmassComponents(
            territory,
            [],
            [westChannelLine as any, eastChannelLine as any],
        );
        expect(parts.length).toBe(3);
    });
});

describe("landmassSeparatorElements", () => {
    it("drops underground waterways and streams, keeping real rivers", () => {
        const kept = landmassSeparatorElements([
            {
                type: "way",
                id: 1,
                tags: { waterway: "river", name: "East River" },
            },
            {
                type: "way",
                id: 2,
                tags: { waterway: "canal", name: "Gowanus Canal" },
            },
            {
                type: "way",
                id: 3,
                tags: {
                    waterway: "canal",
                    name: "Gowanus Canal Flushing Tunnel",
                    tunnel: "flooded",
                    layer: "-3",
                },
            },
            {
                type: "way",
                id: 4,
                tags: { waterway: "stream", tunnel: "culvert" },
            },
            { type: "way", id: 5, tags: { waterway: "river", layer: "-1" } },
            {
                type: "way",
                id: 6,
                tags: { waterway: "stream", name: "Kissena Creek" },
            },
            {
                type: "relation",
                id: 7,
                tags: { type: "multipolygon", natural: "water" },
            },
            {
                type: "way",
                id: 8,
                tags: { waterway: "river", tunnel: "no", name: "Open" },
            },
            { type: "node", id: 9 },
        ]);
        expect(kept.map((e) => e.id)).toEqual([1, 2, 7, 8, 9]);
    });

    it("removes a tunnel from its waterway relation but keeps the relation's other members", () => {
        const kept = landmassSeparatorElements([
            {
                type: "way",
                id: 3,
                tags: { waterway: "canal", tunnel: "flooded", layer: "-3" },
            },
            {
                type: "relation",
                id: 10,
                tags: {
                    type: "waterway",
                    waterway: "canal",
                    name: "Flushing Tunnel",
                },
                members: [{ type: "way", ref: 3 }],
            },
            {
                type: "relation",
                id: 11,
                tags: {
                    type: "waterway",
                    waterway: "tidal_channel",
                    name: "Harlem River",
                },
                // 20 is only returned through the relation, never on its own.
                members: [
                    { type: "way", ref: 20 },
                    { type: "way", ref: 3 },
                ],
            },
        ]);
        expect(kept.map((e) => e.id)).toEqual([11]);
        expect(kept[0]!.members).toEqual([{ type: "way", ref: 20 }]);
    });
});

describe("pickLandmassForPoint", () => {
    const west = turf.polygon([
        [
            [-74.0, 40.7],
            [-73.99, 40.7],
            [-73.99, 40.8],
            [-74.0, 40.8],
            [-74.0, 40.7],
        ],
    ]) as PolyFeature;
    const bigEast = turf.polygon([
        [
            [-73.98, 40.6],
            [-73.7, 40.6],
            [-73.7, 40.8],
            [-73.98, 40.8],
            [-73.98, 40.6],
        ],
    ]) as PolyFeature;

    it("returns the piece containing the pin", () => {
        expect(pickLandmassForPoint([west, bigEast], 40.75, -73.995)).toBe(
            west,
        );
    });

    it("returns the nearest piece, not the largest, when the pin is in water", () => {
        // Just west of the small piece, in the water outside both.
        expect(pickLandmassForPoint([west, bigEast], 40.75, -74.001)).toBe(
            west,
        );
        // In the channel, nearer the small piece.
        expect(pickLandmassForPoint([west, bigEast], 40.75, -73.988)).toBe(
            west,
        );
    });
});
