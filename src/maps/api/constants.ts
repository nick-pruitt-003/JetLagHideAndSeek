import type { APILocations } from "@/maps/schema";

/** Canonical address, used for cache keys; requests go to the mirrors below. */
export const OVERPASS_API = "https://overpass-api.de/api/interpreter";

/**
 * In production, route all external API calls through /api/proxy-api so
 * ad blockers targeting overpass-api.de, photon.komoot.io, etc. can't
 * interfere — the browser only ever sees requests to the Railway domain.
 * In dev, hit the APIs directly (no proxy overhead, no Railway needed).
 */
const proxy = (url: string): string =>
    import.meta.env.DEV ? url : `/api/proxy-api?url=${encodeURIComponent(url)}`;

/**
 * Interpreter endpoints. These are RACED in parallel (see
 * `overpassFetchStickyOrRace`), so list position is not a priority — whichever
 * mirror answers ok first wins and becomes sticky. The list is therefore about
 * which mirrors are worth racing at all, not about ordering.
 *
 * Each entry should be a separate machine, or the race just asks one server
 * twice:
 * - lz4 and z are the two machines behind overpass-api.de, which picks one by
 *   DNS. Naming both means one being at capacity doesn't cost us the other.
 * - overpass.kumi.systems is left out: it's a CNAME for private.coffee.
 *
 * Spot check on 2026-12-02 (laptop IP, small NYC station query, two tries):
 * mail.ru 20s then 504, lz4 45s and 37s, z 502 both times, private.coffee no
 * answer in 70s. Which one is healthy changes by the hour, hence the race.
 *
 * Hosts listed here must also be in ALLOWED_HOSTS in pages/api/proxy-api.ts.
 *
 * Cache keys stay {@link OVERPASS_API}?data=… across mirrors.
 */
export const OVERPASS_INTERPRETER_URLS: readonly string[] = [
    proxy("https://maps.mail.ru/osm/tools/overpass/api/interpreter"),
    proxy("https://overpass.private.coffee/api/interpreter"),
    proxy("https://lz4.overpass-api.de/api/interpreter"),
    proxy("https://z.overpass-api.de/api/interpreter"),
];
export const GEOCODER_API = proxy("https://photon.komoot.io/api/");
// Nominatim returns pre-simplified boundary polygons in ~50-200KB for
// entire countries, versus 2-10MB from Overpass `out geom`. It's what
// powers the OSM website's "view this relation" rendering and handles
// `polygon_geojson=1` for any OSM relation/way/node id. Preferred for
// the game-territory outline because Overpass regularly 504s on cold
// loads for country-level relations.
export const NOMINATIM_API = proxy("https://nominatim.openstreetmap.org");

/**
 * Pin / sidebar tints. Keys that appear in {@link LEAFLET_COLOR_MARKER_SLUGS}
 * use matching PNGs from leaflet-color-markers; others render as CSS pins on
 * the map so we are not limited to that pack.
 */
export const ICON_COLORS = {
    black: "#3D3D3D",
    blue: "#2A81CB",
    cyan: "#0891B2",
    gold: "#FFD326",
    green: "#2AAD27",
    grey: "#7B7B7B",
    indigo: "#4F46E5",
    lime: "#65A30D",
    magenta: "#C026D3",
    orange: "#CB8427",
    pink: "#DB2777",
    red: "#CB2B3E",
    teal: "#0D9488",
    violet: "#9C2BCB",
    yellow: "#CA8A04",
} as const;

export type IconColorKey = keyof typeof ICON_COLORS;

/** leaflet-color-markers `marker-icon-2x-${name}.png` stems (pointhi). */
export const LEAFLET_COLOR_MARKER_SLUGS: ReadonlySet<IconColorKey> = new Set([
    "black",
    "blue",
    "gold",
    "green",
    "grey",
    "orange",
    "red",
    "violet",
    "yellow",
]);

/** Sidebar labels: use dark text on these fairly light pin backgrounds. */
export const ICON_COLOR_USE_DARK_TEXT: ReadonlySet<IconColorKey> = new Set([
    "gold",
    "yellow",
    "lime",
    "cyan",
]);

/** Human-readable labels for pin-color dropdowns (every {@link IconColorKey}). */
export const ICON_COLOR_LABELS = {
    black: "Black",
    blue: "Blue",
    cyan: "Cyan",
    gold: "Gold",
    green: "Green",
    grey: "Grey",
    indigo: "Indigo",
    lime: "Lime",
    magenta: "Magenta",
    orange: "Orange",
    pink: "Pink",
    red: "Red",
    teal: "Teal",
    violet: "Violet",
    yellow: "Yellow",
} as const satisfies Record<IconColorKey, string>;

export const LOCATION_FIRST_TAG: {
    [key in APILocations]:
        "amenity" | "tourism" | "leisure" | "diplomatic" | "natural";
} = {
    aquarium: "tourism",
    hospital: "amenity",
    peak: "natural",
    museum: "tourism",
    theme_park: "tourism",
    zoo: "tourism",
    cinema: "amenity",
    library: "amenity",
    cafe: "amenity",
    golf_course: "leisure",
    consulate: "diplomatic",
    park: "leisure",
};

/**
 * Overpass tag chain for Jet Lag "airport" questions: scheduled-airport-style
 * facilities with an IATA code.
 *
 * - `aeroway=aerodrome` + `iata`: OSM helipads use `aeroway=helipad`, so they
 *   never match this query.
 * - `heliport!=yes` / `aerodrome:type`≠heliport: some downtown heliports are
 *   tagged as aerodromes with IATA; drop those.
 * - `aerodrome:type`≠balloonport: balloon bases are not airline airports.
 *
 * Grass / private strips are rarely IATA-tagged; if one slips through, it is
 * usually mapper error — we intentionally do not exclude `aerodrome:type=private`
 * because many public-use fields use that value.
 */
export function overpassAirportIataFilter(options?: {
    /** When true, drop `disused` / `closed` facilities (matches "Active airports only"). */
    activeOnly?: boolean;
}): string {
    const activeOnly = options?.activeOnly === true;
    const active = activeOnly ? '["disused"!="yes"]["closed"!="yes"]' : "";
    return (
        '["aeroway"="aerodrome"]["iata"]' +
        '["heliport"!="yes"]' +
        '["aerodrome:type"!="heliport"]' +
        '["aerodrome:type"!="balloonport"]' +
        active
    );
}

/**
 * Appended to each hiding-zone place selector (`[railway=station]`, …) when
 * "Active stations only" is on. Excludes out-of-service / non-passenger
 * facilities using common OSM lifecycle and status tags — including
 * `disused:railway=*` and `operational_status=suspended`, which plain
 * `disused!=yes` misses.
 */
/**
 * Overpass filter for Jet Lag "major city" (1M+ population). Regex is faster
 * than filtering on `population` in a subexpression after fetch.
 */
export const OVERPASS_MAJOR_CITY_FILTER =
    '[place=city]["population"~"^[1-9]+[0-9]{6}$"]';

export const OVERPASS_ACTIVE_RAIL_STATION_EXCLUSIONS =
    '["disused"!="yes"]["abandoned"!="yes"]' +
    '["railway:status"!="abandoned"]["railway:status"!="disused"]["railway:status"!="closed"]' +
    '["operational_status"!="closed"]["operational_status"!="suspended"]' +
    '["operational_status"!="disused"]["operational_status"!="abandoned"]' +
    '["passenger"!="no"]' +
    '["station"!="freight"]["railway:traffic_mode"!="freight"]' +
    '["historic"!="station"]' +
    '["disused:railway"!="station"]["disused:railway"!="halt"]["disused:railway"!="stop"]' +
    '["abandoned:railway"!="station"]["abandoned:railway"!="halt"]["abandoned:railway"!="stop"]';

export const BLANK_GEOJSON = {
    type: "FeatureCollection",
    features: [
        {
            type: "Feature",
            properties: {},
            geometry: {
                type: "Polygon",
                coordinates: [
                    [
                        [-180, -90],
                        [180, -90],
                        [180, 90],
                        [-180, 90],
                        [-180, -90],
                    ],
                ],
            },
        },
    ],
};
