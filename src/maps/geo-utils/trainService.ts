import * as turf from "@turf/turf";

import trains from "@/data/nyc-train-graph.json";
import type { StationPlace } from "@/maps/api";

/** The day the train data is for, as YYYYMMDD. */
export const TRAIN_DATA_DATE: string = trains.date;

/**
 * What the app calls that day: the data's own label when it stands for any
 * day like it (e.g. "a normal Saturday"), else the date, e.g. "Sat, Dec 5,
 * 2026". Train times are for 10am-6pm.
 */
export const TRAIN_TIMES_DATE: string =
    (trains as { label?: string }).label ??
    new Date(
        Number(trains.date.slice(0, 4)),
        Number(trains.date.slice(4, 6)) - 1,
        Number(trains.date.slice(6)),
    ).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
    });

/** A place this close to a train station in the data is that station. */
export const AT_STATION_MILES = 0.15;

export type LngLat = number[];

/** Flat-earth distance: plenty accurate across a game area, and fast. */
export function milesBetween(a: LngLat, b: LngLat): number {
    const midLat = ((a[1] + b[1]) / 2) * (Math.PI / 180);
    return Math.hypot((a[0] - b[0]) * Math.cos(midLat), a[1] - b[1]) * 69.09;
}

const nearestMiles = (point: LngLat, stations: LngLat[]) =>
    stations.reduce(
        (best, at) => Math.min(best, milesBetween(point, at)),
        Infinity,
    );

/**
 * False if the place is a subway, LIRR or Metro-North station where no trains
 * stop on {@link TRAIN_TIMES_DATE}. Anything else counts as served.
 */
export function hasTrainsThatDay(place: StationPlace): boolean {
    const point = place.geometry.coordinates;
    const closed = nearestMiles(point, trains.closed);
    // Closed stations can be next to open ones (Livonia Av and Junius St), so
    // go by whichever is nearer.
    return (
        closed > AT_STATION_MILES || nearestMiles(point, trains.open) <= closed
    );
}

/** The borough, with Roosevelt Island and Marble Hill, down the mid-rivers. */
export const MANHATTAN = turf.polygon([
    [
        [-74.027, 40.698],
        [-74.012, 40.697],
        [-74.001, 40.7025],
        [-73.996, 40.7065],
        [-73.985, 40.7068],
        [-73.9715, 40.7115],
        [-73.967, 40.728],
        [-73.965, 40.74],
        [-73.957, 40.75],
        [-73.9475, 40.7592],
        [-73.938, 40.77],
        [-73.9345, 40.778],
        [-73.926, 40.783],
        [-73.93, 40.795],
        [-73.929, 40.802],
        [-73.932, 40.8075],
        [-73.9345, 40.814],
        [-73.933, 40.8195],
        [-73.932, 40.828],
        [-73.93, 40.842],
        [-73.928, 40.8455],
        [-73.9155, 40.8625],
        [-73.9105, 40.868],
        [-73.9075, 40.8715],
        [-73.907, 40.8765],
        [-73.912, 40.8775],
        [-73.9155, 40.8765],
        [-73.922, 40.877],
        [-73.9335, 40.879],
        [-73.957, 40.85],
        [-73.985, 40.8],
        [-74.017, 40.75],
        [-74.027, 40.698],
    ],
]);

export const inManhattan = (place: StationPlace) =>
    turf.booleanPointInPolygon(place, MANHATTAN);
