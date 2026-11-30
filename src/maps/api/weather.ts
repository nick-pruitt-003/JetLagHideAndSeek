/**
 * Weather sampling for Expert Mode weather questions, via Open-Meteo
 * (https://open-meteo.com): free, keyless, CORS-enabled, and it takes many
 * coordinates in one request.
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
const AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality";

/** Builds the Open-Meteo request for one metric at many points. */
export const weatherRequestUrl = (
    metric: WeatherMetric,
    points: [number, number][],
    units: WeatherUnitSystem,
) => {
    const params = new URLSearchParams({
        latitude: points.map(([, lat]) => lat.toFixed(4)).join(","),
        longitude: points.map(([lng]) => lng.toFixed(4)).join(","),
        timezone: "auto",
    });
    if (metric === "air_quality") {
        params.set("current", "us_aqi");
        return `${AIR_QUALITY_URL}?${params}`;
    }
    if (metric === "rain_chance") {
        // "Percentage chance of rain for the full current day" [p.30].
        params.set("daily", "precipitation_probability_max");
        params.set("forecast_days", "1");
    } else {
        params.set(
            "current",
            metric === "temperature"
                ? "temperature_2m"
                : metric === "wind_speed"
                  ? "wind_speed_10m"
                  : "relative_humidity_2m",
        );
    }
    if (units === "imperial") {
        params.set("temperature_unit", "fahrenheit");
        params.set("wind_speed_unit", "mph");
    }
    return `${FORECAST_URL}?${params}`;
};

/** Pulls the metric out of one location's Open-Meteo response. */
export const readWeatherValue = (
    metric: WeatherMetric,
    location: any,
): number | null => {
    const value =
        metric === "rain_chance"
            ? location?.daily?.precipitation_probability_max?.[0]
            : metric === "air_quality"
              ? location?.current?.us_aqi
              : metric === "temperature"
                ? location?.current?.temperature_2m
                : metric === "wind_speed"
                  ? location?.current?.wind_speed_10m
                  : location?.current?.relative_humidity_2m;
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
): Promise<(number | null)[]> => {
    const response = await fetch(weatherRequestUrl(metric, points, units), {
        signal,
    });
    if (!response.ok) {
        throw new Error(`Open-Meteo returned ${response.status}`);
    }
    const body = await response.json();
    // One location comes back as an object, several as an array.
    const locations: any[] = Array.isArray(body) ? body : [body];
    return points.map((_, i) => readWeatherValue(metric, locations[i]));
};
