import * as turf from "@turf/turf";
import type { FeatureCollection } from "geojson";

import type { StationPlace } from "@/maps/api";
import osmtogeojson from "@/maps/api/osm-to-geojson";

/**
 * Overpass station results as points. A way usually arrives as just its
 * `center`, but when some of its own nodes match too (Genoa's ferry
 * terminal way and its platform nodes), osmtogeojson builds a partial line
 * instead, which the point-only station code can't take. Use the way's
 * centre then.
 */
export function asStationPoints(data: { elements?: any[] }): StationPlace[] {
    const centers = new Map<string, [number, number]>();
    for (const el of data.elements ?? []) {
        if (el?.center) {
            centers.set(`${el.type}/${el.id}`, [el.center.lon, el.center.lat]);
        }
    }
    return (osmtogeojson(data) as FeatureCollection).features.flatMap((f) => {
        if (!f.geometry) return [];
        if (f.geometry.type === "Point") return [f as StationPlace];
        const at =
            centers.get(String(f.id)) ??
            (turf.centroid(f as any).geometry.coordinates as [number, number]);
        return [
            { ...f, geometry: { type: "Point", coordinates: at } },
        ] as unknown as StationPlace[];
    });
}
