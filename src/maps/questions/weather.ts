/**
 * Expert Mode weather questions: "Is your ___ higher or lower than mine?"
 * [p.29–31]. The play area is sampled on a grid, and the answer keeps the
 * side of the seekers' value contour the hider is on.
 */
import * as turf from "@turf/turf";
import type {
    Feature,
    FeatureCollection,
    MultiPolygon,
    Point,
    Polygon,
} from "geojson";
import { toast } from "react-toastify";

import { defaultUnit, hiderMode, mapGeoJSON, weatherAt } from "@/lib/context";
import {
    fetchWeatherValues,
    normalizeWeatherMoment,
    WEATHER_HISTORY_STARTS,
    WEATHER_METRIC_LABELS,
    type WeatherUnitSystem,
} from "@/maps/api/weather";
import { modifyMapData, safeUnion } from "@/maps/geo-utils";
import type { WeatherQuestion } from "@/maps/schema";

/** Grid side length: 12 × 12 = 144 samples per question. */
export const WEATHER_GRID_SIZE = 12;

export const weatherUnitSystem = (): WeatherUnitSystem =>
    defaultUnit.get() === "miles" ? "imperial" : "metric";

/**
 * A regular lng/lat grid over `bbox`, padded so the contour covers the
 * whole territory edge. Row-major from the south-west corner.
 */
export const weatherSampleGrid = (
    bbox: [number, number, number, number],
    size = WEATHER_GRID_SIZE,
): [number, number][] => {
    const [w, s, e, n] = bbox;
    const padX = Math.max((e - w) * 0.05, 0.01);
    const padY = Math.max((n - s) * 0.05, 0.01);
    const west = w - padX;
    const south = s - padY;
    const dx = (e - w + 2 * padX) / (size - 1);
    const dy = (n - s + 2 * padY) / (size - 1);
    const points: [number, number][] = [];
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            points.push([west + col * dx, south + row * dy]);
        }
    }
    return points;
};

/** Bounding box of the remaining territory, or null before the map loads. */
const territoryBbox = (): [number, number, number, number] | null => {
    const territory = mapGeoJSON.get();
    if (!territory || !territory.features?.length) return null;
    return turf.bbox(territory) as [number, number, number, number];
};

/**
 * The moment a question's weather should show: its own time asked if set,
 * else the Options time; null for the weather right now.
 */
export const weatherMomentFor = (
    question: Pick<WeatherQuestion, "askedAt">,
    optionsAt: string | null,
) =>
    normalizeWeatherMoment(question.askedAt) ??
    normalizeWeatherMoment(optionsAt);

/**
 * Samples the question's metric over the territory plus the seekers' pin,
 * and stores the snapshot on the question. Throws when Open-Meteo fails.
 */
export const sampleWeather = async (
    question: WeatherQuestion,
    signal?: AbortSignal,
) => {
    const bbox =
        territoryBbox() ??
        (turf.bbox(
            turf.buffer(turf.point([question.lng, question.lat]), 10, {
                units: "kilometers",
            })!,
        ) as [number, number, number, number]);
    const grid = weatherSampleGrid(bbox);
    const units = weatherUnitSystem();
    // The pin can be dragged while the request is in flight; tie the
    // reading to where it was actually taken.
    const askedAt: [number, number] = [question.lng, question.lat];
    const at = weatherMomentFor(question, weatherAt.get());
    const values = await fetchWeatherValues(
        question.metric,
        [...grid, askedAt],
        units,
        signal,
        at,
    );
    const seekerValue = values.pop() ?? null;
    const known: WeatherQuestion["samples"] = grid.flatMap(([lng, lat], i) =>
        values[i] === null ? [] : [[lng, lat, values[i]!]],
    );
    if (known.length < 4) {
        const since = WEATHER_HISTORY_STARTS[question.metric];
        throw new Error(
            at && at.slice(0, 10) < since
                ? `Open-Meteo has no past ${WEATHER_METRIC_LABELS[question.metric].toLowerCase()} data before about ${since}`
                : "Open-Meteo returned no data for this area",
        );
    }
    // Keep every grid cell, filling gaps from the known readings, so the
    // contour grid always spans the full, evenly spaced sampled area.
    question.samples = grid.map(([lng, lat], i) => [
        lng,
        lat,
        values[i] ?? interpolateWeather(known, lng, lat),
    ]);
    question.seekerValue =
        seekerValue ?? interpolateWeather(question.samples, ...askedAt);
    question.seekerValueAt = askedAt;
    question.units = units;
    question.fetchedAt = new Date().toISOString();
    question.asOf = at;
    return question;
};

/**
 * Inverse-distance-weighted value at a point. Used for the hider's own
 * reading and to fill grid gaps, so the grid handed to the contour code is
 * always complete.
 */
export const interpolateWeather = (
    samples: WeatherQuestion["samples"],
    lng: number,
    lat: number,
) => {
    let weighted = 0;
    let totalWeight = 0;
    for (const [sLng, sLat, value] of samples) {
        const d2 = (sLng - lng) ** 2 + (sLat - lat) ** 2;
        if (d2 < 1e-12) return value;
        const w = 1 / d2;
        weighted += w * value;
        totalWeight += w;
    }
    return totalWeight ? weighted / totalWeight : NaN;
};

/** The samples as a complete regular point grid for turf's contouring. */
const sampleFeatureGrid = (
    question: WeatherQuestion,
): FeatureCollection<Point, { value: number }> | null => {
    if (question.samples.length < 4) return null;
    const lngs = [...new Set(question.samples.map(([lng]) => lng))].sort(
        (a, b) => a - b,
    );
    const lats = [...new Set(question.samples.map(([, lat]) => lat))].sort(
        (a, b) => a - b,
    );
    if (lngs.length < 2 || lats.length < 2) return null;
    const features: Feature<Point, { value: number }>[] = [];
    for (const lat of lats) {
        for (const lng of lngs) {
            features.push(
                turf.point([lng, lat], {
                    value: interpolateWeather(question.samples, lng, lat),
                }),
            );
        }
    }
    return turf.featureCollection(features);
};

/**
 * The seekers' value used as the contour level: the stored reading while
 * the pin is where that reading was taken, otherwise the sampled value at
 * the pin's current spot (so dragging the pin never leaves a stale value).
 */
export const weatherThreshold = (question: WeatherQuestion) => {
    const at = question.seekerValueAt;
    const pinUnmoved =
        at !== null &&
        Math.abs(at[0] - question.lng) < 1e-9 &&
        Math.abs(at[1] - question.lat) < 1e-9;
    return question.seekerValue !== null && pinUnmoved
        ? question.seekerValue
        : interpolateWeather(question.samples, question.lng, question.lat);
};
const threshold = weatherThreshold;

/**
 * Area where the metric is higher (or lower) than the seekers' value,
 * or null when there is nothing to split on yet.
 */
export const weatherRegion = (
    question: WeatherQuestion,
    higher: boolean,
): Feature<Polygon | MultiPolygon> | null => {
    const grid = sampleFeatureGrid(question);
    const level = threshold(question);
    if (!grid || !Number.isFinite(level)) return null;

    const values = grid.features.map((f) => f.properties.value);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const extent = turf.bboxPolygon(turf.bbox(grid));

    // Everything sits strictly on one side of the seekers' value. Equality
    // falls through to the contouring so a tied plateau is kept.
    if (level < min) return higher ? extent : null;
    if (level > max) return higher ? null : extent;

    const bands = turf.isobands(
        grid,
        higher ? [level, max + 1] : [min - 1, level],
        {
            zProperty: "value",
        },
    );
    const polygons = bands.features.filter(
        (f) => f.geometry.coordinates.length > 0,
    );
    if (!polygons.length) return null;
    return safeUnion(
        turf.featureCollection(
            polygons.map((f) => turf.multiPolygon(f.geometry.coordinates)),
        ),
    ) as Feature<Polygon | MultiPolygon>;
};

export const adjustPerWeather = (question: WeatherQuestion, mapData: any) => {
    if (mapData === null) return;
    if (!question.samples.length) return mapData;

    const region = weatherRegion(question, question.higher);
    const result = region ? modifyMapData(mapData, region, true) : null;
    if (result === null) {
        // Same policy as matching: flag a contradiction, don't wipe the map.
        toast.warning(
            `No sampled area reads ${
                question.higher ? "higher" : "lower"
            } than the seekers' value — check the answer or refresh the weather.`,
            { toastId: "weather-no-territory" },
        );
        return mapData;
    }
    return result;
};

export const hiderifyWeather = (question: WeatherQuestion) => {
    const $hiderMode = hiderMode.get();
    if ($hiderMode === false || !question.samples.length) return question;

    // Answer from the same contoured region the map eliminates with, so the
    // hider's own spot is never shaded out by their answer.
    const higherRegion = weatherRegion(question, true);
    question.higher =
        higherRegion !== null &&
        turf.booleanPointInPolygon(
            turf.point([$hiderMode.longitude, $hiderMode.latitude]),
            higherRegion,
        );
    return question;
};

/** Contour line at the seekers' value, for planning mode. */
export const weatherPlanningPolygon = (question: WeatherQuestion) => {
    const grid = sampleFeatureGrid(question);
    const level = threshold(question);
    if (!grid || !Number.isFinite(level)) return false;
    const lines = turf.isolines(grid, [level], { zProperty: "value" });
    return lines.features.some((f) => f.geometry.coordinates.length)
        ? lines
        : false;
};
