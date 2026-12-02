import * as turf from "@turf/turf";
import type { FeatureCollection, MultiPolygon, Polygon } from "geojson";

import type { StationPlace } from "@/maps/api";
import { safeUnion } from "@/maps/geo-utils/operators";

/**
 * Area-weighted center of the actual shapes: overlaps counted once, holes
 * subtracted. (Given a whole
 * collection, `turf.centerOfMass` uses its convex hull instead, which drifts
 * toward land that isn't in the game.)
 */
function areaCenter(
    area: FeatureCollection<Polygon | MultiPolygon>,
): [number, number] | null {
    if (area.features.length === 0) return null;
    let total = 0;
    let lng = 0;
    let lat = 0;
    for (const { geometry } of turf.flatten(safeUnion(area)).features) {
        (geometry as Polygon).coordinates.forEach((ring, i) => {
            const shape = turf.polygon([ring]);
            const weight = turf.area(shape) * (i === 0 ? 1 : -1);
            const [x, y] = turf.centerOfMass(shape).geometry.coordinates;
            total += weight;
            lng += x * weight;
            lat += y * weight;
        });
    }
    return total > 0 ? [lng / total, lat / total] : null;
}

/** Stations inside the game area, nearest its center first. */
export function stationsByCenter(
    area: FeatureCollection<Polygon | MultiPolygon>,
    places: StationPlace[],
): { place: StationPlace; miles: number }[] {
    const center = areaCenter(area);
    if (!center) return [];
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
