import * as turf from "@turf/turf";
import { describe, expect, it } from "vitest";

import { hiderMode } from "@/lib/context";
import {
    EXPERT_RADAR_PRESETS,
    expertDegreeStep,
    expertHidingRadius,
} from "@/lib/expert-mode";
import {
    normalizeWeatherMoment,
    parseWeatherMoment,
    readWeatherValue,
    weatherRequestUrl,
} from "@/maps/api/weather";
import {
    degreeBandBounds,
    degreeBandPolygon,
} from "@/maps/questions/degree-band";
import {
    hiderifyWeather,
    interpolateWeather,
    weatherMomentFor,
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

    it("asks for past weather at a local date and hour", () => {
        const at = "2024-06-15T14:00";
        const temp = new URL(
            weatherRequestUrl("temperature", [[7.45, 46.95]], "metric", at),
        );
        expect(temp.hostname).toBe("historical-forecast-api.open-meteo.com");
        expect(temp.searchParams.get("hourly")).toBe("temperature_2m");
        expect(temp.searchParams.get("current")).toBeNull();
        expect(temp.searchParams.get("start_date")).toBe("2024-06-15");
        expect(temp.searchParams.get("end_date")).toBe("2024-06-15");
        expect(temp.searchParams.get("timezone")).toBe("auto");

        const rain = new URL(
            weatherRequestUrl("rain_chance", [[0, 0]], "metric", at),
        );
        expect(rain.searchParams.get("daily")).toBe(
            "precipitation_probability_max",
        );
        expect(rain.searchParams.get("forecast_days")).toBeNull();

        const aqi = new URL(
            weatherRequestUrl("air_quality", [[0, 0]], "metric", at),
        );
        expect(aqi.hostname).toBe("air-quality-api.open-meteo.com");
        expect(aqi.searchParams.get("hourly")).toBe("us_aqi");
        expect(aqi.searchParams.get("start_date")).toBe("2024-06-15");
    });

    it("reads the chosen hour from a past-weather response", () => {
        const hourly = { temperature_2m: [...Array(24).keys()] };
        expect(readWeatherValue("temperature", { hourly }, 14)).toBe(14);
        expect(
            readWeatherValue("air_quality", { hourly: { us_aqi: [5] } }, 0),
        ).toBe(5);
        expect(readWeatherValue("temperature", { hourly }, 30)).toBeNull();
    });

    it("shares the replay moment only while it is set", async () => {
        const { hidingZone, weatherAt } = await import("@/lib/context");
        weatherAt.set("2024-06-15T14:00");
        expect(hidingZone.get()).toHaveProperty(
            "weatherAt",
            "2024-06-15T14:00",
        );
        weatherAt.set(null);
        expect(hidingZone.get()).not.toHaveProperty("weatherAt");
    });

    it("only accepts a whole date and hour as the replay moment", () => {
        expect(parseWeatherMoment("2024-06-15T14:00")).toEqual({
            date: "2024-06-15",
            hour: 14,
            minute: "00",
        });
        // Safari can add seconds.
        expect(normalizeWeatherMoment("2024-06-15T14:00:00")).toBe(
            "2024-06-15T14:00",
        );
        expect(normalizeWeatherMoment("2024-06-15T14:30:00.000")).toBe(
            "2024-06-15T14:30",
        );
        expect(normalizeWeatherMoment("")).toBeNull();
        expect(parseWeatherMoment("2024-06-15")).toBeNull();
        expect(parseWeatherMoment("2024-06-15T25:00")).toBeNull();
        expect(parseWeatherMoment(null)).toBeNull();
    });

    it("lays a padded regular grid over the territory", () => {
        const grid = weatherSampleGrid([-74, 40, -73, 41], 3);
        expect(grid).toHaveLength(9);
        expect(grid[0]![0]).toBeLessThan(-74);
        expect(grid[8]![1]).toBeGreaterThan(41);
    });

    it("uses a question's own time asked over the Options time", () => {
        expect(weatherMomentFor({ askedAt: null }, null)).toBeNull();
        expect(weatherMomentFor({ askedAt: null }, "2024-06-15T07:00")).toBe(
            "2024-06-15T07:00",
        );
        expect(
            weatherMomentFor(
                { askedAt: "2024-06-15T12:30" },
                "2024-06-15T07:00",
            ),
        ).toBe("2024-06-15T12:30");
        // Safari's seconds are dropped; a half-typed time falls back.
        expect(weatherMomentFor({ askedAt: "2024-06-15T12:30:00" }, null)).toBe(
            "2024-06-15T12:30",
        );
        expect(
            weatherMomentFor({ askedAt: "2024-06" }, "2024-06-15T07:00"),
        ).toBe("2024-06-15T07:00");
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
            asOf: null,
            askedAt: null,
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
