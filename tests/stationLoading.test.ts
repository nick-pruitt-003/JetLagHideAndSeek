import * as turf from "@turf/turf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StationPlace } from "@/maps/api";
import { stationsByCenter } from "@/maps/geo-utils/centralStation";
import { mergedOutlines } from "@/maps/geo-utils/operators";

const square = (west: number, south: number, size = 1) =>
    turf.bboxPolygon([west, south, west + size, south + size]);
const station = (name: string, lng: number, lat: number): StationPlace => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [lng, lat] },
    properties: { id: name, name },
});

describe("stationsByCenter", () => {
    it("ranks stations inside the area by distance from its center", () => {
        const ranked = stationsByCenter(
            turf.featureCollection([square(0, 0)]),
            [
                station("corner", 0.1, 0.1),
                station("middle", 0.52, 0.5),
                station("outside", 1.2, 0.5),
            ],
        );
        expect(ranked.map((r) => r.place.properties.name)).toEqual([
            "middle",
            "corner",
        ]);
        expect(ranked[0].miles).toBeCloseTo(1.38, 1);
    });

    it("returns nothing once the last shape is deleted", () => {
        expect(
            stationsByCenter(turf.featureCollection([]), [
                station("a", 0.5, 0.5),
            ]),
        ).toEqual([]);
    });

    it("weights separate shapes by area, not by their shared outline", () => {
        // Center is ~(1.2, 1.0); the outline around both is centered ~(2.6, 1).
        const ranked = stationsByCenter(
            turf.featureCollection([square(0, 0, 2), square(5, 0.9, 0.4)]),
            [station("big", 1.2, 1), station("edge", 1.95, 1)],
        );
        expect(ranked[0].place.properties.name).toBe("big");
    });

    it("counts overlapping ground once", () => {
        // The second shape adds no ground, so the center stays at 2.
        const ranked = stationsByCenter(
            turf.featureCollection([square(0, 0, 4), square(2, 0, 2)]),
            [station("east", 2.3, 2), station("center", 2, 2)],
        );
        expect(ranked[0].place.properties.name).toBe("center");
        expect(ranked[0].miles).toBeLessThan(1);
    });

    it("subtracts holes from the center", () => {
        const outer = square(0, 0, 4).geometry.coordinates[0];
        const hole = square(2, 1, 1.9).geometry.coordinates[0];
        const ranked = stationsByCenter(
            turf.featureCollection([turf.polygon([outer, hole])]),
            [station("east", 1.99, 2), station("west", 1.7, 2)],
        );
        expect(ranked[0].place.properties.name).toBe("west");
    });
});

describe("mergedOutlines", () => {
    it("joins overlapping shapes and keeps separate ones apart", () => {
        const area = (...shapes: ReturnType<typeof square>[]) =>
            mergedOutlines(turf.featureCollection(shapes));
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
        expect(mergedOutlines(mixed)).toHaveLength(1);
        expect(mergedOutlines(shape)).toHaveLength(1);
        expect(mergedOutlines(point)).toEqual([]);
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
