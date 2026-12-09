import * as turf from "@turf/turf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StationPlace } from "@/maps/api";
import {
    stationsByCentrality,
    topSpots,
} from "@/maps/geo-utils/centralStation";
import { areaPolygons, mergedOutlines } from "@/maps/geo-utils/operators";
import { hasTrainsThatDay, inManhattan } from "@/maps/geo-utils/trainService";

const square = (west: number, south: number, size = 1) =>
    turf.bboxPolygon([west, south, west + size, south + size]);
const station = (name: string, lng: number, lat: number): StationPlace => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [lng, lat] },
    properties: { id: name, name },
});

describe("stationsByCentrality", () => {
    const names = (ranked: ReturnType<typeof stationsByCentrality>) =>
        ranked.map((r) => r.place.properties.name);

    it("uses average distance to the other stations, not the map center", () => {
        const ranked = stationsByCentrality(
            turf.featureCollection([square(0, 0)]),
            [
                station("cluster a", 0.1, 0.1),
                station("cluster b", 0.12, 0.1),
                station("cluster c", 0.14, 0.1),
                station("map center", 0.5, 0.5),
                station("outside", 1.2, 0.5),
            ],
        );
        expect(names(ranked)[0]).toBe("cluster b");
        expect(names(ranked).at(-1)).toBe("map center");
        expect(names(ranked)).not.toContain("outside");
        expect(ranked[0].minutes).toBeNull();
    });

    it("uses train time, not distance, on the NYC train network", () => {
        // Greenpoint Av is nearest to the rest on the map, but only has the G.
        const ranked = stationsByCentrality(
            turf.featureCollection([square(-74.5, 40.2)]),
            [
                station("Greenpoint Av", -73.95445, 40.73135),
                station("Union Sq", -73.98957, 40.73467),
                station("Atlantic Av", -73.97768, 40.68436),
                station("125 St", -73.93759, 40.80414),
                station("Jackson Hts", -73.89134, 40.74664),
                station("Broadway Junction", -73.90526, 40.67833),
                station("Not a train station", -73.85, 40.79),
            ],
        );
        const byTime = names(
            [...ranked].sort((a, b) => a.minutes! - b.minutes!),
        );
        expect(byTime.indexOf("Union Sq")).toBeLessThan(
            byTime.indexOf("Greenpoint Av"),
        );
        expect(byTime).not.toContain("Not a train station");
    });

    it("measures distance along the tracks", () => {
        // About 1.8 miles apart on the map, further by train via Queens.
        const [{ miles }] = stationsByCentrality(
            turf.featureCollection([square(-74.5, 40.2)]),
            [
                station("Greenpoint Av", -73.95445, 40.73135),
                station("Grand Central", -73.97678, 40.75177),
            ],
        );
        expect(miles).toBeGreaterThan(2);
        expect(miles).toBeLessThan(5);
    });

    it("keeps the pin on the trains when a complex has two", () => {
        const ranked = stationsByCentrality(
            turf.featureCollection([square(-74.5, 40.2)]),
            [
                // ~0.18 mi north of the platforms, and first in the list.
                station("Union Sq", -73.98957, 40.73767),
                station("Union Sq", -73.98957, 40.73527),
                station("Atlantic Av", -73.97768, 40.68436),
                station("125 St", -73.93759, 40.80414),
            ],
        );
        expect(names(ranked)).toContain("Union Sq");
        expect(ranked).toHaveLength(3);
    });

    it("accepts a pasted area with points in it, or a single feature", () => {
        const places = [station("a", 0.5, 0.5), station("b", 0.6, 0.5)];
        const mixed = turf.featureCollection<any>([
            square(0, 0),
            turf.point([0.5, 0.5]),
        ]);
        expect(stationsByCentrality(mixed, places)).toHaveLength(2);
        expect(stationsByCentrality(square(0, 0) as any, places)).toHaveLength(
            2,
        );
    });

    it("lists a spot once even when its names differ", () => {
        const ranked = stationsByCentrality(
            turf.featureCollection([square(0, 0)]),
            [
                station("Union Square", 0.5, 0.5),
                station("14th St-Union Square", 0.501, 0.5),
                station("far", 0.8, 0.5),
            ],
        );
        expect(ranked).toHaveLength(3);
        expect(names(topSpots(ranked, 3))).toHaveLength(2);
    });

    it("rides LIRR and Metro-North where they are faster", () => {
        const average = (...places: StationPlace[]) =>
            stationsByCentrality(
                turf.featureCollection([square(-74.5, 40.2)]),
                places,
            )[0].minutes!;
        // Penn to Jamaica is ~20 min by LIRR and ~35 by E train, plus waits.
        const jamaica = average(
            station("Penn", -73.99358, 40.75058),
            station("Jamaica", -73.80826, 40.69961),
        );
        expect(jamaica).toBeGreaterThan(18);
        expect(jamaica).toBeLessThan(32);
        // Fordham (Metro-North) to Grand Central is ~20 min.
        const fordham = average(
            station("Grand Central", -73.97706, 40.753),
            station("Fordham", -73.8909, 40.8615),
        );
        expect(fordham).toBeGreaterThan(15);
        expect(fordham).toBeLessThan(42);
    });

    it("counts a station complex once", () => {
        const ranked = stationsByCentrality(
            turf.featureCollection([square(0, 0)]),
            [
                station("Union Sq", 0.5, 0.5),
                station("Union Sq", 0.501, 0.5),
                station("86 St", 0.2, 0.5),
                station("86 St", 0.8, 0.5),
            ],
        );
        expect(names(ranked)).toEqual(["Union Sq", "86 St", "86 St"]);
    });

    it("handles no area and a single station", () => {
        const only = station("a", 0.5, 0.5);
        expect(
            stationsByCentrality(turf.featureCollection([]), [only]),
        ).toEqual([]);
        expect(
            stationsByCentrality(turf.featureCollection([square(0, 0)]), [
                only,
            ])[0].miles,
        ).toBe(0);
    });
});

describe("hasTrainsThatDay", () => {
    // A normal Saturday: no weekend LIRR at Long Island City or Hunterspoint
    // Av, while the 7 still stops at Vernon Blvd and Hunters Point Av next door.
    it("drops closed stations and keeps open ones next to them", () => {
        const served = (lng: number, lat: number) =>
            hasTrainsThatDay(station("x", lng, lat));
        expect(served(-73.95764, 40.74134)).toBe(false); // Long Island City (LIRR)
        expect(served(-73.94679, 40.74239)).toBe(false); // Hunterspoint Av (LIRR)
        expect(served(-73.94892, 40.74222)).toBe(true); // Hunters Point Av (7)
        expect(served(-73.95358, 40.74263)).toBe(true); // Vernon Blvd (7)
        expect(served(-73.98957, 40.73467)).toBe(true); // Union Sq
    });

    it("keeps places that aren't on the subway or railroads", () => {
        expect(hasTrainsThatDay(station("x", 0.5, 0.5))).toBe(true);
    });
});

describe("sharing the train-service filter", () => {
    it("is in the share payload only while it is on", async () => {
        const { hidingZone, servedStationsDate } =
            await import("@/lib/context");
        servedStationsDate.set("20261205");
        expect(hidingZone.get()).toHaveProperty(
            "servedStationsDate",
            "20261205",
        );
        servedStationsDate.set(null);
        expect(hidingZone.get()).not.toHaveProperty("servedStationsDate");
    });
});

describe("inManhattan", () => {
    it.each([
        ["South Ferry", -74.013664, 40.702068, true],
        ["1 Av (L)", -73.981628, 40.730953, true],
        ["Roosevelt Island", -73.95326, 40.759145, true],
        ["125 St (4/5/6)", -73.937594, 40.804138, true],
        ["Inwood-207 St", -73.919899, 40.868072, true],
        ["York St, Brooklyn", -73.986751, 40.701397, false],
        ["Vernon-Jackson, Queens", -73.953581, 40.742626, false],
        ["3 Av-138 St, Bronx", -73.926138, 40.810476, false],
        ["Yankee Stadium, Bronx", -73.925831, 40.827994, false],
        ["231 St, Bronx", -73.904834, 40.878856, false],
        ["Hoboken, NJ", -74.0279, 40.7349, false],
    ])("%s", (name, lng, lat, expected) => {
        expect(inManhattan(station(name, lng, lat))).toBe(expected);
    });
});

describe("mergedOutlines", () => {
    it("joins overlapping shapes and keeps separate ones apart", () => {
        const area = (...shapes: ReturnType<typeof square>[]) =>
            mergedOutlines(shapes);
        expect(area()).toEqual([]);
        expect(area(square(0, 0, 4), square(1, 1, 2))).toHaveLength(1);
        const [joined, ...rest] = area(square(0, 0, 2), square(1, 1, 2));
        expect(rest).toEqual([]);
        expect(turf.booleanPointInPolygon([0.5, 0.5], joined)).toBe(true);
        expect(turf.booleanPointInPolygon([2.5, 2.5], joined)).toBe(true);
        expect(area(square(0, 0), square(5, 5))).toHaveLength(2);
    });

    it("uses only the polygons of a pasted area", () => {
        const point = turf.point([0.5, 0.5]);
        const line = turf.lineString([
            [0, 0],
            [1, 1],
        ]);
        const shape = square(0, 0);
        const mixed = turf.featureCollection<any>([shape, point, line]);
        expect(areaPolygons(mixed)).toEqual([shape]);
        expect(areaPolygons(shape)).toEqual([shape]);
        expect(areaPolygons(point)).toEqual([]);
    });
});

describe("polyClausesForOverpass", () => {
    it("keeps each drawn shape as its own ring", async () => {
        const { polyClausesForOverpass } = await import("@/maps/api/overpass");
        const two = turf.featureCollection([square(0, 0), square(5, 5)]);
        expect(polyClausesForOverpass(two)).toHaveLength(2);
        const multi = turf.combine(two) as any;
        expect(polyClausesForOverpass(multi)).toEqual(
            polyClausesForOverpass(two),
        );
        expect(polyClausesForOverpass(two)[0]).toBe("0 0 0 1 1 1 1 0 0 0");
    });
});

describe("overpassFetchStickyOrRace", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
    });
    afterEach(() => vi.useRealTimers());

    const never = () => new Promise<Response>(() => {});
    const load = async () => {
        const { overpassFetchStickyOrRace: race } =
            await import("@/maps/api/overpass");
        const { OVERPASS_INTERPRETER_URLS: urls } =
            await import("@/maps/api/constants");
        return { race, urls };
    };

    it("asks only the last good mirror while it stays quick", async () => {
        const { race, urls } = await load();
        await race((u) =>
            u === urls[1] ? Promise.resolve(new Response("a")) : never(),
        );
        const asked: string[] = [];
        await race(async (u) => {
            asked.push(u);
            return new Response("b");
        });
        expect(asked).toEqual([urls[1]]);
    });

    it("races the other mirrors when the last good one hangs", async () => {
        const { race, urls } = await load();
        await race((u) =>
            u === urls[0] ? Promise.resolve(new Response("a")) : never(),
        );
        const asked: string[] = [];
        const result = race((u) => {
            asked.push(u);
            return u === urls[2] ? Promise.resolve(new Response("b")) : never();
        });
        await vi.advanceTimersByTimeAsync(24_000);
        expect(asked).toEqual([urls[0]]);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await (await result).text()).toBe("b");
        // The hung request keeps its one slot; it isn't sent twice.
        expect(asked.filter((u) => u === urls[0])).toHaveLength(1);
    });

    it("re-asks a busy mirror without waiting for hung ones", async () => {
        const { race, urls } = await load();
        let tries = 0;
        const result = race(async (u) => {
            if (u !== urls[3]) return never();
            return ++tries === 1
                ? new Response("", { status: 502 })
                : new Response("ok");
        });
        await vi.advanceTimersByTimeAsync(4_000);
        expect((await result).ok).toBe(true);
        expect(tries).toBe(2);
    });

    it("stops waiting on busy mirrors as soon as the user cancels", async () => {
        const { race, urls } = await load();
        const { cancelInFlightRequests } = await import("@/maps/api/cache");
        let tries = 0;
        const result = race(async () => {
            tries++;
            return new Response("", { status: 503 });
        });
        await vi.advanceTimersByTimeAsync(1_000);
        cancelInFlightRequests();
        expect((await result).status).toBe(503);
        expect(tries).toBe(urls.length);
    });

    it("doesn't re-ask a mirror that rate-limited us", async () => {
        const { race, urls } = await load();
        let tries = 0;
        const result = await race(async () => {
            tries++;
            return new Response("", { status: 429 });
        });
        expect(result.status).toBe(429);
        expect(tries).toBe(urls.length);
    });

    it("doesn't race the other mirrors after a cancel", async () => {
        const { race, urls } = await load();
        const { cancelInFlightRequests } = await import("@/maps/api/cache");
        await race((u) =>
            u === urls[0] ? Promise.resolve(new Response("a")) : never(),
        );
        const asked: string[] = [];
        const result = await race(async (u) => {
            asked.push(u);
            cancelInFlightRequests();
            return new Response("", { status: 599 });
        });
        expect(result.status).toBe(599);
        expect(asked).toEqual([urls[0]]);
    });

    it("gives up once every mirror has stayed busy", async () => {
        const { race, urls } = await load();
        let tries = 0;
        const result = race(async () => {
            tries++;
            return new Response("", { status: 503 });
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await result).status).toBe(503);
        expect(tries).toBe(urls.length * 2);
    });
});

describe("fetchRegionQueries", () => {
    beforeEach(() => vi.resetModules());
    afterEach(() => vi.unstubAllGlobals());

    const run = async (cancelAfterFirst: boolean) => {
        const { fetchRegionQueries } = await import("@/maps/api/overpass");
        const { cancelInFlightRequests } = await import("@/maps/api/cache");
        const regions = new Set<string>();
        vi.stubGlobal("caches", {
            open: async () => ({
                match: async () => undefined,
                put: async () => {},
                delete: async () => true,
            }),
        });
        vi.stubGlobal("fetch", async (url: string) => {
            const text = decodeURIComponent(decodeURIComponent(String(url)));
            const id = text.match(/region-(\d)/)![1];
            regions.add(id);
            if (cancelAfterFirst) {
                cancelInFlightRequests();
                throw new DOMException("cancelled", "AbortError");
            }
            return Response.json({ elements: [{ type: "node", id: +id }] });
        });
        const elements = await fetchRegionQueries(
            [1, 2, 3, 4, 5].map((n) => `region-${n}`),
        );
        return { regions, elements };
    };

    it("collects every region's elements", async () => {
        const { elements } = await run(false);
        expect(elements.map((e) => e.id).sort()).toEqual([1, 2, 3, 4, 5]);
    });

    it("sends no further regions after a cancel", async () => {
        const { regions, elements } = await run(true);
        expect(elements).toEqual([]);
        expect([...regions].every((id) => id === "1" || id === "2")).toBe(true);
    });
});

describe("unusable answers sent with status 200", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const errorPage = () =>
        new Response('<?xml version="1.0" encoding="UTF-8"?><html></html>', {
            headers: { "content-type": "text/html; charset=utf-8" },
        });

    /** What lz4 and z really send when a query hits its limits. */
    const cutShort = () =>
        new Response(
            `{"elements": [{"type":"node","id":1}],
"remark": "runtime error: Query timed out in \\"query\\" at line 1 after 2 seconds."
}`,
            { headers: { "content-type": "application/json" } },
        );

    const stubCache = (stored: Record<string, Response> = {}) => {
        const entries = new Map(Object.entries(stored));
        vi.stubGlobal("caches", {
            open: async () => ({
                match: async (url: string) => entries.get(url)?.clone(),
                put: async (url: string, res: Response) => {
                    entries.set(url, res);
                },
                delete: async (url: string) => entries.delete(url),
            }),
        });
        return entries;
    };

    it("lets a slower server with real data win, and caches only that", async () => {
        const entries = stubCache();
        const { fetchRegionQueries } = await import("@/maps/api/overpass");
        vi.stubGlobal("fetch", async (url: string) => {
            if (decodeURIComponent(String(url)).includes("private.coffee"))
                return errorPage();
            await new Promise((r) => setTimeout(r, 10_000));
            return Response.json({ elements: [{ type: "node", id: 7 }] });
        });
        const result = fetchRegionQueries(["[out:json];node(7);out;"]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await result).toEqual([{ type: "node", id: 7 }]);
        for (const res of entries.values()) {
            expect(res.headers.get("content-type")).toContain("json");
        }
    });

    it("doesn't let a cut-short answer beat a complete one", async () => {
        const entries = stubCache();
        const { fetchRegionQueries } = await import("@/maps/api/overpass");
        vi.stubGlobal("fetch", async (url: string) => {
            if (decodeURIComponent(String(url)).includes("lz4"))
                return cutShort();
            await new Promise((r) => setTimeout(r, 10_000));
            return Response.json({ elements: [{ type: "node", id: 7 }] });
        });
        const result = fetchRegionQueries(["[out:json];node(7);out;"]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await result).toEqual([{ type: "node", id: 7 }]);
        for (const res of entries.values()) {
            expect(await res.text()).not.toContain("runtime error");
        }
    });

    it("says so, without retrying, when every server cuts the query short", async () => {
        const entries = stubCache();
        const { findPlacesInZone } = await import("@/maps/api/overpass");
        const { OVERPASS_INTERPRETER_URLS: urls } =
            await import("@/maps/api/constants");
        const { polyGeoJSON } = await import("@/lib/context");
        polyGeoJSON.set(turf.featureCollection([square(0, 0)]) as any);
        let asked = 0;
        vi.stubGlobal("fetch", async () => {
            asked++;
            return cutShort();
        });
        const result = findPlacesInZone("[amenity=hospital]");
        await vi.advanceTimersByTimeAsync(60_000);
        const data = await result;
        expect(data.elements).toEqual([]);
        expect(data.remark).toMatch(/^runtime error/);
        expect(asked).toBe(urls.length);
        expect(entries.size).toBe(0);
    });

    it.each([
        ["an error page", "https://example.com/data", errorPage],
        ["a cut-short answer", "https://example.com/interpreter", cutShort],
    ])("replaces %s that an older version cached", async (_, url, bad) => {
        stubCache({ [url]: bad() });
        const { cacheFetch } = await import("@/maps/api/cache");
        vi.stubGlobal("fetch", async () => Response.json({ fresh: true }));
        expect(await (await cacheFetch(url)).json()).toEqual({ fresh: true });
    });
});

describe("findPlacesInZone with several place types", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const run = async (haltsFail: boolean) => {
        vi.stubGlobal("caches", {
            open: async () => ({
                match: async () => undefined,
                put: async () => {},
                delete: async () => true,
            }),
        });
        const queries: string[] = [];
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
            const text = decodeURIComponent(
                String(init?.body ?? url).replace(/\+/g, " "),
            );
            queries.push(text);
            if (text.includes("railway=halt")) {
                return haltsFail
                    ? Response.json({
                          elements: [],
                          remark: "runtime error: Query timed out",
                      })
                    : Response.json({
                          elements: [
                              { type: "node", id: 2 },
                              { type: "node", id: 3 },
                          ],
                      });
            }
            return Response.json({
                elements: [
                    { type: "node", id: 1 },
                    { type: "node", id: 2 },
                ],
            });
        });
        const { findPlacesInZone } = await import("@/maps/api/overpass");
        const { polyGeoJSON, additionalMapGeoLocations } =
            await import("@/lib/context");
        polyGeoJSON.set(null);
        additionalMapGeoLocations.set([]);
        const result = findPlacesInZone(
            "[railway=station]",
            undefined,
            "nwr",
            "center",
            ["[railway=halt]"],
            240,
            true,
        );
        await vi.advanceTimersByTimeAsync(60_000);
        return { data: await result, queries };
    };

    it("asks for each type on its own and merges the answers", async () => {
        const { data, queries } = await run(false);
        expect(data.elements.map((e) => e.id).sort()).toEqual([1, 2, 3]);
        expect(data.remark).toBeUndefined();
        expect(queries.some((q) => q.includes("railway=station"))).toBe(true);
        expect(
            queries.every(
                (q) =>
                    !(
                        q.includes("railway=station") &&
                        q.includes("railway=halt")
                    ),
            ),
        ).toBe(true);
    });

    it("keeps what loaded and says when a type failed", async () => {
        const { data } = await run(true);
        expect(data.elements.map((e) => e.id).sort()).toEqual([1, 2]);
        expect(data.remark).toMatch(/^runtime error/);
    });
});
