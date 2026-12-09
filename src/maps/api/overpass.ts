import * as turf from "@turf/turf";
import type {
    BBox,
    Feature,
    FeatureCollection,
    LineString,
    MultiLineString,
    MultiPolygon,
    Polygon,
} from "geojson";

/**
 * Server-side Overpass timeout (seconds) for heavy admin-boundary queries
 * (`is_in` + relation `out geom`, letter-zone relation searches). Public so
 * call sites can align with {@link findAdminBoundary} / matching flows.
 */
export const DEFAULT_ADMIN_BOUNDARY_OVERPASS_TIMEOUT_SEC = 120;

/** GET URLs longer than this often fail (browser/proxy limits); use POST instead. */
const MAX_OVERPASS_GET_URL_LENGTH = 7500;
/** One Overpass query with many `map_to_area` blocks is slow and RAM-heavy; split beyond this. */
const MULTI_AREA_SPLIT_THRESHOLD = 4;
/** Avoid too many concurrent Overpass requests per batch (429s spike at 4+). */
const MULTI_AREA_PARALLEL_CHUNK = 2;
/** Pause between multi-area batches so mirrors are not hammered back-to-back. */
const MULTI_AREA_CHUNK_GAP_MS = 700;
/** Keep `poly:"…"` clauses small enough for GET and faster server-side evaluation. */
const MAX_POLY_INLINE_LENGTH = 5200;

/**
 * HTTP statuses where delayed retry sometimes succeeds (busy / rate-limited
 * Overpass). 500 is included because overloaded kumi and private.coffee
 * answer with an instant 500 that clears on the next try (2026-10-10: kumi
 * 500 then 200 one second apart).
 */
const OVERPASS_RETRYABLE_HTTP = new Set([
    408, 429, 500, 502, 503, 504, 529, 599,
]);
const OVERPASS_RETRY_DELAY_MS = 3500;
const OVERPASS_429_MIN_RETRY_MS = 9000;
const OVERPASS_MAX_RETRIES = 2;
/** How long the last-good mirror gets before the others are raced as well. */
const STICKY_HEAD_START_MS = 25_000;
/**
 * Statuses worth one more try within a race. Not 429: asking again only
 * extends a rate limit, so that waits for the retry in getOverpassData.
 */
const OVERPASS_BUSY_HTTP = new Set([500, 502, 503, 504, 529]);
import { toast } from "react-toastify";

import {
    additionalMapGeoLocations,
    mapGeoJSON,
    mapGeoLocation,
    playableTerritoryUnion,
    polyGeoJSON,
} from "@/lib/context";
import { stationNameMatchKey } from "@/lib/transit/osm-gtfs-match";
import {
    cacheFetch,
    currentCancelEpoch,
    delayUnlessCancelled,
    determineCache,
    INCOMPLETE_DATA,
    matchUsable,
    timedFetch,
    wasCancelledSince,
} from "@/maps/api/cache";
import {
    LOCATION_FIRST_TAG,
    NOMINATIM_API,
    OVERPASS_API,
    OVERPASS_INTERPRETER_URLS,
} from "@/maps/api/constants";
import osmtogeojson from "@/maps/api/osm-to-geojson";
import type {
    EncompassingTentacleQuestionSchema,
    HomeGameMatchingQuestions,
    HomeGameMeasuringQuestions,
    QuestionSpecificLocation,
} from "@/maps/api/types";
import { CacheType } from "@/maps/api/types";
import { safeUnion } from "@/maps/geo-utils/operators";

/** Drop OSM elements whose center is outside the post–question-apply playable union. */
export function filterOsmElementsToPlayableTerritory(
    elements: any[],
    territory: Feature<Polygon | MultiPolygon> | null | undefined,
): any[] {
    if (!territory?.geometry || !elements.length) return elements;
    return elements.filter((el: any) => {
        const lon = el.center ? el.center.lon : el.lon;
        const lat = el.center ? el.center.lat : el.lat;
        if (typeof lon !== "number" || typeof lat !== "number") return false;
        return turf.booleanPointInPolygon(
            turf.point([lon, lat]),
            territory as Feature<Polygon | MultiPolygon>,
        );
    });
}

function playableTerritoryKeySuffix(): string {
    const u = playableTerritoryUnion.get();
    if (!u?.geometry) return "";
    const b = turf.bbox(u as any);
    return `|pt:${b.map((x: number) => x.toFixed(4)).join(",")}`;
}

function dedupeOsmElements(elements: any[]): any[] {
    const seen = new Set<string>();
    const out: any[] = [];
    for (const el of elements) {
        if (!el || typeof el.type !== "string" || typeof el.id !== "number")
            continue;
        const k = `${el.type}\0${el.id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(el);
    }
    return out;
}

/**
 * Build the lat/lon space-separated strings for Overpass `poly:"…"`, one per
 * drawn shape, simplifying until together they fit GET limits and evaluate in
 * reasonable time on the server.
 *
 * One string per shape matters: a `poly` filter is a single ring, so joining
 * two shapes' points would describe one self-crossing outline instead. Holes
 * are left out; results are clipped to the playable territory afterwards.
 */
export function polyClausesForOverpass(fc: FeatureCollection): string[] {
    const build = (c: FeatureCollection) =>
        turf
            .flatten(c as FeatureCollection<Polygon | MultiPolygon>)
            .features.map((f) =>
                (f.geometry as Polygon).coordinates[0]
                    .map((coord) => `${coord[1]} ${coord[0]}`)
                    .join(" "),
            );
    const size = (clauses: string[]) =>
        clauses.reduce((total, c) => total + c.length, 0);

    let tolerance = 0.00006;
    let clauses = build(fc);
    let guard = 0;
    while (size(clauses) > MAX_POLY_INLINE_LENGTH && guard++ < 28) {
        tolerance *= 1.35;
        clauses = build(
            turf.simplify(fc, {
                tolerance,
                highQuality: true,
            }) as FeatureCollection,
        );
    }
    return clauses;
}

/**
 * Stable string for deduping Overpass-backed fetches that scope to the
 * current game territory (same inputs as {@link findPlacesInZone}).
 */
export function overpassZoneCacheKey(): string {
    const $polyGeoJSON = polyGeoJSON.get();
    const suffix = playableTerritoryKeySuffix();
    if ($polyGeoJSON) {
        return `poly:${polyClausesForOverpass($polyGeoJSON).join("|")}${suffix}`;
    }
    const primaryLocation = mapGeoLocation.get();
    const additionalLocations = additionalMapGeoLocations
        .get()
        .filter((entry) => entry.added)
        .map((entry) => entry.location);
    const all = [primaryLocation, ...additionalLocations];
    const ids = all
        .map(
            (loc) =>
                `${loc.properties?.osm_type ?? ""}:${loc.properties?.osm_id ?? ""}`,
        )
        .sort()
        .join("|");
    return `rel:${ids}${suffix}`;
}

// RFC7231 allows Retry-After as delta-seconds or an HTTP-date; we
// intentionally parse only delta-seconds because Overpass typically sends
// that form. Parse failures fall back to OVERPASS_429_MIN_RETRY_MS (for 429)
// and non-429 responses use OVERPASS_RETRY_DELAY_MS.
function overpassRetryDelayMs(status: number, response: Response): number {
    if (status === 429) {
        const ra = response.headers.get("Retry-After");
        if (ra) {
            const sec = Number.parseInt(ra, 10);
            if (Number.isFinite(sec) && sec > 0) {
                return Math.min(
                    120_000,
                    Math.max(OVERPASS_429_MIN_RETRY_MS, sec * 1000),
                );
            }
        }
        return OVERPASS_429_MIN_RETRY_MS;
    }
    return OVERPASS_RETRY_DELAY_MS;
}

/**
 * Resolve with the FIRST ok response among the given promises (mirror racing);
 * if none are ok, resolve with the last settled response. Racing fires all
 * mirrors in parallel so a query's latency is the FASTEST healthy mirror — not
 * the sum of slow-mirror timeouts. Before this, mirrors were tried
 * sequentially, so a single slow/504'ing primary (e.g. private.coffee taking
 * its full 60s gateway timeout) stalled the whole sweep and froze the UI while
 * `isLoading` stayed true. Losers keep running but their bodies are never read.
 * Cost: ~3x request volume per cache-miss query, fine for this app's low rate.
 */
/**
 * The mirror that most recently answered ok. Racing every query against ALL
 * mirrors triples request volume per cache miss — harmless for a one-off
 * query, but the medium-large split path issues one query per region in
 * waves, and 2 concurrent queries x 3 mirrors = 6 simultaneous requests from
 * the single Railway egress IP. overpass-api.de allows ~2 concurrent slots
 * per IP, so the racing itself triggered 429s at scale. Sticky routing sends
 * follow-up queries only to the proven-healthy mirror (1 request per query)
 * and re-races all mirrors only when that one stops answering.
 */
let stickyOverpassMirror: string | null = null;

export async function overpassFetchStickyOrRace(
    attemptFor: (base: string) => Promise<Response>,
): Promise<Response> {
    const epoch = currentCancelEpoch();
    const sticky = stickyOverpassMirror;
    let stickyAttempt: Promise<Response> | null = null;
    if (sticky) {
        stickyAttempt = attemptFor(sticky);
        // Don't let one hung mirror hold the query for its whole
        // [timeout:240] budget: after a head start, race the others too.
        const early = await Promise.race([
            stickyAttempt.catch(() => null),
            new Promise<"slow">((resolve) =>
                setTimeout(() => resolve("slow"), STICKY_HEAD_START_MS),
            ),
        ]);
        if (early !== "slow") {
            if (early?.ok) return early;
            // Cancelled, not failed: don't start a fresh race nobody wants.
            if (wasCancelledSince(epoch)) {
                return (
                    early ??
                    new Response("", {
                        status: 599,
                        statusText: "Network Error",
                    })
                );
            }
            stickyAttempt = null;
        }
        stickyOverpassMirror = null;
    }

    let won = false;
    const attempts = OVERPASS_INTERPRETER_URLS.map(async (base) => {
        let res = await (base === sticky && stickyAttempt
            ? stickyAttempt
            : attemptFor(base));
        // A busy mirror often answers "at capacity" instantly and then works
        // seconds later. Re-ask it once while slower mirrors are still
        // running, rather than waiting for all of them to finish failing.
        if (
            !won &&
            !wasCancelledSince(epoch) &&
            OVERPASS_BUSY_HTTP.has(res.status)
        ) {
            await delayUnlessCancelled(OVERPASS_RETRY_DELAY_MS);
            if (!won && !wasCancelledSince(epoch)) res = await attemptFor(base);
        }
        if (res.ok && !won) {
            won = true;
            stickyOverpassMirror = base;
        }
        return res;
    });
    return firstOkOrLast(attempts);
}

async function firstOkOrLast(promises: Promise<Response>[]): Promise<Response> {
    if (promises.length === 0) {
        return new Response("", { status: 599, statusText: "Network Error" });
    }
    return await new Promise<Response>((resolve) => {
        let remaining = promises.length;
        let last = new Response("", {
            status: 599,
            statusText: "Network Error",
        });
        for (const p of promises) {
            p.then(
                (res) => {
                    if (res.ok) {
                        resolve(res);
                    } else {
                        last = res;
                        if (--remaining === 0) resolve(last);
                    }
                },
                () => {
                    if (--remaining === 0) resolve(last);
                },
            );
        }
    });
}

/**
 * What a failed query returns. The remark is how callers tell "we don't know"
 * from "there are none here" (see validateFullFacilityFetch).
 */
const failedOverpassData = () => ({
    elements: [] as any[],
    remark: "runtime error: request failed",
});

const getOverpassData = async (
    query: string,
    loadingText?: string,
    cacheType: CacheType = CacheType.CACHE,
    _retryCount = 0,
    // Captured once on the top-level call; threaded through retries so a
    // user cancel mid-operation is detected even across recursion.
    _startEpoch = currentCancelEpoch(),
) => {
    // Bail before doing any work if the user already cancelled.
    if (wasCancelledSince(_startEpoch)) return { elements: [] };

    const encodedQuery = encodeURIComponent(query);
    const primaryUrl = `${OVERPASS_API}?data=${encodedQuery}`;
    const usePost = primaryUrl.length > MAX_OVERPASS_GET_URL_LENGTH;

    const mirrorCachePut = async (res: Response) => {
        const cache = await determineCache(cacheType);
        await cache.put(primaryUrl, res.clone());
    };

    // Purge EVERY cache entry for this query. A 200 whose body later fails to
    // parse poisons the cache from two directions: mirrorCachePut stores it
    // under primaryUrl (before the body is read), and cacheFetch stores the GET
    // response under its own mirror URL (`${base}?data=…`). Retries (and future
    // calls) re-match whichever survives and fail identically, so we delete the
    // canonical entry AND each mirror's entry to force a fresh network fetch.
    const mirrorCacheDelete = async () => {
        try {
            const cache = await determineCache(cacheType);
            const urls = new Set<string>([
                primaryUrl,
                ...OVERPASS_INTERPRETER_URLS.map(
                    (base) => `${base}?data=${encodedQuery}`,
                ),
            ]);
            await Promise.all([...urls].map((u) => cache.delete(u)));
        } catch {
            /* best-effort purge — never let cache cleanup throw */
        }
    };

    const fetchOverpassPostAllMirrors = async (): Promise<Response> => {
        const body = `data=${encodedQuery}`;
        // Sticky mirror first; full parallel race only when it fails
        // (see overpassFetchStickyOrRace).
        const race = overpassFetchStickyOrRace((base) =>
            timedFetch(base, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body,
            }).catch(
                () =>
                    new Response("", {
                        status: 599,
                        statusText: "Network Error",
                    }),
            ),
        );
        const result =
            loadingText && _retryCount === 0
                ? await toast.promise(race, { pending: loadingText })
                : await race;
        if (result.ok) await mirrorCachePut(result);
        return result;
    };

    let response: Response;

    const debugOverpassFailure = async (res: Response) => {
        let bodySnippet = "";
        try {
            bodySnippet = (await res.clone().text()).slice(0, 1200);
        } catch {
            /* ignore */
        }
        const payload = {
            status: res.status,
            statusText: res.statusText,
            query,
            bodySnippet,
            timestamp: new Date().toISOString(),
            usePost,
        };
        if (typeof window !== "undefined") {
            const w = window as Window & {
                __overpassDebug?: Array<typeof payload>;
            };
            if (!w.__overpassDebug) w.__overpassDebug = [];
            w.__overpassDebug.push(payload);
        }
        console.groupCollapsed(
            `[Overpass debug] ${res.status} ${res.statusText} (${usePost ? "POST" : "GET"})`,
        );
        console.log(payload);
        if (bodySnippet) console.log("body:", bodySnippet);
        console.groupEnd();
    };

    /**
     * `cacheFetch` turns `ERR_CONNECTION_CLOSED` into a 599 Response (no throw),
     * so we must iterate mirrors explicitly — the old try/catch never ran.
     */
    const fetchOverpassGetAllMirrors = async (): Promise<Response> => {
        // Sticky mirror first; full parallel race only when it fails
        // (see overpassFetchStickyOrRace).
        const race = overpassFetchStickyOrRace((baseUrl) =>
            cacheFetch(`${baseUrl}?data=${encodedQuery}`, undefined, cacheType),
        );
        const result =
            loadingText && _retryCount === 0
                ? await toast.promise(race, { pending: loadingText })
                : await race;
        if (result.ok) await mirrorCachePut(result);
        return result;
    };

    if (usePost) {
        const cache = await determineCache(cacheType);
        const cachedResponse = await matchUsable(cache, primaryUrl);
        if (cachedResponse) {
            response = cachedResponse;
        } else {
            response = await fetchOverpassPostAllMirrors();
        }
    } else {
        // Check the canonical cache entry first. mirrorCachePut stores every
        // success under primaryUrl; with sticky-mirror routing the fetch may
        // go to a different mirror URL than the one cacheFetch cached under,
        // so without this check a previously fetched query would re-hit the
        // network.
        const cache = await determineCache(cacheType);
        const cachedResponse = await matchUsable(cache, primaryUrl);
        if (cachedResponse) {
            response = cachedResponse;
        } else {
            response = await fetchOverpassGetAllMirrors();
        }
    }

    if (
        !response.ok &&
        !usePost &&
        !OVERPASS_RETRYABLE_HTTP.has(response.status)
    ) {
        // Some Overpass frontends/proxies return 400/414 for long/complex GET
        // query strings but accept the same payload via POST. Only retry as
        // POST for these URL/GET-specific failures — NOT for rate-limited or
        // busy responses (429/503/504/…), which must fall through to the
        // delayed retry below instead of immediately re-hitting a mirror and
        // bypassing the backoff.
        const postRetryResponse = await fetchOverpassPostAllMirrors();
        if (postRetryResponse.ok) {
            response = postRetryResponse;
        }
    }

    if (!response.ok) {
        // A user cancel turns in-flight fetches into 599s; don't retry them
        // (or surface an error toast) — just unwind quietly.
        if (wasCancelledSince(_startEpoch)) return { elements: [] };
        // A query too big for a server's limits will be cut short again.
        const incomplete = response.statusText === INCOMPLETE_DATA;
        if (
            !incomplete &&
            _retryCount < OVERPASS_MAX_RETRIES &&
            OVERPASS_RETRYABLE_HTTP.has(response.status)
        ) {
            const delay = overpassRetryDelayMs(response.status, response);
            await delayUnlessCancelled(delay);
            return getOverpassData(
                query,
                loadingText,
                cacheType,
                _retryCount + 1,
                _startEpoch,
            );
        }
        await debugOverpassFailure(response);
        const tries = _retryCount + 1;
        const hint =
            incomplete ||
            response.status === 504 ||
            response.status === 502 ||
            response.status === 500
                ? " Public Overpass servers time out on large queries; try a smaller territory or wait and retry."
                : response.status === 429
                  ? " Rate limited — wait a minute or reduce how many regions load at once."
                  : "";
        toast.error(
            `OpenStreetMap (Overpass) request failed after ${tries} attempt(s): ${response.status} ${response.statusText}.${hint}`,
            { autoClose: 12000 },
        );
        return failedOverpassData();
    }

    let data: unknown;
    try {
        data = await response.json();
    } catch (err) {
        await debugOverpassFailure(response);
        // A 200 with an unparseable body is almost always a truncated/partial
        // response or an HTML error page slipping through — not real data.
        // mirrorCachePut already cached this bad 200 under primaryUrl, so purge
        // it before retrying — otherwise the retry (and any later call) would
        // re-match the poisoned entry and fail identically. Once purged, a
        // fresh fetch normally returns intact JSON. Only surface the toast once
        // retries are exhausted.
        await mirrorCacheDelete();
        if (wasCancelledSince(_startEpoch)) return { elements: [] };
        if (_retryCount < OVERPASS_MAX_RETRIES) {
            const delay = Math.min(1000 * (_retryCount + 1), 3000);
            await delayUnlessCancelled(delay);
            return getOverpassData(
                query,
                loadingText,
                cacheType,
                _retryCount + 1,
                _startEpoch,
            );
        }
        toast.error(
            `Overpass returned data that is not valid JSON: ${
                err instanceof Error ? err.message : String(err)
            }. See console for [Overpass debug].`,
            { autoClose: 12000 },
        );
        return failedOverpassData();
    }
    const raw = (data ?? {}) as { elements?: any[]; [k: string]: unknown };
    return {
        ...raw,
        elements: Array.isArray(raw.elements) ? raw.elements : [],
    };
};

/**
 * Run one query per region, a few at a time, and return all their elements.
 * A cancel stops the whole batch, not just the queries already sent.
 */
export async function fetchRegionQueries(queries: string[]): Promise<any[]> {
    const epoch = currentCancelEpoch();
    const elements: any[] = [];
    for (let i = 0; i < queries.length; i += MULTI_AREA_PARALLEL_CHUNK) {
        if (i > 0) await delayUnlessCancelled(MULTI_AREA_CHUNK_GAP_MS);
        if (wasCancelledSince(epoch)) break;
        const parts = await Promise.all(
            queries
                .slice(i, i + MULTI_AREA_PARALLEL_CHUNK)
                .map((q) =>
                    getOverpassData(
                        q,
                        undefined,
                        CacheType.ZONE_CACHE,
                        0,
                        epoch,
                    ),
                ),
        );
        for (const part of parts) elements.push(...part.elements);
    }
    return elements;
}

const OSM_TYPE_LONG: Record<"W" | "R" | "N", string> = {
    W: "way",
    R: "relation",
    N: "node",
};

/**
 * Turn Nominatim `/lookup?polygon_geojson=1&format=json` response into
 * the FeatureCollection shape the rest of the app expects.
 *
 * Exported for unit testing. Returns `null` when the payload contains
 * no usable polygon so callers can fall back to Overpass.
 */
export const parseNominatimBoundaryPayload = (
    raw: unknown,
): { type: "FeatureCollection"; features: any[] } | null => {
    if (!Array.isArray(raw) || raw.length === 0) return null;

    const features = raw
        .map((entry) => {
            if (!entry || typeof entry !== "object") return null;
            const r = entry as Record<string, unknown>;
            const geom = r.geojson as
                { type: string; coordinates: unknown } | undefined;
            if (!geom || typeof geom !== "object") return null;
            if (geom.type !== "Polygon" && geom.type !== "MultiPolygon") {
                return null;
            }
            return {
                type: "Feature" as const,
                properties: {
                    osm_id: r.osm_id,
                    osm_type: r.osm_type,
                    source: "nominatim",
                },
                geometry: geom,
            };
        })
        .filter((f): f is NonNullable<typeof f> => f !== null);

    if (features.length === 0) return null;
    return { type: "FeatureCollection", features };
};

/**
 * Fetch a region boundary polygon from Nominatim's `/lookup` endpoint.
 *
 * Nominatim pre-simplifies boundary polygons: Japan is ~190KB here
 * versus 4-10MB from Overpass `out geom`, and it responds in under a
 * second even when Overpass is hammered (we repeatedly see 504s for
 * country-level relations on cold Railway loads).
 *
 * Returns `null` when Nominatim refuses, responds malformed, or has no
 * polygon for the id; callers should treat `null` as "fall back to
 * Overpass".
 */
const fetchNominatimBoundary = async (
    osmId: string,
    osmTypeLetter: "W" | "R" | "N",
    loadingText?: string,
): Promise<any | null> => {
    // Nominatim expects a prefix-letter-plus-id list: R382313, W123, N456.
    const osmIds = `${osmTypeLetter}${osmId}`;
    const url =
        `${NOMINATIM_API}/lookup` +
        `?osm_ids=${encodeURIComponent(osmIds)}` +
        `&polygon_geojson=1` +
        `&format=json`;

    let response: Response;
    try {
        response = await cacheFetch(
            url,
            loadingText,
            CacheType.PERMANENT_CACHE,
        );
    } catch {
        return null;
    }
    if (!response.ok) return null;

    let raw: unknown;
    try {
        raw = await response.json();
    } catch {
        return null;
    }
    return parseNominatimBoundaryPayload(raw);
};

/** Long→letter mapping for Nominatim lookup responses ("relation" → "R"). */
const OSM_TYPE_LETTER: Record<string, "W" | "R" | "N"> = {
    way: "W",
    relation: "R",
    node: "N",
};

/**
 * Batch form of {@link fetchNominatimBoundary}: one `/lookup` request per 50
 * regions (Nominatim's documented per-request cap), chunked so every ref is
 * actually requested. A multi-region game previously issued one lookup per
 * location — 7 requests for a 7-region game on every cold cache — which is what
 * tripped Nominatim's ~1 req/s usage policy at scale. Returns a map keyed
 * `R<id>`/`W<id>`/`N<id>`; absent keys mean Nominatim had no polygon for that
 * region (caller falls back per-location, which in turn falls back to Overpass).
 */
const fetchNominatimBoundariesBatch = async (
    refs: { osmId: string; osmTypeLetter: "W" | "R" | "N" }[],
    loadingText?: string,
): Promise<Map<string, any>> => {
    const byRef = new Map<string, any>();
    if (refs.length < 2) return byRef; // single region: per-location path caches better
    // Nominatim's /lookup caps at 50 ids per request, so chunk to request EVERY
    // ref. Without this, refs beyond the first 50 were never looked up yet the
    // caller treated their absence from the result as a Nominatim miss and
    // forced them to Overpass prematurely. Chunks run sequentially (one awaited
    // request at a time) to respect the ~1 req/s policy. A failed chunk is
    // skipped, not fatal, so other chunks still resolve.
    const NOMINATIM_LOOKUP_MAX_IDS = 50;
    for (let i = 0; i < refs.length; i += NOMINATIM_LOOKUP_MAX_IDS) {
        const osmIds = refs
            .slice(i, i + NOMINATIM_LOOKUP_MAX_IDS)
            .map((r) => `${r.osmTypeLetter}${r.osmId}`)
            .join(",");
        const url =
            `${NOMINATIM_API}/lookup` +
            `?osm_ids=${encodeURIComponent(osmIds)}` +
            `&polygon_geojson=1` +
            `&format=json`;

        let raw: unknown;
        try {
            const response = await cacheFetch(
                url,
                loadingText,
                CacheType.PERMANENT_CACHE,
            );
            if (!response.ok) continue;
            raw = await response.json();
        } catch {
            continue;
        }
        if (!Array.isArray(raw)) continue;

        for (const entry of raw) {
            if (!entry || typeof entry !== "object") continue;
            const letter = OSM_TYPE_LETTER[String((entry as any).osm_type)];
            if (!letter) continue;
            const fc = parseNominatimBoundaryPayload([entry]);
            if (fc) byRef.set(`${letter}${(entry as any).osm_id}`, fc);
        }
    }
    return byRef;
};

export interface DetermineGeoJSONOptions {
    /**
     * Skip Nominatim and go straight to Overpass's `out geom` query.
     * Used by the "Load detailed boundary" upgrade flow when the user
     * explicitly wants coastline-precision geometry and is willing to
     * wait for the larger payload.
     */
    forceDetailed?: boolean;
}

const determineGeoJSON = async (
    osmId: string,
    osmTypeLetter: "W" | "R" | "N",
    opts: DetermineGeoJSONOptions = {},
): Promise<any> => {
    // Nominatim first: its pre-simplified polygons are one to two orders
    // of magnitude smaller than Overpass `out geom` and survive periods
    // when Overpass is timing out. We only fall back to Overpass when
    // Nominatim returns nothing usable, or when the caller has
    // explicitly requested detailed geometry.
    if (!opts.forceDetailed) {
        const nominatimResult = await fetchNominatimBoundary(
            osmId,
            osmTypeLetter,
            "Loading map data...",
        );
        if (nominatimResult) {
            return nominatimResult;
        }
    }

    const osmType = OSM_TYPE_LONG[osmTypeLetter];
    // Explicit [timeout:N]: county/state `out geom` payloads are multi-MB and
    // routinely exceed Overpass's defaults on busy mirrors. The client-side
    // abort budget in timedFetch derives from this declared value, so leaving
    // it off capped the fetch at the 60s default and large boundaries died
    // mid-transfer (blank territory at scale).
    const query = `[out:json][timeout:180];${osmType}(${osmId});out geom;`;
    const data = await getOverpassData(
        query,
        opts.forceDetailed
            ? "Loading detailed boundary..."
            : "Loading map data (fallback)...",
        CacheType.PERMANENT_CACHE,
    );
    const geo = osmtogeojson(data);
    return {
        ...geo,
        features: geo.features.filter(
            (feature: any) => feature.geometry.type !== "Point",
        ),
    };
};

export const findTentacleLocations = async (
    question: EncompassingTentacleQuestionSchema,
    text: string = "Determining tentacle locations...",
) => {
    const query = `
[out:json][timeout:25];
nwr["${LOCATION_FIRST_TAG[question.locationType]}"="${question.locationType}"](around:${turf.convertLength(
        question.radius,
        question.unit,
        "meters",
    )}, ${question.lat}, ${question.lng});
out center;
    `;
    const data = await getOverpassData(query, text);
    const elements = data.elements;
    const response = turf.points([]);
    elements.forEach((element: any) => {
        if (!element.tags["name"] && !element.tags["name:en"]) return;
        if (element.lat && element.lon) {
            const name = element.tags["name:en"] ?? element.tags["name"];
            if (
                response.features.find(
                    (feature: any) => feature.properties.name === name,
                )
            )
                return;
            response.features.push(
                turf.point([element.lon, element.lat], { name }),
            );
        }
        if (!element.center || !element.center.lon || !element.center.lat)
            return;
        const name = element.tags["name:en"] ?? element.tags["name"];
        if (
            response.features.find(
                (feature: any) => feature.properties.name === name,
            )
        )
            return;
        response.features.push(
            turf.point([element.center.lon, element.center.lat], { name }),
        );
    });
    return response;
};

export const findAdminBoundary = async (
    latitude: number,
    longitude: number,
    adminLevel: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10,
    timeoutDuration: number = DEFAULT_ADMIN_BOUNDARY_OVERPASS_TIMEOUT_SEC,
) => {
    const jsonHeader =
        timeoutDuration !== 0
            ? `[out:json][timeout:${timeoutDuration}]`
            : `[out:json]`;
    const query = `
${jsonHeader};
is_in(${latitude}, ${longitude})->.a;
rel(pivot.a)["admin_level"="${adminLevel}"];
out geom;
    `;
    const data = await getOverpassData(query, "Determining matching zone...");
    const geo = osmtogeojson(data);
    return geo.features?.[0];
};

/**
 * Admin levels that have a boundary containing this point. Tags only, no
 * geometry, so it stays small even when the point is inside a country or
 * state relation. Silent (no toast, no global loading lock): it only greys
 * out zone-picker options. Upstream taibeled/JetLagHideAndSeek#252.
 */
export const findAdminLevelsAt = async (
    latitude: number,
    longitude: number,
): Promise<Set<number>> => {
    const query = `
[out:json][timeout:25];
is_in(${latitude}, ${longitude})->.a;
rel(pivot.a)["boundary"="administrative"]["admin_level"];
out tags;
    `;
    const data = await getOverpassData(query);
    const levels = new Set<number>();
    for (const element of data.elements ?? []) {
        const level = Number(element.tags?.admin_level);
        if (Number.isInteger(level)) levels.add(level);
    }
    return levels;
};

type PolyFeature = Feature<Polygon | MultiPolygon>;
type WaterLineFeature = Feature<LineString | MultiLineString>;
const LANDMASS_WATER_LINE_BUFFER_MILES = 0.06;

function polygonFeaturesOnly(fc: FeatureCollection): PolyFeature[] {
    return fc.features.filter(
        (f): f is PolyFeature =>
            !!f.geometry &&
            (f.geometry.type === "Polygon" ||
                f.geometry.type === "MultiPolygon"),
    );
}

function waterLineFeaturesOnly(fc: FeatureCollection): WaterLineFeature[] {
    return fc.features.filter(
        (f): f is WaterLineFeature =>
            !!f.geometry &&
            (f.geometry.type === "LineString" ||
                f.geometry.type === "MultiLineString"),
    );
}

function chooseContainingOrLargestPolygon(
    features: PolyFeature[],
    latitude: number,
    longitude: number,
): PolyFeature | null {
    if (features.length === 0) return null;
    const pt = turf.point([longitude, latitude]);
    const containing = features.filter((f) =>
        turf.booleanPointInPolygon(pt, f),
    );
    const pool = containing.length > 0 ? containing : features;
    const sorted = [...pool].sort(
        (a, b) => turf.area(b as any) - turf.area(a as any),
    );
    return sorted[0] ?? null;
}

function asPolygonFeature(
    feature: Feature | null | undefined,
): PolyFeature | null {
    if (!feature?.geometry) return null;
    return feature.geometry.type === "Polygon" ||
        feature.geometry.type === "MultiPolygon"
        ? (feature as PolyFeature)
        : null;
}

function explodePolyFeature(feature: PolyFeature): PolyFeature[] {
    if (feature.geometry.type === "Polygon") return [feature];
    const props = feature.properties ?? {};
    return feature.geometry.coordinates.map(
        (coords) => turf.polygon(coords, props) as PolyFeature,
    );
}

type OverpassElementLike = {
    type?: string;
    id?: number;
    tags?: Record<string, string>;
    members?: { type?: string; ref?: number }[];
};

function isNonSeparatingWaterway(tags: Record<string, string>): boolean {
    const waterway = tags.waterway;
    if (!waterway || waterway === "riverbank") return false;
    if (tags.tunnel && tags.tunnel !== "no") return true;
    const layer = Number(tags.layer);
    if (Number.isFinite(layer) && layer < 0) return true;
    return waterway === "stream";
}

/**
 * Keep only the water that actually separates landmasses.
 *
 * Drops two kinds of OSM waterway that cut land apart without being a barrier
 * anyone has to cross by bridge:
 * - anything underground (`tunnel=*`, or a negative `layer`): culverts, piped
 *   creeks, and the Gowanus Canal Flushing Tunnel, which used to cut Brooklyn
 *   Heights, Carroll Gardens and Red Hook off from the rest of Long Island;
 * - streams, which people walk across.
 *
 * Waterway route relations (`type=waterway`) don't carry their members'
 * `tunnel`/`layer` tags, so a dropped way is also removed from every relation
 * it belongs to. Other members stay: many (e.g. much of the Harlem River) only
 * arrive through the relation, so dropping whole relations would lose them.
 */
export function landmassSeparatorElements<T extends OverpassElementLike>(
    elements: T[],
): T[] {
    const droppedWays = new Set<number>();
    for (const el of elements) {
        if (el.type === "way" && el.tags && isNonSeparatingWaterway(el.tags)) {
            if (el.id !== undefined) droppedWays.add(el.id);
        }
    }
    const kept: T[] = [];
    for (const el of elements) {
        const tags = el.tags;
        if (!tags) {
            kept.push(el); // untagged nodes/members needed for geometry
            continue;
        }
        if (isNonSeparatingWaterway(tags)) continue;
        if (
            el.type === "relation" &&
            tags.type === "waterway" &&
            el.members &&
            droppedWays.size > 0
        ) {
            const members = el.members.filter(
                (m) =>
                    !(
                        m.type === "way" &&
                        m.ref !== undefined &&
                        droppedWays.has(m.ref)
                    ),
            );
            if (members.length === 0) continue;
            kept.push({ ...el, members });
            continue;
        }
        kept.push(el);
    }
    return kept;
}

/**
 * The landmass piece the seeker is on: the one containing their pin, or else
 * the nearest one. A pin can sit outside every piece when it's in a pond, on a
 * pier, or within the narrow strip cut along a river, and falling back to the
 * largest piece there would hand a Manhattan seeker the Brooklyn/Queens piece.
 */
export function pickLandmassForPoint(
    parts: PolyFeature[],
    latitude: number,
    longitude: number,
): PolyFeature | null {
    if (parts.length === 0) return null;
    const pt = turf.point([longitude, latitude]);
    const containing = parts.filter((p) => turf.booleanPointInPolygon(pt, p));
    if (containing.length > 0) {
        return [...containing].sort(
            (a, b) => turf.area(b as any) - turf.area(a as any),
        )[0]!;
    }
    let best: PolyFeature | null = null;
    let bestDist = Infinity;
    for (const part of parts) {
        const d = Math.abs(
            turf.pointToPolygonDistance(pt, part as any, { units: "meters" }),
        );
        if (d < bestDist) {
            bestDist = d;
            best = part;
        }
    }
    return best;
}

export function deriveLandmassComponents(
    territory: PolyFeature,
    waterPolys: PolyFeature[],
    waterLines: WaterLineFeature[] = [],
): PolyFeature[] {
    const bufferedLinePolys = waterLines
        .map((line) =>
            turf.buffer(line as Feature, LANDMASS_WATER_LINE_BUFFER_MILES, {
                units: "miles",
                steps: 32,
            }),
        )
        .filter(
            (f): f is Feature<Polygon | MultiPolygon> =>
                !!f &&
                !!f.geometry &&
                (f.geometry.type === "Polygon" ||
                    f.geometry.type === "MultiPolygon"),
        ) as PolyFeature[];
    const allWaterPolys = [...waterPolys, ...bufferedLinePolys];
    if (allWaterPolys.length === 0) return explodePolyFeature(territory);
    const mergedWater = safeUnion(
        turf.featureCollection(allWaterPolys) as FeatureCollection<
            Polygon | MultiPolygon
        >,
    ) as PolyFeature;
    const split = turf.difference(
        turf.featureCollection([territory, mergedWater]),
    );
    if (
        split &&
        (split.geometry.type === "Polygon" ||
            split.geometry.type === "MultiPolygon")
    ) {
        return explodePolyFeature(split as PolyFeature);
    }
    return explodePolyFeature(territory);
}

export const findZipBoundaryAtPoint = async (
    latitude: number,
    longitude: number,
    timeoutDuration: number = DEFAULT_ADMIN_BOUNDARY_OVERPASS_TIMEOUT_SEC,
): Promise<PolyFeature | null> => {
    const header =
        timeoutDuration !== 0
            ? `[out:json][timeout:${timeoutDuration}]`
            : `[out:json]`;
    const query = `
${header};
is_in(${latitude}, ${longitude})->.a;
(
  rel(pivot.a)["boundary"="postal_code"];
  way(pivot.a)["boundary"="postal_code"];
  rel(pivot.a)["postal_code"];
  way(pivot.a)["postal_code"];
);
out geom tags;
`;
    const data = await getOverpassData(
        query,
        "Finding ZIP/postal boundary...",
        CacheType.ZONE_CACHE,
    );
    const geo = osmtogeojson(data) as FeatureCollection;
    return chooseContainingOrLargestPolygon(
        polygonFeaturesOnly(geo),
        latitude,
        longitude,
    );
};

export const findPoliticalDistrictBoundaryAtPoint = async (
    latitude: number,
    longitude: number,
    timeoutDuration: number = DEFAULT_ADMIN_BOUNDARY_OVERPASS_TIMEOUT_SEC,
): Promise<PolyFeature | null> => {
    const header =
        timeoutDuration !== 0
            ? `[out:json][timeout:${timeoutDuration}]`
            : `[out:json]`;
    const nycCouncilQuery = `
${header};
is_in(${latitude}, ${longitude})->.a;
(
  rel(pivot.a)["boundary"="political"]["name"~"New York City Council District",i];
  way(pivot.a)["boundary"="political"]["name"~"New York City Council District",i];
);
out geom tags;
`;
    const nycData = await getOverpassData(
        nycCouncilQuery,
        "Finding NYC council district...",
        CacheType.ZONE_CACHE,
    );
    const nycGeo = osmtogeojson(nycData) as FeatureCollection;
    const nycDistrict = chooseContainingOrLargestPolygon(
        polygonFeaturesOnly(nycGeo),
        latitude,
        longitude,
    );
    if (nycDistrict) return nycDistrict;

    const query = `
${header};
is_in(${latitude}, ${longitude})->.a;
(
  rel(pivot.a)["boundary"="political"];
  way(pivot.a)["boundary"="political"];
);
out geom tags;
`;
    const data = await getOverpassData(
        query,
        "Finding political district...",
        CacheType.ZONE_CACHE,
    );
    const geo = osmtogeojson(data) as FeatureCollection;
    const polys = polygonFeaturesOnly(geo);
    if (polys.length > 0) {
        const districtish = polys.filter((f) => {
            const props = (f.properties ?? {}) as Record<string, unknown>;
            const name = String(props.name ?? "");
            const shortName = String(props.short_name ?? "");
            const boundary = String(props.boundary ?? "");
            const descriptor = `${name} ${shortName} ${boundary}`.toLowerCase();
            return (
                descriptor.includes("district") ||
                descriptor.includes("council") ||
                descriptor.includes("assembly") ||
                descriptor.includes("senate") ||
                descriptor.includes("legislative")
            );
        });
        const picked = chooseContainingOrLargestPolygon(
            districtish.length > 0 ? districtish : polys,
            latitude,
            longitude,
        );
        if (picked) return picked;
    }

    // Fallback when political districts are absent/poorly tagged.
    return (
        asPolygonFeature(
            await findAdminBoundary(latitude, longitude, 6, timeoutDuration),
        ) ??
        asPolygonFeature(
            await findAdminBoundary(latitude, longitude, 5, timeoutDuration),
        ) ??
        asPolygonFeature(
            await findAdminBoundary(latitude, longitude, 4, timeoutDuration),
        ) ??
        null
    );
};

export const findLandmassBoundaryAtPoint = async (
    latitude: number,
    longitude: number,
    timeoutDuration: number = DEFAULT_ADMIN_BOUNDARY_OVERPASS_TIMEOUT_SEC,
): Promise<PolyFeature | null> => {
    // First pass: split the territory by OSM water polygons/rivers. This
    // better separates nearby islands/mainland than coarse admin fallbacks.
    //
    // Base this on the STABLE full game extent (the selected boundary), never
    // `playableTerritoryUnion`: that store shrinks as other questions narrow
    // the map, so using it would change the water-query bbox on every layered
    // answer (new bbox → Overpass cache miss → re-fetch + toast) and re-derive
    // a different landmass each time. A landmass is a fixed geographic fact, so
    // derive it once from the full extent; the pipeline clips it to the
    // current territory afterward. `playableTerritoryUnion` is only a
    // last-resort fallback when no full-extent boundary is loaded.
    // Prefer the custom polygon store when present — it's the source of truth
    // everywhere else in this file (overpassZoneCacheKey, findPlacesInZone), so
    // a drawn/imported polygon drives the landmass split rather than a stale
    // mapGeoJSON. Falls back to mapGeoJSON for the region-selection flow.
    const fullExtent =
        (polyGeoJSON.get() as FeatureCollection | null) ??
        (mapGeoJSON.get() as FeatureCollection | null);
    const territory = asPolygonFeature(
        fullExtent
            ? (safeUnion(fullExtent as any) as Feature | null)
            : ((playableTerritoryUnion.get() as Feature | null | undefined) ??
                  null),
    );
    if (territory) {
        try {
            const [west, south, east, north] = turf.bbox(territory);
            const header =
                timeoutDuration !== 0
                    ? `[out:json][timeout:${timeoutDuration}]`
                    : `[out:json]`;
            const waterQuery = `
${header};
(
  way["natural"="water"](${south},${west},${north},${east});
  relation["natural"="water"](${south},${west},${north},${east});
  way["waterway"="riverbank"](${south},${west},${north},${east});
  relation["waterway"="riverbank"](${south},${west},${north},${east});
  way["waterway"~"^(river|canal|tidal_channel|stream)$"](${south},${west},${north},${east});
  relation["waterway"~"^(river|canal|tidal_channel|stream)$"](${south},${west},${north},${east});
);
out geom;
`;
            const waterData = await getOverpassData(
                waterQuery,
                "Finding separating waterways...",
                CacheType.ZONE_CACHE,
            );
            const waterGeo = osmtogeojson({
                ...waterData,
                elements: landmassSeparatorElements(waterData.elements ?? []),
            }) as FeatureCollection;
            const waterPolys = polygonFeaturesOnly(waterGeo);
            const waterLines = waterLineFeaturesOnly(waterGeo);
            if (waterPolys.length > 0 || waterLines.length > 0) {
                const landParts = deriveLandmassComponents(
                    territory,
                    waterPolys,
                    waterLines,
                );
                const picked = pickLandmassForPoint(
                    landParts,
                    latitude,
                    longitude,
                );
                if (picked) return picked;
            }
        } catch {
            // Fall back to island/admin approaches below.
        }
    }

    const header =
        timeoutDuration !== 0
            ? `[out:json][timeout:${timeoutDuration}]`
            : `[out:json]`;
    const query = `
${header};
is_in(${latitude}, ${longitude})->.a;
(
  rel(pivot.a)["place"="island"];
  way(pivot.a)["place"="island"];
  rel(pivot.a)["natural"="island"];
  way(pivot.a)["natural"="island"];
  rel(pivot.a)["natural"="islet"];
  way(pivot.a)["natural"="islet"];
);
out geom tags;
`;
    const data = await getOverpassData(
        query,
        "Finding landmass boundary...",
        CacheType.ZONE_CACHE,
    );
    const geo = osmtogeojson(data) as FeatureCollection;
    const island = chooseContainingOrLargestPolygon(
        polygonFeaturesOnly(geo),
        latitude,
        longitude,
    );
    if (island) return island;

    // Non-island fallback: county-ish boundary approximates mainland buckets.
    return (
        asPolygonFeature(
            await findAdminBoundary(latitude, longitude, 6, timeoutDuration),
        ) ??
        asPolygonFeature(
            await findAdminBoundary(latitude, longitude, 5, timeoutDuration),
        ) ??
        null
    );
};

/** Pinned Natural Earth 50m coast (public domain) when OSM bbox returns nothing. */
const NATURAL_EARTH_50M_COAST =
    "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_50m_coastline.geojson";

const COASTLINE_BBOX_PAD_DEG = 0.08;

function lineStringCoastFeatures(
    fc: FeatureCollection,
): Feature<LineString | MultiLineString>[] {
    const out: Feature<LineString | MultiLineString>[] = [];
    for (const f of fc.features) {
        const t = f.geometry?.type;
        if (t === "LineString" || t === "MultiLineString") {
            out.push(f as Feature<LineString | MultiLineString>);
        }
    }
    return out;
}

/**
 * OSM shorelines in the game bbox: sea/land {@code natural=coastline} plus
 * {@code waterway=riverbank} (tidal river banks, e.g. Hudson / East River).
 * Does **not** fetch {@code natural=water} polygons, so inland lakes (Central
 * Park, etc.) are not coastline for measuring.
 */
async function fetchCoastlineLinesOsmInBbox(
    bbox: BBox,
): Promise<FeatureCollection<LineString | MultiLineString>> {
    const [west, south, east, north] = bbox;
    const w = west - COASTLINE_BBOX_PAD_DEG;
    const s = south - COASTLINE_BBOX_PAD_DEG;
    const e = east + COASTLINE_BBOX_PAD_DEG;
    const n = north + COASTLINE_BBOX_PAD_DEG;
    const query = `
[out:json][timeout:90];
(
  way["natural"="coastline"](${s},${w},${n},${e});
  relation["natural"="coastline"](${s},${w},${n},${e});
  way["waterway"="riverbank"](${s},${w},${n},${e});
);
out geom;
`;
    const data = await getOverpassData(
        query,
        "Fetching shoreline (OSM) for measuring…",
        CacheType.ZONE_CACHE,
    );
    const geo = osmtogeojson(data) as FeatureCollection;
    const features = lineStringCoastFeatures(geo);
    return { type: "FeatureCollection", features };
}

async function fetchCoastlineNaturalEarthLines(): Promise<
    FeatureCollection<LineString | MultiLineString>
> {
    const base = import.meta.env.BASE_URL.replace(/\/?$/, "");
    const localPath = `${base}/coastline50.geojson`;
    let response = await cacheFetch(
        localPath,
        undefined,
        CacheType.PERMANENT_CACHE,
    );
    if (!response.ok) {
        response = await cacheFetch(
            NATURAL_EARTH_50M_COAST,
            "Fetching coastline data (fallback)…",
            CacheType.PERMANENT_CACHE,
        );
    }
    if (!response.ok) {
        return { type: "FeatureCollection", features: [] };
    }
    let data: unknown;
    try {
        data = await response.json();
    } catch {
        return { type: "FeatureCollection", features: [] };
    }
    const raw = data as FeatureCollection | Feature;
    const fc: FeatureCollection =
        raw.type === "FeatureCollection"
            ? raw
            : raw.type === "Feature"
              ? { type: "FeatureCollection", features: [raw] }
              : { type: "FeatureCollection", features: [] };
    return {
        type: "FeatureCollection",
        features: lineStringCoastFeatures(fc),
    };
}

/**
 * Line geometry for “distance to coastline” measuring: prefer OSM shoreline +
 * river banks in the current map extent; fall back to Natural Earth ocean coast
 * (or optional {@code public/coastline50.geojson}).
 */
export async function fetchCoastlinesForMeasuring(
    bbox: BBox,
): Promise<FeatureCollection<LineString | MultiLineString>> {
    const osm = await fetchCoastlineLinesOsmInBbox(bbox);
    if (osm.features.length > 0) {
        return osm;
    }
    return fetchCoastlineNaturalEarthLines();
}

const escapeOverpassRegex = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeLineRef = (value: string) =>
    value
        .trim()
        // Some feeds expose refs like "<7>" or wrap alphanumerics in
        // punctuation. Matching should use the semantic token.
        .replace(/^<+/, "")
        .replace(/>+$/, "");

const overpassLineRefClause = (lineRef: string) => {
    const escaped = escapeOverpassRegex(normalizeLineRef(lineRef));
    if (!escaped) return "";
    // Avoid broad character classes here: some public Overpass backends are
    // picky and can reject otherwise-valid regexes with 400 parser errors.
    // Match exact token or semicolon-separated token list.
    const tokenPattern = `(^${escaped}$|^${escaped};|;${escaped};|;${escaped}$)`;
    return `["ref"~"${tokenPattern}"]`;
};

const parseOsmRef = (
    osmRef: string,
): { type: "node" | "way" | "relation"; id: number } | null => {
    const [rawType, rawId] = String(osmRef ?? "").split("/");
    if (rawType !== "node" && rawType !== "way" && rawType !== "relation") {
        return null;
    }
    const id = Number(rawId);
    if (!Number.isFinite(id) || id <= 0) return null;
    return { type: rawType, id };
};

const lineOriginSetsQuery = (
    osmRef: string,
): { query: string; hasOriginWays: boolean } | null => {
    const parsed = parseOsmRef(osmRef);
    if (!parsed) return null;

    if (parsed.type === "node") {
        return {
            query: `
node(${parsed.id})->.origin_nodes;
`,
            hasOriginWays: false,
        };
    }
    if (parsed.type === "way") {
        return {
            query: `
way(${parsed.id})->.origin_ways;
node(w.origin_ways)->.origin_nodes;
`,
            hasOriginWays: true,
        };
    }
    return {
        query: `
relation(${parsed.id})->.origin_rel;
way(r.origin_rel)->.origin_ways;
node(r.origin_rel)->.origin_nodes;
`,
        hasOriginWays: true,
    };
};

/** Train-line queries are small; omit maxsize — public instances often 400 when maxsize exceeds their cap. */
const LINE_ROUTE_QUERY_SETTINGS = "[out:json][timeout:120]";

/** Station markers are often street-side; subway ways can sit farther away than 400 m. */
const TRAIN_LINE_NEAR_METERS = 1000;

const lineRoutesQuery = (
    originSets: string,
    hasOriginWays: boolean,
    routeTypeFilter: string,
    lineRefClause = "",
) => `
${LINE_ROUTE_QUERY_SETTINGS};
${originSets}
way(bn.origin_nodes)->.node_ways;
(
  rel(bn.origin_nodes)["type"="route"]["route"~"^(${routeTypeFilter})$"]${lineRefClause};
  ${hasOriginWays ? `rel(bw.origin_ways)["type"="route"]["route"~"^(${routeTypeFilter})$"]${lineRefClause};` : ""}
  rel(bw.node_ways)["type"="route"]["route"~"^(${routeTypeFilter})$"]${lineRefClause};
)->.line_route_rels;
(.line_route_rels;>;);
`;

const lineRoutesQueryByCoord = (
    latitude: number,
    longitude: number,
    routeTypeFilter: string,
    lineRefClause = "",
) => `
${LINE_ROUTE_QUERY_SETTINGS};
way(around:${TRAIN_LINE_NEAR_METERS},${latitude},${longitude})["railway"~"^(rail|subway|light_rail|tram|monorail|funicular)$"]->.near_ways;
(
  rel(bw.near_ways)["type"="route"]["route"~"^(${routeTypeFilter})$"]${lineRefClause};
)->.line_route_rels;
(.line_route_rels;>;);
`;

/**
 * OSM route relations expand to thousands of untagged track vertices. Hiding
 * zones use railway=station (and similar) nodes; intersecting with track
 * vertices almost always misses real stations for subway mapping.
 */
function isStopLikeStationNode(element: {
    type?: string;
    tags?: Record<string, string | undefined>;
}): boolean {
    if (element?.type !== "node") return false;
    const t = element.tags ?? {};
    const rw = t.railway;
    if (
        rw === "station" ||
        rw === "halt" ||
        rw === "tram_stop" ||
        rw === "stop"
    ) {
        return true;
    }
    if (t.subway === "yes" || t.light_rail === "yes" || t.tram === "yes") {
        return true;
    }
    const pt = t.public_transport;
    if (pt === "station" || pt === "stop_position" || pt === "stop") {
        return true;
    }
    if (t.train === "yes") return true;
    return false;
}

/**
 * Result of resolving stations on the same train line.
 *
 *  - `nodeIds`: OSM node ids of stop-like stations on this route. Used when
 *    the zone circle's `properties.id` is itself a `node/<id>` (the common
 *    case for `railway=station` zones).
 *  - `stops`: lat/lon + normalized name key for every stop-like node on the
 *    route. Used to match zone circles by spatial proximity (homonym-safe:
 *    "111 St" on the J in Richmond Hill is ~8 km from "111 St" on the 7 in
 *    Corona, so a small radius cleanly disambiguates) — and the name key is
 *    kept around for the GTFS-style fallback Set when the geometry is
 *    unavailable.
 */
export interface TrainLineRouteStop {
    lat: number;
    lon: number;
    nameKey: string;
}
export interface TrainLineStationMatchers {
    nodeIds: number[];
    stops: TrainLineRouteStop[];
}

export const trainLineNodeFinder = async (
    node: string,
    lineRef?: string,
    aroundLatLng?: { latitude: number; longitude: number },
): Promise<TrainLineStationMatchers> => {
    const empty: TrainLineStationMatchers = {
        nodeIds: [],
        stops: [],
    };
    const origin = lineOriginSetsQuery(node);
    if (!origin) return empty;
    // Build the line set from route relations directly connected to this
    // station node. Fallback to route relations on nearby rail ways because
    // some station points are mapped adjacent to (not on) track members.
    const routeTypeFilter = "subway|light_rail|train|tram|monorail|funicular";
    const lineRefClause = overpassLineRefClause(lineRef ?? "");

    const query = `${lineRoutesQuery(
        origin.query,
        origin.hasOriginWays,
        routeTypeFilter,
        lineRefClause,
    )}
out body;
`;
    const primaryPromise = getOverpassData(query, "Finding train lines...");
    const fallbackPromise =
        aroundLatLng == null
            ? null
            : getOverpassData(
                  `${lineRoutesQueryByCoord(
                      aroundLatLng.latitude,
                      aroundLatLng.longitude,
                      routeTypeFilter,
                      lineRefClause,
                  )}
out body;
`,
                  "Finding nearby train lines...",
              );

    const [primaryData, fallbackData] = await Promise.all([
        primaryPromise,
        fallbackPromise ?? Promise.resolve({ elements: [] as any[] }),
    ]);

    const nodeIds: number[] = [];
    const stops: TrainLineRouteStop[] = [];
    const seenNodeIds = new Set<number>();
    const collect = (elements: any[] | undefined) => {
        for (const element of elements ?? []) {
            if (!isStopLikeStationNode(element)) continue;
            if (
                typeof element.id === "number" &&
                !seenNodeIds.has(element.id)
            ) {
                seenNodeIds.add(element.id);
                nodeIds.push(element.id);
            }
            const lat =
                typeof element.lat === "number" ? element.lat : undefined;
            const lon =
                typeof element.lon === "number" ? element.lon : undefined;
            if (lat == null || lon == null) continue;
            const tags = element.tags ?? {};
            const rawName = tags["name:en"] || tags.name || "";
            const nameKey = rawName ? stationNameMatchKey(String(rawName)) : "";
            stops.push({ lat, lon, nameKey });
        }
    };

    // Union graph- and geography-based hits. The nearest railway=station OSM
    // node is often tied to one mode (e.g. LIRR); subway routes may only appear
    // via nearby railway=subway ways unless we always merge the around: query.
    collect(primaryData.elements);
    collect(fallbackData.elements);

    return { nodeIds, stops };
};

export const trainLineRefsForStation = async (
    node: string,
    aroundLatLng?: { latitude: number; longitude: number },
): Promise<string[]> => {
    const origin = lineOriginSetsQuery(node);
    if (!origin) return [];
    const routeTypeFilter = "subway|light_rail|train|tram|monorail|funicular";
    const query = `${lineRoutesQuery(
        origin.query,
        origin.hasOriginWays,
        routeTypeFilter,
    )}
out tags;
`;

    const primaryPromise = getOverpassData(
        query,
        "Finding train line options...",
    );
    const fallbackPromise =
        aroundLatLng == null
            ? null
            : getOverpassData(
                  `${lineRoutesQueryByCoord(
                      aroundLatLng.latitude,
                      aroundLatLng.longitude,
                      routeTypeFilter,
                  )}
out tags;
`,
                  "Finding nearby train line options...",
              );

    const [primaryData, fallbackData] = await Promise.all([
        primaryPromise,
        fallbackPromise ?? Promise.resolve({ elements: [] as any[] }),
    ]);

    const refs = new Set<string>();
    const ROUTE_REF_TAG_KEYS = [
        "ref",
        "ref:MTA",
        "ref:US:NYCT",
        "nyc_subway:route",
    ] as const;
    const collectRefs = (elements: any[] = []) => {
        for (const element of elements) {
            if (element?.type !== "relation") continue;
            const tags = element.tags ?? {};
            for (const key of ROUTE_REF_TAG_KEYS) {
                const rawRef = String(tags[key] ?? "").trim();
                if (!rawRef) continue;
                const pieces = rawRef
                    .split(/[;,/]/)
                    .map((part) => normalizeLineRef(part))
                    .filter(Boolean);
                for (const ref of pieces) refs.add(ref);
            }
        }
    };

    collectRefs(primaryData.elements ?? []);
    collectRefs(fallbackData.elements ?? []);

    return [...refs].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true }),
    );
};

export const findPlacesInZone = async (
    filter: string,
    loadingText?: string,
    searchType:
        | "node"
        | "way"
        | "relation"
        | "nwr"
        | "nw"
        | "wr"
        | "nr"
        | "area" = "nwr",
    outType: "center" | "geom" = "center",
    alternatives: string[] = [],
    timeoutDuration: number = 0,
    /**
     * When false (default), drop elements whose center lies outside
     * {@link playableTerritoryUnion}. Airport Voronoi / nearest-airport
     * matching needs all metro IATA aerodromes in the query polygon; a hub
     * can sit just outside the holed playable mask while still defining the
     * correct catchment split for stations inside the mask.
     */
    skipPlayableTerritoryFilter = false,
) => {
    const $polyGeoJSON = polyGeoJSON.get();
    const jsonHeader =
        timeoutDuration !== 0
            ? `[out:json][timeout:${timeoutDuration}][maxsize:536870912]`
            : `[out:json]`;

    let data: { elements?: any[] };

    if ($polyGeoJSON) {
        const selectors = polyClausesForOverpass($polyGeoJSON).flatMap((poly) =>
            [filter, ...alternatives].map(
                (f) => `${searchType}${f}(poly:"${poly}");`,
            ),
        );
        const query = `
${jsonHeader};
(
${selectors.join("\n")}
);
out ${outType};
`;
        data = await getOverpassData(query, loadingText, CacheType.ZONE_CACHE);
    } else {
        const primaryLocation = mapGeoLocation.get();
        const additionalLocations = additionalMapGeoLocations
            .get()
            .filter((entry) => entry.added)
            .map((entry) => entry.location);
        const allLocations = [primaryLocation, ...additionalLocations];

        if (allLocations.length >= MULTI_AREA_SPLIT_THRESHOLD) {
            const header =
                timeoutDuration !== 0
                    ? `[out:json][timeout:${timeoutDuration}][maxsize:536870912];`
                    : `[out:json][maxsize:536870912];`;

            const runSplit = async () => {
                const queries = allLocations.map((loc) => {
                    const relationToAreaBlocks = `relation(${loc.properties.osm_id});map_to_area->.region0;`;
                    const regionVar = `area.region0`;
                    const altQueries =
                        alternatives.length > 0
                            ? alternatives
                                  .map(
                                      (alt) =>
                                          `${searchType}${alt}(${regionVar});`,
                                  )
                                  .join("\n")
                            : "";
                    return `
${header}
${relationToAreaBlocks}
(
            ${searchType}${filter}(${regionVar});
            ${altQueries}
);
out ${outType};
`;
                });

                return {
                    elements: dedupeOsmElements(
                        await fetchRegionQueries(queries),
                    ),
                };
            };

            data = loadingText
                ? await toast.promise(runSplit(), { pending: loadingText })
                : await runSplit();
        } else if (alternatives.length > 0) {
            // One query per place type: a country-sized area with several
            // types (stations + halts + ferries in Italy) runs ~100 s as one
            // query, past mirror gateway timeouts. Each part is also cached
            // on its own, so adding a type later fetches only that type.
            const relationToAreaBlocks = allLocations
                .map(
                    (loc, idx) =>
                        `relation(${loc.properties.osm_id});map_to_area->.region${idx};`,
                )
                .join("\n");
            const queries = [filter, ...alternatives].map(
                (f) => `
${jsonHeader};
${relationToAreaBlocks}
(
${allLocations.map((_, idx) => `${searchType}${f}(area.region${idx});`).join("\n")}
);
out ${outType};
`,
            );
            const runParts = async () => {
                const epoch = currentCancelEpoch();
                const elements: any[] = [];
                let remark: string | undefined;
                for (let i = 0; i < queries.length; i++) {
                    if (i > 0)
                        await delayUnlessCancelled(MULTI_AREA_CHUNK_GAP_MS);
                    if (wasCancelledSince(epoch)) break;
                    const part = await getOverpassData(
                        queries[i]!,
                        undefined,
                        CacheType.ZONE_CACHE,
                        0,
                        epoch,
                    );
                    elements.push(...(part.elements ?? []));
                    // Keep a failed part's remark, so callers know the
                    // result is incomplete rather than empty.
                    remark ??= (part as { remark?: string }).remark;
                }
                return { elements: dedupeOsmElements(elements), remark };
            };
            data = loadingText
                ? await toast.promise(runParts(), { pending: loadingText })
                : await runParts();
        } else {
            const relationToAreaBlocks = allLocations
                .map((loc, idx) => {
                    const regionVar = `.region${idx}`;
                    return `relation(${loc.properties.osm_id});map_to_area->${regionVar};`;
                })
                .join("\n");
            const searchBlocks = allLocations
                .map((_, idx) => {
                    const regionVar = `area.region${idx}`;
                    const altQueries =
                        alternatives.length > 0
                            ? alternatives
                                  .map(
                                      (alt) =>
                                          `${searchType}${alt}(${regionVar});`,
                                  )
                                  .join("\n")
                            : "";
                    return `
            ${searchType}${filter}(${regionVar});
            ${altQueries}
          `;
                })
                .join("\n");
            const query = `
        ${jsonHeader};
        ${relationToAreaBlocks}
        (
        ${searchBlocks}
        );
        out ${outType};
        `;
            data = await getOverpassData(
                query,
                loadingText,
                CacheType.ZONE_CACHE,
            );
        }
    }
    if (!data.elements) {
        data.elements = [];
    }

    const subtractedEntries = additionalMapGeoLocations
        .get()
        .filter((e) => !e.added);
    const subtractedPolygons = subtractedEntries.map((entry) => entry.location);
    if (subtractedPolygons.length > 0 && data.elements.length > 0) {
        const turfPolys = await Promise.all(
            subtractedPolygons.map(
                async (location) =>
                    turf.combine(
                        await determineGeoJSON(
                            location.properties.osm_id.toString(),
                            location.properties.osm_type,
                        ),
                    ).features[0],
            ),
        );
        data.elements = data.elements.filter((el: any) => {
            const lon = el.center ? el.center.lon : el.lon;
            const lat = el.center ? el.center.lat : el.lat;
            if (typeof lon !== "number" || typeof lat !== "number")
                return false;
            const pt = turf.point([lon, lat]);
            return !turfPolys.some((poly) =>
                turf.booleanPointInPolygon(pt, poly as any),
            );
        });
    }
    if (!skipPlayableTerritoryFilter) {
        data.elements = filterOsmElementsToPlayableTerritory(
            data.elements,
            playableTerritoryUnion.get(),
        );
    }
    return data as { elements: any[]; remark?: string };
};

/**
 * Return the set of OSM node IDs that are members of heritage /
 * tourist / preserved / abandoned railway ways within the current
 * scope.
 *
 * We use this to post-filter station lists when the user opts to
 * exclude heritage railways — stations themselves almost never carry
 * the relevant tags (they usually look like a normal
 * `railway=station`), but the way they sit on does. Node-level
 * filtering in the Overpass query isn't sufficient for this.
 *
 * Cached under ZONE_CACHE so toggling the option (or editing questions)
 * doesn't re-hit the network.
 */
function heritageNodeIdsFromElements(elements: any[] | undefined): Set<number> {
    const ids = new Set<number>();
    for (const el of elements ?? []) {
        if (el.type === "node" && typeof el.id === "number") {
            ids.add(el.id);
        }
    }
    return ids;
}

export const findHeritageRailwayMemberNodeIds = async (): Promise<
    Set<number>
> => {
    const $polyGeoJSON = polyGeoJSON.get();

    // The candidate "non-active heritage" railway way tags. We pick up
    // member nodes of any way matching one of these; those nodes are
    // then dropped from the station list.
    const wayFilters = [
        '["railway:preserved"="yes"]',
        '["railway"]["usage"="tourism"]',
        '["railway"="abandoned"]',
        '["railway"="disused"]',
        '["railway"="heritage"]',
    ];

    const heritageQuery = (scopeBlock: string) => `
[out:json][timeout:120][maxsize:536870912];
(
${scopeBlock}
)->.heritage_ways;
node(w.heritage_ways);
out ids;
`;

    if ($polyGeoJSON) {
        const scopeBlock = polyClausesForOverpass($polyGeoJSON)
            .flatMap((poly) =>
                wayFilters.map((f) => `way${f}(poly:"${poly}");`),
            )
            .join("\n");
        const data = await getOverpassData(
            heritageQuery(scopeBlock),
            "Finding heritage railway lines...",
            CacheType.ZONE_CACHE,
        );
        return heritageNodeIdsFromElements(data.elements);
    }

    const primaryLocation = mapGeoLocation.get();
    const additionalLocations = additionalMapGeoLocations
        .get()
        .filter((entry) => entry.added)
        .map((entry) => entry.location);
    const allLocations = [primaryLocation, ...additionalLocations];

    if (allLocations.length >= MULTI_AREA_SPLIT_THRESHOLD) {
        const runSplit = async () => {
            const queries = allLocations.map((loc) => {
                const scope = wayFilters
                    .map((f) => `way${f}(area.r0);`)
                    .join("\n");
                return `
[out:json][timeout:120][maxsize:536870912];
relation(${loc.properties.osm_id});map_to_area->.r0;
(
${scope}
)->.heritage_ways;
node(w.heritage_ways);
out ids;
`;
            });

            return heritageNodeIdsFromElements(
                await fetchRegionQueries(queries),
            );
        };

        return toast.promise(runSplit(), {
            pending: "Finding heritage railway lines...",
        });
    }

    const areaBlocks = allLocations
        .map(
            (loc, idx) =>
                `relation(${loc.properties.osm_id});map_to_area->.region${idx};`,
        )
        .join("\n");
    const searchBlocks = allLocations
        .flatMap((_loc, idx) =>
            wayFilters.map((f) => `way${f}(area.region${idx});`),
        )
        .join("\n");
    const scopeBlock = `${areaBlocks}\n${searchBlocks}`;

    const data = await getOverpassData(
        heritageQuery(scopeBlock),
        "Finding heritage railway lines...",
        CacheType.ZONE_CACHE,
    );

    return heritageNodeIdsFromElements(data.elements);
};

/**
 * A bus stop node together with the set of distinct bus lines serving it.
 * Lines are collected from two sources and unioned:
 *   1. `route=bus` / `route=trolleybus` relations that reference the node
 *      as a member (deduped by `ref` so the two directional relations of a
 *      line count once), and
 *   2. the stop's own `route_ref` tag ("B41;B44;B46"), which many mappers
 *      maintain even where route relations are incomplete.
 */
export interface BusStopWithLines {
    id: string;
    lat: number;
    lon: number;
    name?: string;
    lines: string[];
}

const busLineKeyFromRelation = (tags: Record<string, any>): string => {
    const ref = String(tags?.ref ?? "").trim();
    if (ref) return ref.toUpperCase();
    const name = String(tags?.name ?? "").trim();
    return name;
};

const busStopsFromElements = (
    elements: any[] | undefined,
): BusStopWithLines[] => {
    const stops = new Map<
        number,
        BusStopWithLines & { lineSet: Set<string> }
    >();
    const relations: any[] = [];

    for (const el of elements ?? []) {
        if (el?.type === "relation") {
            relations.push(el);
            continue;
        }
        if (el?.type !== "node") continue;
        if (typeof el.lat !== "number" || typeof el.lon !== "number") continue;
        if (stops.has(el.id)) continue;
        const tags = el.tags ?? {};
        const lineSet = new Set<string>();
        // route_ref is semicolon/comma-delimited line refs on the stop itself.
        const routeRef = String(tags.route_ref ?? "").trim();
        if (routeRef) {
            for (const piece of routeRef.split(/[;,]/)) {
                const key = piece.trim().toUpperCase();
                if (key) lineSet.add(key);
            }
        }
        stops.set(el.id, {
            id: `node/${el.id}`,
            lat: el.lat,
            lon: el.lon,
            name: tags["name:en"] || tags.name || undefined,
            lines: [],
            lineSet,
        });
    }

    for (const rel of relations) {
        const key = busLineKeyFromRelation(rel.tags ?? {});
        if (!key) continue;
        for (const member of rel.members ?? []) {
            if (member?.type !== "node") continue;
            const stop = stops.get(member.ref);
            if (stop) stop.lineSet.add(key);
        }
    }

    return [...stops.values()].map(({ lineSet, ...stop }) => ({
        ...stop,
        lines: [...lineSet].sort((a, b) =>
            a.localeCompare(b, undefined, { numeric: true }),
        ),
    }));
};

/** Stop selectors for the bus-hub query; every bus-served node flavor. */
const BUS_STOP_FILTERS = [
    '["highway"="bus_stop"]',
    '["public_transport"="platform"]["bus"="yes"]',
    '["public_transport"="stop_position"]["bus"="yes"]',
];

const busHubQuery = (stopBlock: string) => `
[out:json][timeout:240][maxsize:536870912];
(
${stopBlock}
)->.bus_stops;
rel(bn.bus_stops)["type"="route"]["route"~"^(bus|trolleybus)$"];
out body;
.bus_stops out body;
`;

/**
 * Fetch every bus stop in the current game scope along with the bus lines
 * serving it. Relations come back with their full member lists (`out body`)
 * so we can attribute lines to stops client-side; the response is chunky
 * but cached under ZONE_CACHE like the station query.
 */
export const findBusStopsWithLinesInZone = async (): Promise<
    BusStopWithLines[]
> => {
    const $polyGeoJSON = polyGeoJSON.get();

    if ($polyGeoJSON) {
        const stopBlock = polyClausesForOverpass($polyGeoJSON)
            .flatMap((poly) =>
                BUS_STOP_FILTERS.map((f) => `node${f}(poly:"${poly}");`),
            )
            .join("\n");
        const data = await getOverpassData(
            busHubQuery(stopBlock),
            "Finding bus stops and lines...",
            CacheType.ZONE_CACHE,
        );
        return busStopsFromElements(data.elements);
    }

    const primaryLocation = mapGeoLocation.get();
    const additionalLocations = additionalMapGeoLocations
        .get()
        .filter((entry) => entry.added)
        .map((entry) => entry.location);
    const allLocations = [primaryLocation, ...additionalLocations];

    const queryForLocation = (osmId: number | string) => {
        const stopBlock = BUS_STOP_FILTERS.map(
            (f) => `node${f}(area.r0);`,
        ).join("\n");
        return `
[out:json][timeout:240][maxsize:536870912];
relation(${osmId});map_to_area->.r0;
(
${stopBlock}
)->.bus_stops;
rel(bn.bus_stops)["type"="route"]["route"~"^(bus|trolleybus)$"];
out body;
.bus_stops out body;
`;
    };

    const runAll = async () => {
        const queries = allLocations.map((loc) =>
            queryForLocation(loc.properties.osm_id),
        );
        return busStopsFromElements(
            dedupeOsmElements(await fetchRegionQueries(queries)),
        );
    };

    return toast.promise(runAll(), {
        pending: "Finding bus stops and lines...",
    });
};

export const findPlacesSpecificInZone = async (
    location: `${QuestionSpecificLocation}`,
) => {
    const locations = (
        await findPlacesInZone(
            location,
            `Finding ${
                location === '["brand:wikidata"="Q38076"]'
                    ? "McDonald's"
                    : "7-Elevens"
            }...`,
        )
    ).elements;
    return turf.featureCollection(
        locations.map((x: any) =>
            turf.point([
                x.center ? x.center.lon : x.lon,
                x.center ? x.center.lat : x.lat,
            ]),
        ),
    );
};

export const nearestToQuestion = async (
    question: HomeGameMatchingQuestions | HomeGameMeasuringQuestions,
) => {
    let radius = 30;
    let instances: any = { features: [] };
    while (instances.features.length === 0) {
        instances = await findTentacleLocations(
            {
                lat: question.lat,
                lng: question.lng,
                radius: radius,
                unit: "miles",
                location: false,
                locationType: question.type,
                drag: false,
                color: "black",
                collapsed: false,
            },
            "Finding matching locations...",
        );
        radius += 30;
    }
    const questionPoint = turf.point([question.lng, question.lat]);
    return turf.nearestPoint(questionPoint, instances as any);
};

export const determineMapBoundaries = async (
    opts: DetermineGeoJSONOptions = {},
) => {
    const locations = [
        {
            location: mapGeoLocation.get(),
            added: true,
            base: true,
        },
        ...additionalMapGeoLocations.get(),
    ];

    // Nominatim load discipline (usage policy: ≤1 req/s, identifying UA —
    // https://operations.osmfoundation.org/policies/nominatim/):
    //   1. BATCH: one /lookup request covers every region (up to Nominatim's
    //      50-id cap) instead of one request per location. A 7-region game on
    //      a cold cache is 1 request, not 7 — the per-location burst is what
    //      previously tripped the policy and blanked the territory.
    //   2. SEQUENTIAL fallback: regions the batch missed go one at a time
    //      (never the old Promise.all burst), each landing in PERMANENT_CACHE
    //      so the cost is paid once per region, ever.
    const batched = opts.forceDetailed
        ? new Map<string, any>()
        : await fetchNominatimBoundariesBatch(
              locations.map((l) => ({
                  osmId: l.location.properties.osm_id.toString(),
                  osmTypeLetter: l.location.properties.osm_type,
              })),
              "Loading map data...",
          );

    // When the batch demonstrably worked (returned at least one polygon), a ref
    // it didn't return means Nominatim genuinely has no polygon for that region
    // — so skip the redundant single-ref Nominatim lookup determineGeoJSON would
    // otherwise do and go straight to Overpass (forceDetailed bypasses Nominatim
    // and runs the identical `out geom` query). If the batch came back empty
    // (single-region path, or a transient batch failure), keep the normal
    // per-ref flow so its Nominatim attempt can still resolve/recover.
    const batchSucceeded = batched.size > 0;
    const mapGeoDatum: { added: boolean; data: any }[] = [];
    for (const location of locations) {
        const ref = `${location.location.properties.osm_type}${location.location.properties.osm_id}`;
        const batchedData = batched.get(ref);
        let data = batchedData;
        if (!data) {
            const perRegionOpts = batchSucceeded
                ? { ...opts, forceDetailed: true }
                : opts;
            data = await determineGeoJSON(
                location.location.properties.osm_id.toString(),
                location.location.properties.osm_type,
                perRegionOpts,
            );
        }
        mapGeoDatum.push({ added: location.added, data });
    }

    let mapGeoData = turf.featureCollection([
        safeUnion(
            turf.featureCollection(
                mapGeoDatum
                    .filter((x) => x.added)
                    .flatMap((x) => x.data.features),
            ) as any,
        ),
    ]);

    const differences = mapGeoDatum.filter((x) => !x.added).map((x) => x.data);

    if (differences.length > 0) {
        mapGeoData = turf.featureCollection([
            turf.difference(
                turf.featureCollection([
                    mapGeoData.features[0],
                    ...differences.flatMap((x) => x.features),
                ]),
            )!,
        ]);
    }

    if (turf.coordAll(mapGeoData).length > 10000) {
        turf.simplify(mapGeoData, {
            tolerance: 0.0005,
            highQuality: true,
            mutate: true,
        });
    }

    return turf.combine(mapGeoData) as FeatureCollection<MultiPolygon>;
};
