import * as turf from "@turf/turf";
import type { FeatureCollection, MultiPolygon, Polygon } from "geojson";

import type { StationPlace } from "@/maps/api";

/**
 * Stations inside the game area, nearest its center first. "Center" is the
 * area's center of mass, so a long or lopsided map isn't skewed by one far
 * corner the way a bounding-box center would be.
 */
export function stationsByCenter(
    area: FeatureCollection<Polygon | MultiPolygon>,
    places: StationPlace[],
): { place: StationPlace; miles: number }[] {
    const center = turf.centerOfMass(area);
    return places
        .filter((place) =>
            area.features.some((f) => turf.booleanPointInPolygon(place, f)),
        )
        .map((place) => ({
            place,
            miles: turf.distance(center, place, { units: "miles" }),
        }))
        .sort((a, b) => a.miles - b.miles);
}
