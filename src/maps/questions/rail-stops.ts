/**
 * "Every Rail Stop In Your Zone (Apart From Your Station)" [Expert rule book
 * p.28]: a photo question the map can still answer. The hider sends a photo
 * of every other rail stop in their zone, so "None" (no photos) keeps only
 * stations with no other stop in their zone, and "Some" keeps the rest.
 * Any rail counts — metro, tram, funicular — even stops that aren't legal
 * hiding stations.
 */
import * as turf from "@turf/turf";
import type { Feature, FeatureCollection, Point, Polygon } from "geojson";

import { stationNameMatchKey } from "@/lib/transit/osm-gtfs-match";

/** OSM rail stops: stations (incl. metro, funicular), halts, tram stops. */
export const RAIL_STOP_FILTER = '["railway"~"^(station|halt|tram_stop)$"]';

/** A stop this close to the hiding station is part of it (its platforms). */
export const OWN_STATION_METERS = 150;

const nameOf = (f: Feature | null | undefined) => {
    const p = (f?.properties ?? {}) as Record<string, unknown>;
    const name = p.name ?? p["name:en"] ?? (p.properties as any)?.name;
    // Bracketed notes ("Termini (MA-MB-FS)") name lines, not stations.
    return typeof name === "string"
        ? stationNameMatchKey(name.replace(/\([^)]*\)/g, " "))
        : "";
};

/**
 * Same station by name: equal, or one name's words all in the other, so
 * the metro's "Termini" and a tram stop "Termini (MA-MB-FS)" count as part
 * of "Roma Termini".
 */
const sameStationName = (a: string, b: string) => {
    if (!a || !b) return false;
    if (a === b) return true;
    const wa = a.split(" ");
    const wb = new Set(b.split(" "));
    const shorter = wa.length <= wb.size ? wa : [...wb];
    const longer = wa.length <= wb.size ? wb : new Set(wa);
    return shorter.every((w) => longer.has(w));
};

/**
 * Whether any rail stop other than the station itself lies in its zone.
 * `zone` is the hiding-zone disk; `station` its centre with the station's
 * name in `properties`.
 */
export function hasOtherRailStop(
    zone: Feature<Polygon>,
    station: Feature<Point>,
    stops: FeatureCollection<Point>,
): boolean {
    const ownName = nameOf(station);
    const [sx, sy] = station.geometry.coordinates;
    for (const stop of stops.features) {
        if (!stop.geometry) continue;
        if (!turf.booleanPointInPolygon(stop, zone)) continue;
        const [x, y] = stop.geometry.coordinates;
        const meters = turf.distance([sx, sy], [x, y], { units: "meters" });
        if (meters <= OWN_STATION_METERS) continue;
        const name = nameOf(stop);
        if (sameStationName(ownName, name)) continue;
        return true;
    }
    return false;
}

/** Keep the zones that match the answer: None (`same`) or Some. */
export const railStopsKeep = (hasOther: boolean, none: boolean) =>
    none ? !hasOther : hasOther;
