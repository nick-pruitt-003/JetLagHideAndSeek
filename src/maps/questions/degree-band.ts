import * as turf from "@turf/turf";
import type { Feature, Polygon } from "geojson";

/**
 * Expert Mode "same degree of latitude/longitude" [p.37–38]: two points match
 * when they share the same number before the decimal point (no rounding), or
 * the same first decimal in small/medium games. Hemisphere matters: 0.5 E
 * and 0.5 W are different degrees, so bands are counted away from zero.
 *
 * Returns [low, high] of the band holding `value` for a band width `step`.
 */
export const degreeBandBounds = (
    value: number,
    step: 1 | 0.1,
): [number, number] => {
    // Work in tenths for the 0.1 step so 71.1 doesn't land in 71.0's band
    // through float error (71.1 / 0.1 = 710.9999…).
    const scale = step === 1 ? 1 : 10;
    const scaled = Math.round(Math.abs(value) * scale * 1e9) / 1e9;
    const index = Math.floor(scaled);
    const low = index / scale;
    const high = (index + 1) / scale;
    return value < 0 ? [-high, -low] : [low, high];
};

/** Band polygon for a latitude or longitude match around a point. */
export const degreeBandPolygon = (
    axis: "latitude" | "longitude",
    lat: number,
    lng: number,
    step: 1 | 0.1,
): Feature<Polygon> => {
    if (axis === "latitude") {
        const [low, high] = degreeBandBounds(lat, step);
        return turf.polygon([
            [
                [-180, low],
                [180, low],
                [180, high],
                [-180, high],
                [-180, low],
            ],
        ]);
    }
    const [low, high] = degreeBandBounds(lng, step);
    return turf.polygon([
        [
            [low, -85],
            [high, -85],
            [high, 85],
            [low, 85],
            [low, -85],
        ],
    ]);
};
