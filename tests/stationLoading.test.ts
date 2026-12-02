import * as turf from "@turf/turf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StationPlace } from "@/maps/api";
import { stationsByCenter } from "@/maps/geo-utils/centralStation";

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

    it("gives up once every mirror has stayed busy", async () => {
        const { race, urls } = await load();
        let tries = 0;
        const result = race(async () => {
            tries++;
            return new Response("", { status: 503 });
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await result).status).toBe(503);
        expect(tries).toBe(urls.length * 3);
    });
});
