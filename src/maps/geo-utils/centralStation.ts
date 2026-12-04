import * as turf from "@turf/turf";
import type { FeatureCollection, MultiPolygon, Polygon } from "geojson";

import trains from "@/data/nyc-train-graph.json";
import type { StationPlace } from "@/maps/api";
import { areaPolygons } from "@/maps/geo-utils/operators";

/** The day the train times are for, e.g. "Sat, Dec 5, 2026" (10am-6pm). */
export const TRAIN_TIMES_DATE = new Date(
    Number(trains.date.slice(0, 4)),
    Number(trains.date.slice(4, 6)) - 1,
    Number(trains.date.slice(6)),
).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
});

const WALK_MPH = 3;
/** A place this close to a train station in the data is that station. */
const AT_STATION_MILES = 0.15;
/** Same-named stations this close are one complex (14 St-Union Sq is three). */
const SAME_COMPLEX_MILES = 0.2;

type LngLat = number[];

/** Flat-earth distance: plenty accurate across a game area, and fast. */
function milesBetween(a: LngLat, b: LngLat): number {
    const midLat = ((a[1] + b[1]) / 2) * (Math.PI / 180);
    return Math.hypot((a[0] - b[0]) * Math.cos(midLat), a[1] - b[1]) * 69.09;
}

const walkMinutes = (miles: number) => (miles / WALK_MPH) * 60;

type Links = [to: number, cost: number][][];
const emptyLinks = (size: number): Links =>
    Array.from({ length: size }, () => []);

/**
 * Minutes. Nodes are stations, then one platform per subway line and
 * direction. Boarding costs the average wait, so changing trains does too.
 * Railroad links already include their wait.
 */
function buildTimeLinks(): Links {
    const offset = trains.stations.length;
    const built = emptyLinks(offset + trains.platforms.length);
    trains.platforms.forEach(([station, wait], i) => {
        if (wait >= 0) built[station].push([offset + i, wait / 60]);
        built[offset + i].push([station, 0]);
    });
    for (const [from, to, seconds] of trains.rides)
        built[offset + from].push([offset + to, seconds / 60]);
    for (const [from, to, seconds] of trains.links)
        built[from].push([to, seconds / 60]);
    return built;
}

/** Miles of track (or walk), so how often trains run makes no difference. */
function buildTrackLinks(): Links {
    const built = emptyLinks(trains.stations.length);
    for (const [a, b, miles] of trains.track) {
        built[a].push([b, miles]);
        built[b].push([a, miles]);
    }
    return built;
}

let graphs: { time: Links; track: Links } | null = null;
const trainGraphs = () =>
    (graphs ??= { time: buildTimeLinks(), track: buildTrackLinks() });

/** A network station at a place, and how far it is from the place's pin. */
interface Entrance {
    station: number;
    miles: number;
}

function entrancesAt(point: LngLat): Entrance[] {
    return trains.stations.flatMap((at, station) => {
        const miles = milesBetween(point, at);
        return miles <= AT_STATION_MILES ? [{ station, miles }] : [];
    });
}

/** Lowest cost from a place to every node; Infinity if unreachable. */
function costsFrom(
    graph: Links,
    entrances: Entrance[],
    perMile: number,
): number[] {
    const best = new Array<number>(graph.length).fill(Infinity);
    for (const { station, miles } of entrances) best[station] = miles * perMile;
    const queue = entrances.map((e) => e.station);
    const queued = new Uint8Array(graph.length);
    for (const node of queue) queued[node] = 1;
    for (let i = 0; i < queue.length; i++) {
        const node = queue[i];
        queued[node] = 0;
        for (const [to, cost] of graph[node]) {
            const total = best[node] + cost;
            if (total >= best[to]) continue;
            best[to] = total;
            if (!queued[to]) {
                queued[to] = 1;
                queue.push(to);
            }
        }
    }
    return best;
}

interface Candidate {
    place: StationPlace;
    point: LngLat;
    entrances: Entrance[];
}

function mergeComplexes(candidates: Candidate[]): Candidate[] {
    const kept = new Map<string, StationPlace[]>();
    // Pins on a train station first, so a complex keeps one of those.
    const ordered = [
        ...candidates.filter((c) => c.entrances.length > 0),
        ...candidates.filter((c) => c.entrances.length === 0),
    ];
    return ordered.filter(({ place }) => {
        const name = place.properties.name;
        if (!name) return true;
        const sameName = kept.get(name) ?? [];
        const duplicate = sameName.some(
            (other) =>
                milesBetween(
                    other.geometry.coordinates,
                    place.geometry.coordinates,
                ) < SAME_COMPLEX_MILES,
        );
        if (!duplicate) kept.set(name, [...sameName, place]);
        return !duplicate;
    });
}

export interface CentralStation {
    place: StationPlace;
    /** Average miles to every other station: by track, or straight-line. */
    miles: number;
    /** Average train trip in minutes; null off the NYC train network. */
    minutes: number | null;
}

/**
 * Stations inside the game area, lowest average distance to the others first.
 * Where most of them are subway, LIRR or Metro-North stations, only those count,
 * distance is along the tracks, and the average train trip (with waits and
 * transfers) is worked out too. Elsewhere it is straight-line distance.
 */
export function stationsByCentrality(
    area: FeatureCollection<Polygon | MultiPolygon>,
    places: StationPlace[],
): CentralStation[] {
    const shapes = areaPolygons(area);
    const inArea = mergeComplexes(
        places
            .filter((place) =>
                shapes.some((f) => turf.booleanPointInPolygon(place, f)),
            )
            .map((place) => ({
                place,
                point: place.geometry.coordinates,
                entrances: entrancesAt(place.geometry.coordinates),
            })),
    );
    const onTrains = inArea.filter((s) => s.entrances.length > 0);
    const byTrain = onTrains.length > inArea.length / 2;
    const stations = byTrain ? onTrains : inArea;
    const others = Math.max(1, stations.length - 1);
    const minutesPerMile = walkMinutes(1);

    return stations
        .map((from): CentralStation => {
            const graph = byTrain ? trainGraphs() : null;
            const time =
                graph && costsFrom(graph.time, from.entrances, minutesPerMile);
            const track = graph && costsFrom(graph.track, from.entrances, 1);
            const reach = (
                costs: number[],
                to: (typeof stations)[number],
                perMile: number,
            ) =>
                Math.min(
                    ...to.entrances.map(
                        (e) => costs[e.station] + e.miles * perMile,
                    ),
                );
            let miles = 0;
            let minutes = 0;
            for (const to of stations) {
                if (to === from) continue;
                const direct = milesBetween(from.point, to.point);
                const byTrack = track ? reach(track, to, 1) : Infinity;
                miles += Number.isFinite(byTrack) ? byTrack : direct;
                if (time)
                    minutes += Math.min(
                        walkMinutes(direct),
                        reach(time, to, minutesPerMile),
                    );
            }
            return {
                place: from.place,
                miles: miles / others,
                minutes: time && minutes / others,
            };
        })
        .sort((a, b) => a.miles - b.miles);
}

/** The first few, skipping a second entry for the same spot (Union Sq has two). */
export function topSpots(
    ranked: CentralStation[],
    count: number,
): CentralStation[] {
    const spots: CentralStation[] = [];
    for (const candidate of ranked) {
        if (spots.length === count) break;
        const repeat = spots.some(
            (spot) =>
                milesBetween(
                    spot.place.geometry.coordinates,
                    candidate.place.geometry.coordinates,
                ) < SAME_COMPLEX_MILES,
        );
        if (!repeat) spots.push(candidate);
    }
    return spots;
}
