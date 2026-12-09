/**
 * "Major External Body of Water" [Expert rule book p.39]: the IHO sea area
 * nearest you, by nearest coastline. Only seas count, so rivers and lakes
 * never clutter the answer.
 *
 * The split is precomputed by scripts/build-nearest-sea.py from IHO Sea
 * Areas v3 (Marine Regions, marineregions.org, CC BY 4.0): one region per
 * sea, holding every point whose nearest coast is that sea's. It covers
 * Europe only for now, and loads only when a question uses it.
 */
import * as turf from "@turf/turf";
import type {
    Feature,
    FeatureCollection,
    MultiPolygon,
    Polygon,
} from "geojson";

export type SeaRegion = Feature<Polygon | MultiPolygon, { name: string }>;
export type SeaRegions = FeatureCollection<
    Polygon | MultiPolygon,
    { name: string }
> & { bbox: [number, number, number, number] };

let loaded: Promise<SeaRegions> | null = null;

export const nearestSeaRegions = () =>
    (loaded ??= import("@/data/europe-nearest-sea.json")
        .then((m) => (m.default ?? m) as unknown as SeaRegions)
        .catch((error) => {
            // Let a later question retry, e.g. after a dropped connection.
            loaded = null;
            throw error;
        }));

/** The region of the sea nearest this point, or null outside coverage. */
export async function findSeaRegionAtPoint(
    latitude: number,
    longitude: number,
): Promise<SeaRegion | null> {
    const regions = await nearestSeaRegions();
    const [w, s, e, n] = regions.bbox;
    if (longitude < w || longitude > e || latitude < s || latitude > n) {
        return null;
    }
    const pt = turf.point([longitude, latitude]);
    return (
        regions.features.find((region) =>
            turf.booleanPointInPolygon(pt, region),
        ) ?? null
    );
}
