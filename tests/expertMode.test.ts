import * as turf from "@turf/turf";
import { describe, expect, it } from "vitest";

import { hiderMode } from "@/lib/context";
import {
    EXPERT_RADAR_PRESETS,
    expertDegreeStep,
    expertHidingRadius,
} from "@/lib/expert-mode";
import { readWeatherValue, weatherRequestUrl } from "@/maps/api/weather";
import {
    degreeBandBounds,
    degreeBandPolygon,
} from "@/maps/questions/degree-band";
import {
    hiderifyWeather,
    interpolateWeather,
    weatherRegion,
    weatherSampleGrid,
    weatherThreshold,
} from "@/maps/questions/weather";
import type { WeatherQuestion } from "@/maps/schema";

describe("degree bands (Expert matching, rule book p.37–38)", () => {
    it("matches the book's whole-degree examples without rounding", () => {
        expect(degreeBandBounds(71.0001, 1)).toEqual([71, 72]);
        expect(degreeBandBounds(71.9999, 1)).toEqual([71, 72]);
        expect(degreeBandBounds(70.9999, 1)).toEqual([70, 71]);
    });

    it("uses the next significant figure for small/medium games", () => {
        expect(degreeBandBounds(71.1, 0.1)).toEqual([71.1, 71.2]);
        expect(degreeBandBounds(71.199, 0.1)).toEqual([71.1, 71.2]);
        expect(degreeBandBounds(71.0999, 0.1)).toEqual([71, 71.1]);
    });

    it("treats hemispheres separately (0.5 W is not 0.5 E)", () => {
        expect(degreeBandBounds(-0.5, 1)).toEqual([-1, -0]);
        expect(degreeBandBounds(0.5, 1)).toEqual([0, 1]);
        expect(degreeBandBounds(-73.98, 1)).toEqual([-74, -73]);
    });

    it("builds a band polygon that contains the pin", () => {
        const band = degreeBandPolygon("longitude", 40.75, -73.98, 0.1);
        expect(
            turf.booleanPointInPolygon(turf.point([-73.98, 40.75]), band),
        ).toBe(true);
        expect(
            turf.booleanPointInPolygon(turf.point([-73.85, 40.75]), band),
        ).toBe(false);
    });

    it("picks the step from game size", () => {
        expect(expertDegreeStep("large")).toBe(1);
        expect(expertDegreeStep("small")).toBe(0.1);
    });
});

describe("Expert presets", () => {
    it("sets ¼ mi zones for small/medium and ½ mi for large", () => {
        expect(expertHidingRadius("medium", "miles")).toBe(0.25);
        expect(expertHidingRadius("large", "miles")).toBe(0.5);
        expect(expertHidingRadius("small", "kilometers")).toBeCloseTo(0.402, 3);
    });

    it("has five radars per size", () => {
        expect(EXPERT_RADAR_PRESETS.large.map((p) => p.miles)).toEqual([
            0.25, 5, 10, 25, 50,
        ]);
        expect(EXPERT_RADAR_PRESETS.small).toHaveLength(5);
    });
});

describe("weather questions", () => {
    it("asks Open-Meteo for every point in one request", () => {
        const url = new URL(
            weatherRequestUrl(
                "temperature",
                [
                    [-74, 40.7],
                    [-73.9, 40.8],
                ],
                "imperial",
            ),
        );
        expect(url.searchParams.get("latitude")).toBe("40.7000,40.8000");
        expect(url.searchParams.get("current")).toBe("temperature_2m");
        expect(url.searchParams.get("temperature_unit")).toBe("fahrenheit");

        const aqi = new URL(
            weatherRequestUrl("air_quality", [[0, 0]], "metric"),
        );
        expect(aqi.hostname).toBe("air-quality-api.open-meteo.com");
    });

    it("reads each metric from the response", () => {
        expect(
            readWeatherValue("rain_chance", {
                daily: { precipitation_probability_max: [40] },
            }),
        ).toBe(40);
        expect(readWeatherValue("humidity", { current: {} })).toBeNull();
    });

    it("lays a padded regular grid over the territory", () => {
        const grid = weatherSampleGrid([-74, 40, -73, 41], 3);
        expect(grid).toHaveLength(9);
        expect(grid[0]![0]).toBeLessThan(-74);
        expect(grid[8]![1]).toBeGreaterThan(41);
    });

    // Temperature rising west → east across a 1°×1° box.
    const question = (
        seekerValue: number,
        higher: boolean,
    ): WeatherQuestion => {
        const samples = weatherSampleGrid([-74, 40, -73, 41], 6).map(
            ([lng, lat]) =>
                [lng, lat, (lng + 74) * 10] as [number, number, number],
        );
        return {
            lat: 40.5,
            lng: -73.5,
            drag: true,
            color: "blue",
            collapsed: false,
            metric: "temperature",
            higher,
            seekerValue,
            seekerValueAt: [-73.5, 40.5],
            units: "imperial",
            samples,
            fetchedAt: null,
        };
    };

    it("keeps the warmer side for a 'higher' answer", () => {
        const region = weatherRegion(question(5, true), true)!;
        expect(
            turf.booleanPointInPolygon(turf.point([-73.1, 40.5]), region),
        ).toBe(true);
        expect(
            turf.booleanPointInPolygon(turf.point([-73.9, 40.5]), region),
        ).toBe(false);
    });

    it("keeps the cooler side for a 'lower' answer", () => {
        const region = weatherRegion(question(5, false), false)!;
        expect(
            turf.booleanPointInPolygon(turf.point([-73.9, 40.5]), region),
        ).toBe(true);
    });

    it("returns nothing when no sample is on the answered side", () => {
        expect(weatherRegion(question(100, true), true)).toBeNull();
    });

    it("interpolates exactly at a sample", () => {
        const q = question(5, true);
        const [lng, lat, value] = q.samples[7]!;
        expect(interpolateWeather(q.samples, lng, lat)).toBe(value);
    });

    it("uses the sampled value once the seekers' pin moves", () => {
        const q = question(5, true);
        expect(weatherThreshold(q)).toBe(5);
        q.lng = -73.2;
        expect(weatherThreshold(q)).toBeCloseTo(
            interpolateWeather(q.samples, -73.2, 40.5),
        );
    });

    it("keeps a tied plateau when the seekers read the maximum", () => {
        const q = question(0, true);
        const max = Math.max(...q.samples.map(([, , v]) => v));
        // Flatten the eastern column to the maximum and tie the seekers to it.
        q.samples = q.samples.map(([lng, lat, v]) => [
            lng,
            lat,
            lng > -73.1 ? max : v,
        ]);
        q.seekerValue = max;
        expect(weatherRegion(q, true)).not.toBeNull();
    });

    it("answers for the hider from the same region the map keeps", () => {
        const q = question(5, true);
        for (const lng of [-73.95, -73.6, -73.5, -73.45, -73.05]) {
            hiderMode.set({ latitude: 40.5, longitude: lng });
            hiderifyWeather(q);
            const kept = weatherRegion(q, q.higher)!;
            expect(
                turf.booleanPointInPolygon(turf.point([lng, 40.5]), kept),
            ).toBe(true);
        }
        hiderMode.set(false);
    });
});

describe("addRadar", () => {
    it("starts at a distance the game size allows", async () => {
        const { addRadar, defaultUnit, expertMode, gameSize, questions } =
            await import("@/lib/context");
        const added = () => {
            questions.set([]);
            addRadar(40.7, -74);
            const { radius, unit } = questions.get()[0].data as any;
            return [radius, unit];
        };
        try {
            expertMode.set(true);
            gameSize.set("medium");
            expect(added()).toEqual([5, "miles"]);
            gameSize.set("large");
            expect(added()).toEqual([50, "miles"]);
            gameSize.set("small");
            defaultUnit.set("kilometers");
            expect(added()).toEqual([10, "kilometers"]);
            defaultUnit.set("miles");
            expertMode.set(false);
            expect(added()).toEqual([50, "miles"]);
        } finally {
            defaultUnit.set("miles");
            expertMode.set(false);
            gameSize.set("medium");
            questions.set([]);
        }
    });
});
