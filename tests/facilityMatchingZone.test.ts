import * as turf from "@turf/turf";
import type { Feature, MultiPolygon, Polygon } from "geojson";
import { describe, expect, it } from "vitest";

import type { StationCircle } from "@/maps/api/types";
import { geoSpatialVoronoi } from "@/maps/geo-utils/voronoi";
import { stationCircleMatchesResolvedRegion } from "@/maps/geo-utils/zonePipeline";

// Two cinemas 2 miles apart on an east-west line; the cells meet at the
// midpoint. The seeker is next to the west cinema.
const west = turf.point([-74.0, 40.7], { name: "West Cinema" });
const east = turf.point(
    turf.getCoord(turf.destination(west, 2, 90, { units: "miles" })),
    { name: "East Cinema" },
);
const cells = geoSpatialVoronoi(turf.featureCollection([west, east]));
const seekerCell = cells.features.find((c) =>
    turf.booleanPointInPolygon(turf.getCoord(west), c),
) as Feature<Polygon | MultiPolygon>;

/** A half-mile hiding zone centred `milesEast` of the west cinema. */
const zone = (milesEast: number): StationCircle => {
    const centre = turf.destination(west, milesEast, 90, { units: "miles" });
    return turf.circle(centre, 0.5, {
        units: "miles",
        properties: centre,
    }) as unknown as StationCircle;
};

describe("nearest-facility matching uses the whole hiding zone", () => {
    it("keeps a station just over the line when part of its zone is in the seeker's cell", () => {
        // Station 1.2 mi east: its own point is nearer the east cinema, but
        // its zone reaches back to 0.7 mi, inside the west cinema's cell.
        const straddling = zone(1.2);
        expect(
            turf.booleanPointInPolygon(
                turf.getCoord(straddling.properties as never),
                seekerCell,
            ),
        ).toBe(false);
        expect(
            stationCircleMatchesResolvedRegion(straddling, seekerCell, true),
        ).toBe(true);
        // …and "Different" keeps it too, since part of it is outside.
        expect(
            stationCircleMatchesResolvedRegion(straddling, seekerCell, false),
        ).toBe(true);
    });

    it("drops a zone wholly in the other cell for Same", () => {
        expect(
            stationCircleMatchesResolvedRegion(zone(1.8), seekerCell, true),
        ).toBe(false);
    });

    it("drops a zone wholly in the seeker's cell for Different", () => {
        expect(
            stationCircleMatchesResolvedRegion(zone(0.2), seekerCell, false),
        ).toBe(false);
        expect(
            stationCircleMatchesResolvedRegion(zone(0.2), seekerCell, true),
        ).toBe(true);
    });
});
