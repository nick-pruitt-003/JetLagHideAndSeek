/**
 * Weather sampling for Expert Mode weather questions, via Open-Meteo
 * (https://open-meteo.com): free, keyless, CORS-enabled, and it takes many
 * coordinates in one request.
 *
 * Past weather (to replay a game) comes from Open-Meteo's historical
 * forecast and air-quality archives, at a local date and hour. Checked
 * 2026-12-09: temperature, wind and humidity go back to 2021, air quality to
 * about Aug 2022, chance of rain only to about May 2024.
 */
import type { WeatherMetric } from "@/maps/schema";

export const WEATHER_METRIC_LABELS: Record<WeatherMetric, string> = {
    temperature: "Temperature",
    wind_speed: "Wind Speed",
    air_quality: "Air Quality (US AQI)",
    rain_chance: "Chance of Rain (today)",
    humidity: "Humidity",
};

export type WeatherUnitSystem = "imperial" | "metric";

export const weatherMetricUnit = (
    metric: WeatherMetric,
    units: WeatherUnitSystem,
) => {
    switch (metric) {
        case "temperature":
            return units === "imperial" ? "°F" : "°C";
        case "wind_speed":
            return units === "imperial" ? "mph" : "km/h";
        case "air_quality":
            return "AQI";
        case "rain_chance":
        case "humidity":
            return "%";
    }
};

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const HISTORICAL_URL =
    "https://historical-forecast-api.open-meteo.com/v1/forecast";
const AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality";

/** Earliest past date each metric has data for (approximate). */
export const WEATHER_HISTORY_STARTS: Record<WeatherMetric, string> = {
    temperature: "2021-03-23",
    wind_speed: "2021-03-23",
    humidity: "2021-03-23",
    air_quality: "2022-08-01",
    rain_chance: "2024-05-01",
};

const HOURLY_VARIABLE: Record<Exclude<WeatherMetric, "rain_chance">, string> = {
    temperature: "temperature_2m",
    wind_speed: "wind_speed_10m",
    humidity: "relative_humidity_2m",
    air_quality: "us_aqi",
};

/**
 * A moment to replay, as a `datetime-local` value "YYYY-MM-DDTHH:mm" in the
 * play area's own time zone. Some browsers (Safari) add seconds, so those
 * are accepted too. Returns null when it isn't a complete date and time.
 */
export const parseWeatherMoment = (at: string | null | undefined) => {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(
        at ?? "",
    );
    if (!m) return null;
    const hour = Number(m[2]);
    return hour <= 23 ? { date: m[1], hour, minute: m[3] } : null;
};

/** The same moment as "YYYY-MM-DDTHH:mm", or null when it isn't one. */
export const normalizeWeatherMoment = (at: string | null | undefined) => {
    const m = parseWeatherMoment(at);
    return m
        ? `${m.date}T${String(m.hour).padStart(2, "0")}:${m.minute}`
        : null;
};

/** "2024-06-15T14:00" → "Jun 15, 2024, 2:00 PM", in no particular time zone. */
export const describeWeatherMoment = (at: string) => {
    const m = parseWeatherMoment(at);
    if (!m) return at;
    const [y, mo, d] = m.date.split("-").map(Number);
    return new Date(y, mo - 1, d, m.hour, Number(m.minute)).toLocaleString(
        "en-US",
        {
            month: "short",
            day: "numeric",
            year: "numeric",
            hour: "numeric",
            minute: "2-digit",
        },
    );
};

/**
 * Builds the Open-Meteo request for one metric at many points: the weather
 * now, or at the local date and hour in `at` (see {@link parseWeatherMoment}).
 */
export const weatherRequestUrl = (
    metric: WeatherMetric,
    points: [number, number][],
    units: WeatherUnitSystem,
    at?: string | null,
) => {
    const params = new URLSearchParams({
        latitude: points.map(([, lat]) => lat.toFixed(4)).join(","),
        longitude: points.map(([lng]) => lng.toFixed(4)).join(","),
        // Local time at each point, so "2pm" is 2pm in the play area.
        timezone: "auto",
    });
    const past = parseWeatherMoment(at);
    if (past) {
        params.set("start_date", past.date);
        params.set("end_date", past.date);
    }
    if (metric === "air_quality") {
        params.set(past ? "hourly" : "current", "us_aqi");
        return `${AIR_QUALITY_URL}?${params}`;
    }
    if (metric === "rain_chance") {
        // "Percentage chance of rain for the full current day" [p.30].
        params.set("daily", "precipitation_probability_max");
        if (!past) params.set("forecast_days", "1");
    } else {
        params.set(past ? "hourly" : "current", HOURLY_VARIABLE[metric]);
    }
    if (units === "imperial") {
        params.set("temperature_unit", "fahrenheit");
        params.set("wind_speed_unit", "mph");
    }
    return `${past ? HISTORICAL_URL : FORECAST_URL}?${params}`;
};

/**
 * Pulls the metric out of one location's Open-Meteo response. `hour` picks
 * the local hour from a past-weather (hourly) response.
 */
export const readWeatherValue = (
    metric: WeatherMetric,
    location: any,
    hour?: number,
): number | null => {
    const value =
        metric === "rain_chance"
            ? location?.daily?.precipitation_probability_max?.[0]
            : hour !== undefined
              ? location?.hourly?.[HOURLY_VARIABLE[metric]]?.[hour]
              : location?.current?.[HOURLY_VARIABLE[metric]];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
};

/**
 * Fetches `metric` at each [lng, lat]. Values come back in input order;
 * a point Open-Meteo has no data for is null.
 */
export const fetchWeatherValues = async (
    metric: WeatherMetric,
    points: [number, number][],
    units: WeatherUnitSystem,
    signal?: AbortSignal,
    at?: string | null,
): Promise<(number | null)[]> => {
    const response = await fetch(weatherRequestUrl(metric, points, units, at), {
        signal,
    });
    if (!response.ok) {
        throw new Error(`Open-Meteo returned ${response.status}`);
    }
    const body = await response.json();
    // One location comes back as an object, several as an array.
    const locations: any[] = Array.isArray(body) ? body : [body];
    const hour = parseWeatherMoment(at)?.hour;
    return points.map((_, i) => readWeatherValue(metric, locations[i], hour));
};
