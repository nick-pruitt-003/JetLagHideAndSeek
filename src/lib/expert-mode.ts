/**
 * Hide and Seek: Expert Mode rules, from the Expert Mode Rule Book.
 * Page numbers ([p.N]) refer to the printed booklet.
 */
import * as turf from "@turf/turf";

import type { GameSize } from "@/lib/context";
import type { Units } from "@/maps/schema";

export const GAME_SIZE_LABELS: Record<GameSize, string> = {
    small: "Small (town / part of a city)",
    medium: "Medium (major city / metro)",
    large: "Large (region / country)",
};

/** Hiding zone radius in miles: ¼ mile in small/medium, ½ mile in large [p.6]. */
export const EXPERT_HIDING_RADIUS_MILES: Record<GameSize, number> = {
    small: 0.25,
    medium: 0.25,
    large: 0.5,
};

/** Hiding zone radius converted into the unit the app is using. */
export const expertHidingRadius = (size: GameSize, unit: Units) =>
    Math.round(
        turf.convertLength(EXPERT_HIDING_RADIUS_MILES[size], "miles", unit) *
            1000,
    ) / 1000;

/** A preset distance: the rule book gives both a miles and a metric figure. */
export interface DistancePreset {
    label: string;
    miles: number;
    kilometers: number;
}

const p = (label: string, miles: number, kilometers: number) => ({
    label,
    miles,
    kilometers,
});

/** Radar distances [p.42–43]. The metric figures are the book's, not conversions. */
export const EXPERT_RADAR_PRESETS: Record<GameSize, DistancePreset[]> = {
    small: [
        p("¼ mi / 500 m", 0.25, 0.5),
        p("½ mi / 1 km", 0.5, 1),
        p("1 mi / 2 km", 1, 2),
        p("3 mi / 5 km", 3, 5),
        p("5 mi / 10 km", 5, 10),
    ],
    medium: [
        p("¼ mi / 500 m", 0.25, 0.5),
        p("½ mi / 1 km", 0.5, 1),
        p("1 mi / 2 km", 1, 2),
        p("3 mi / 5 km", 3, 5),
        p("5 mi / 10 km", 5, 10),
    ],
    large: [
        p("¼ mi / 500 m", 0.25, 0.5),
        p("5 mi / 10 km", 5, 10),
        p("10 mi / 15 km", 10, 15),
        p("25 mi / 40 km", 25, 40),
        p("50 mi / 80 km", 50, 80),
    ],
};

/** A radar preset in the app's unit; metric games use the book's figure. */
export const radarSetting = (preset: DistancePreset, unit: Units) =>
    unit === "miles"
        ? { radius: preset.miles, unit: "miles" as const }
        : { radius: preset.kilometers, unit: "kilometers" as const };

/** Thermometer distances [p.32]; the book gives miles only. */
export const EXPERT_THERMOMETER_MILES: Record<GameSize, number[]> = {
    small: [2, 5],
    medium: [2, 5, 10],
    large: [2, 5, 10, 25, 50],
};

/**
 * Degree of latitude/longitude matching [p.37–38]: whole degrees in large
 * games, the next significant figure (0.1°) in small and medium games.
 */
export const expertDegreeStep = (size: GameSize) =>
    size === "large" ? 1 : 0.1;

/**
 * App matching types that implement an Expert Mode matching question
 * [p.34–41]. Custom types stay available so seekers can draw anything the
 * app can't fetch (ecoregions, IHO sea areas, foreign countries…).
 */
export const EXPERT_MATCHING_TYPES = new Set<string>([
    "pick-type",
    // Transit
    "airport",
    "same-train-line",
    // Administrative divisions
    "zone",
    "same-admin-zone",
    // 2nd administrative division in an NYC game [p.36]: "where your 1st
    // administrative division was boroughs, this would be community districts."
    "same-community-district",
    // Major External Body of Water: nearest IHO sea area [p.39].
    "major-water",
    // "Every Rail Stop In Your Zone" photo question [p.28], as a map cut.
    "rail-stops-in-zone",
    "major-city",
    // Other divisions
    "same-latitude",
    "same-longitude",
    // Natural
    "same-landmass",
    "park-full",
    "park",
    // Places of interest
    "theme_park-full",
    "theme_park",
    "zoo-full",
    "zoo",
    "aquarium-full",
    "aquarium",
    "golf_course-full",
    "golf_course",
    "museum-full",
    "museum",
    "cinema-full",
    "cinema",
    // Public utilities
    "hospital-full",
    "hospital-nyc-full",
    "hospital",
    "library-full",
    "library",
    // Draw-your-own
    "custom-zone",
    "custom-points",
]);

/** Question kinds Expert Mode removed [p.2]. */
export const EXPERT_REMOVED_QUESTIONS = new Set(["tentacles", "measuring"]);
