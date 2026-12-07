import * as turf from "@turf/turf";
import type {
    Feature,
    FeatureCollection,
    MultiPolygon,
    Polygon,
} from "geojson";

export type CommunityDistrictProps = {
    /** NYC's borough + district code, e.g. 306 for Brooklyn CD 6. */
    code: number;
    /** "Brooklyn Community District 6", or a park/airport's name. */
    name: string;
    /**
     * False for the city's joint interest areas: large parks and airports
     * (Central Park, JFK…) that belong to no community district. Each counts
     * as its own zone.
     */
    district: boolean;
};

export type CommunityDistrict = Feature<
    Polygon | MultiPolygon,
    CommunityDistrictProps
>;

let loaded: Promise<
    FeatureCollection<Polygon | MultiPolygon, CommunityDistrictProps>
> | null = null;

/**
 * NYC's 59 community districts plus 12 joint interest areas: the 2nd
 * administrative division of an NYC game in the Expert rule book [p.36].
 * From NYC Open Data "Community Districts" (5crt-au7u, City Planning),
 * simplified to about 10 metres. Loaded on first use, so the 250 KB stays
 * out of the main bundle.
 */
export const communityDistricts = () =>
    (loaded ??= import("@/data/nyc-community-districts.json").then(
        (m) =>
            (m.default ?? m) as unknown as FeatureCollection<
                Polygon | MultiPolygon,
                CommunityDistrictProps
            >,
    ));

/**
 * A pin this close to a district still counts as in it. City Planning's
 * shapes stop at the shoreline, so piers, ferry slips and bridge approaches
 * would otherwise be in no district.
 */
export const SHORE_SNAP_METERS = 200;

/**
 * The community district (or park/airport area) at a point, or the nearest
 * one within {@link SHORE_SNAP_METERS}. Null elsewhere, e.g. outside NYC.
 */
export function communityDistrictAt(
    districts: FeatureCollection<
        Polygon | MultiPolygon,
        CommunityDistrictProps
    >,
    latitude: number,
    longitude: number,
): CommunityDistrict | null {
    const pt = turf.point([longitude, latitude]);
    const inside = districts.features.find((f) =>
        turf.booleanPointInPolygon(pt, f),
    );
    if (inside) return inside as CommunityDistrict;
    let best: CommunityDistrict | null = null;
    let bestMeters = SHORE_SNAP_METERS;
    for (const f of districts.features) {
        const meters = turf.pointToPolygonDistance(pt, f, { units: "meters" });
        if (meters <= bestMeters) {
            bestMeters = meters;
            best = f as CommunityDistrict;
        }
    }
    return best;
}

export const findCommunityDistrictAtPoint = async (
    latitude: number,
    longitude: number,
): Promise<CommunityDistrict | null> =>
    communityDistrictAt(await communityDistricts(), latitude, longitude);
