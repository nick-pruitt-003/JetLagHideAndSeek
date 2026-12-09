import { z } from "zod";

import { defaultUnit } from "@/lib/context";
import { ICON_COLORS, type IconColorKey } from "@/maps/api/constants";

export const NO_GROUP = "NO_GROUP";

export const determineUnionizedStrings = (
    obj: z.ZodUnion<any> | z.ZodLiteral<any> | z.ZodDefault<any>,
): z.ZodLiteral<any>[] => {
    if (obj instanceof z.ZodUnion) {
        return obj.options.flatMap((option: any) =>
            determineUnionizedStrings(option),
        );
    } else if (obj instanceof z.ZodLiteral) {
        return [obj];
    } else if (obj instanceof z.ZodDefault) {
        return determineUnionizedStrings(obj.unwrap());
    }
    return [];
};

const unitsSchema = z.union([
    z.literal("miles"),
    z.literal("kilometers"),
    z.literal("meters"),
]);

const _iconColorKeys = Object.keys(ICON_COLORS) as IconColorKey[];
const iconColorSchema = z.enum(
    _iconColorKeys as [IconColorKey, ...IconColorKey[]],
);

type IconColor = z.infer<typeof iconColorSchema>;

const randomColor = () =>
    (Object.keys(ICON_COLORS) as IconColor[])[
        Math.floor(Math.random() * Object.keys(ICON_COLORS).length)
    ];

const randomColorExcluding = (excluded: IconColor[] = []) => {
    const options = (Object.keys(ICON_COLORS) as IconColor[]).filter(
        (color) => !excluded.includes(color),
    );

    return options[Math.floor(Math.random() * options.length)];
};

const thermometerQuestionSchema = z
    .object({
        latA: z
            .number()
            .min(-90, "Latitude must not overlap with the poles")
            .max(90, "Latitude must not overlap with the poles"),
        lngA: z
            .number()
            .min(-180, "Longitude must not overlap with the antemeridian")
            .max(180, "Longitude must not overlap with the antemeridian"),
        latB: z
            .number()
            .min(-90, "Latitude must not overlap with the poles")
            .max(90, "Latitude must not overlap with the poles"),
        lngB: z
            .number()
            .min(-180, "Longitude must not overlap with the antemeridian")
            .max(180, "Longitude must not overlap with the antemeridian"),
        warmer: z.boolean().default(true),
        colorA: iconColorSchema.default(() => randomColorExcluding(["green"])),
        colorB: iconColorSchema.default(() => randomColorExcluding(["green"])),
        /** Note that drag is now synonymous with unlocked */
        drag: z.boolean().default(true),
        collapsed: z.boolean().default(false),
        hidden: z.boolean().optional(),
    })
    .transform((question) => {
        if (question.colorA === question.colorB) {
            const keys = Object.keys(ICON_COLORS) as IconColor[];
            question.colorB =
                keys.find((k) => k !== question.colorA) ?? keys[0]!;
        }

        return question;
    });

const ordinaryBaseQuestionSchema = z.object({
    lat: z
        .number()
        .min(-90, "Latitude must not overlap with the poles")
        .max(90, "Latitude must not overlap with the poles"),
    lng: z
        .number()
        .min(-180, "Longitude must not overlap with the antemeridian")
        .max(180, "Longitude must not overlap with the antemeridian"),
    /** Note that drag is now synonymous with unlocked */
    drag: z.boolean().default(true),
    color: iconColorSchema.default(randomColor),
    collapsed: z.boolean().default(false),
    hidden: z.boolean().optional(),
});

const getDefaultUnit = () => {
    try {
        return defaultUnit.get();
    } catch {
        return "miles";
    }
};

const radiusQuestionSchema = ordinaryBaseQuestionSchema.extend({
    radius: z.number().min(0, "You cannot have a negative radius").default(50),
    unit: unitsSchema.default(getDefaultUnit),
    within: z.boolean().default(true),
});

const tentacleLocationsFifteen = z.union([
    z.literal("theme_park").describe("Theme Parks"),
    z.literal("zoo").describe("Zoos"),
    z.literal("aquarium").describe("Aquariums"),
]);

const tentacleLocationsOne = z.union([
    z.literal("museum").describe("Museums"),
    z.literal("hospital").describe("Hospitals"),
    z.literal("cinema").describe("Movie Theaters"),
    z.literal("library").describe("Libraries"),
    z.literal("cafe").describe("Coffee Shops"),
]);

const apiLocationSchema = z.union([
    z.literal("golf_course"),
    z.literal("consulate"),
    z.literal("park"),
    z.literal("peak"),
    tentacleLocationsFifteen,
    tentacleLocationsOne,
]);

/** A named GeoJSON point, as stored for tentacle locations. */
const namedPointFeatureSchema = z.object({
    type: z.literal("Feature"),
    geometry: z.object({
        type: z.literal("Point"),
        coordinates: z.array(z.number()),
    }),
    id: z.union([z.string(), z.number(), z.undefined()]).optional(),
    properties: z.object({
        name: z.any(),
    }),
});

const baseTentacleQuestionSchema = ordinaryBaseQuestionSchema.extend({
    radius: z.number().min(0, "You cannot have a negative radius").default(15),
    unit: unitsSchema.default(getDefaultUnit),
    location: z
        .union([namedPointFeatureSchema, z.literal(false)])
        .default(false),
});
const tentacleQuestionSpecificSchemaFifteen = baseTentacleQuestionSchema.extend(
    {
        locationType: tentacleLocationsFifteen.default("theme_park"),
        places: z.array(z.any()).optional(),
    },
);

const tentacleQuestionSpecificSchemaOne = baseTentacleQuestionSchema.extend({
    locationType: tentacleLocationsOne,
    places: z.array(z.any()).optional(),
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const encompassingTentacleQuestionSchema = baseTentacleQuestionSchema.extend({
    locationType: apiLocationSchema,
    places: z.array(z.any()).optional(),
});

const customTentacleQuestionSchema = baseTentacleQuestionSchema.extend({
    locationType: z.literal("custom").describe("Custom Locations"),
    places: z.array(namedPointFeatureSchema),
});

export const tentacleQuestionSchema = z.union([
    customTentacleQuestionSchema.describe(NO_GROUP),
    tentacleQuestionSpecificSchemaFifteen.describe("15 Miles (Typically)"),
    tentacleQuestionSpecificSchemaOne.describe("1 Mile (Typically)"),
]);

/** OSM administrative levels the zone questions can be asked about. */
const adminLevelSchema = z.union([
    z.literal(2),
    z.literal(3),
    z.literal(4),
    z.literal(5),
    z.literal(6),
    z.literal(7),
    z.literal(8),
    z.literal(9),
    z.literal(10),
]);

/**
 * The whole-territory facility variants. Matching and measuring both offer
 * every one of these, so they are declared once.
 */
const fullFacilityLiterals = [
    z
        .literal("aquarium-full")
        .describe("Aquarium — whole map (small/medium games)"),
    z.literal("zoo-full").describe("Zoo — whole map (small/medium games)"),
    z
        .literal("theme_park-full")
        .describe("Theme Park — whole map (small/medium games)"),
    z
        .literal("peak-full")
        .describe("Mountain — whole map (small/medium games)"),
    z
        .literal("museum-full")
        .describe("Museum — whole map (small/medium games)"),
    z
        .literal("hospital-full")
        .describe("Hospital — whole map (small/medium games)"),
    z
        .literal("hospital-nyc-full")
        .describe("Hospital — NYC curated list, whole map"),
    z
        .literal("cinema-full")
        .describe("Cinema — whole map (small/medium games)"),
    z
        .literal("library-full")
        .describe("Library — whole map (small/medium games)"),
    z
        .literal("golf_course-full")
        .describe("Golf Course — whole map (small/medium games)"),
    z
        .literal("consulate-full")
        .describe("Foreign Consulate — whole map (small/medium games)"),
    z.literal("park-full").describe("Park — whole map (small/medium games)"),
] as const;

/** The hiding-zone (home game) facility variants, shared the same way. */
const homeGameFacilityLiterals = [
    z
        .literal("aquarium")
        .describe("Aquarium — per hiding zone (tap a station)"),
    z.literal("zoo").describe("Zoo — per hiding zone (tap a station)"),
    z
        .literal("theme_park")
        .describe("Theme Park — per hiding zone (tap a station)"),
    z.literal("peak").describe("Mountain — per hiding zone (tap a station)"),
    z.literal("museum").describe("Museum — per hiding zone (tap a station)"),
    z
        .literal("hospital")
        .describe("Hospital — per hiding zone (tap a station)"),
    z.literal("cinema").describe("Cinema — per hiding zone (tap a station)"),
    z.literal("library").describe("Library — per hiding zone (tap a station)"),
    z
        .literal("golf_course")
        .describe("Golf Course — per hiding zone (tap a station)"),
    z
        .literal("consulate")
        .describe("Foreign Consulate — per hiding zone (tap a station)"),
    z.literal("park").describe("Park — per hiding zone (tap a station)"),
] as const;

/** The hiding-zone facility types as plain strings, for runtime checks. */
export const HOME_GAME_FACILITY_TYPES: string[] = homeGameFacilityLiterals.map(
    (literal) => literal.value,
);

/** The whole-territory facility types as plain strings, for runtime checks. */
export const FULL_FACILITY_TYPES: string[] = fullFacilityLiterals.map(
    (literal) => literal.value,
);

const baseMatchingQuestionSchema = ordinaryBaseQuestionSchema.extend({
    same: z.boolean().default(true),
    lengthComparison: z
        .enum(["shorter", "longer", "same", "different"])
        .optional(),
});

const ordinaryMatchingQuestionSchema = baseMatchingQuestionSchema.extend({
    activeOnly: z.boolean().default(false),
    /** IATA codes excluded from Voronoi matching (normalized uppercase in app). */
    disabledAirportIatas: z.array(z.string()).default([]),
    /**
     * OSM refs excluded from Voronoi matching for major-city and *-full
     * facility types (`node/123`, `way/456`, …).
     */
    disabledFacilityOsmRefs: z.array(z.string()).default([]),
    type: z
        .union([
            z
                .literal("pick-type")
                .describe("Choose matching type (no network until you pick)"),
            z
                .literal("same-landmass")
                .describe("Same Landmass (Island/Mainland) Question"),
            z.literal("same-zip").describe("Same ZIP/Postal Code Question"),
            z
                .literal("same-district")
                .describe("Same Political District Question"),
            z
                .literal("major-water")
                .describe("Major External Body of Water (Nearest IHO Sea)"),
            z
                .literal("rail-stops-in-zone")
                .describe("Every Rail Stop In Your Zone (Photo)"),
            z
                .literal("same-community-district")
                .describe("Same NYC Community District (2nd Admin Division)"),
            z
                .literal("airport")
                .describe("Commercial Airport In Zone Question"),
            z
                .literal("major-city")
                .describe("Major City (1,000,000+ people) In Zone Question"),
            z
                .literal("same-latitude")
                .describe("Same Degree of Latitude Question"),
            z
                .literal("same-longitude")
                .describe("Same Degree of Longitude Question"),
            ...fullFacilityLiterals,
        ])
        .default("pick-type"),
    /**
     * Band width for the latitude/longitude types: 1 (whole degree, large
     * games) or 0.1 (next significant figure, small/medium games). Optional
     * so the other types don't carry it in saved JSON.
     */
    degreeStep: z.union([z.literal(1), z.literal(0.1)]).optional(),
});

const zoneMatchingQuestionsSchema = baseMatchingQuestionSchema.extend({
    type: z.union([
        z
            .literal("zone")
            .describe("Same Admin Zone (City/County/State/Borough)"),
        z
            .literal("same-admin-zone")
            .describe("Same Admin Zone (older duplicate, same as above)"),
        z
            .literal("letter-zone")
            .describe("Zone Starts With Same Letter Question"),
    ]),
    cat: z
        .object({ adminLevel: adminLevelSchema })
        // L6 is the NYC borough / county level. Upstream defaulted to L3,
        // which the US doesn't use, so a new zone question found no boundary.
        .default(() => ({ adminLevel: 6 }) as { adminLevel: 6 }),
});

const homeGameMatchingQuestionsSchema = baseMatchingQuestionSchema.extend({
    type: z.union([...homeGameFacilityLiterals]),
});

const hidingZoneMatchingQuestionsSchema = baseMatchingQuestionSchema.extend({
    /** Optional exact route ref for train-line matching (e.g. "7", "A"). */
    lineRef: z.string().default(""),
    type: z.union([
        z
            .literal("same-first-letter-station")
            .describe("Station Starts With Same Letter Question"),
        z
            .literal("same-length-station")
            .describe("Station Has Same Length Question"),
        z
            .literal("same-train-line")
            .describe("Station On Same Train Line Question"),
    ]),
});

const customMatchingQuestionSchema = baseMatchingQuestionSchema.extend({
    type: z.union([
        z.literal("custom-zone").describe("Custom Zone Question"),
        z.literal("custom-points").describe("Custom Points Question"),
    ]),
    geo: z.any(),
});

export const matchingQuestionSchema = z.union([
    zoneMatchingQuestionsSchema.describe(NO_GROUP),
    ordinaryMatchingQuestionSchema.describe(NO_GROUP),
    customMatchingQuestionSchema.describe(NO_GROUP),
    hidingZoneMatchingQuestionsSchema.describe("Hiding Zone Mode"),
    homeGameMatchingQuestionsSchema.describe("Hiding Zone Mode"),
]);

const baseMeasuringQuestionSchema = ordinaryBaseQuestionSchema.extend({
    hiderCloser: z.boolean().default(true),
});

const ordinaryMeasuringQuestionSchema = baseMeasuringQuestionSchema.extend({
    /** Same semantics as matching: excluded `node/…` / `way/…` for *-full / major-city. */
    disabledFacilityOsmRefs: z.array(z.string()).default([]),
    type: z
        .union([
            z
                .literal("pick-type")
                .describe("Choose measuring type (no network until you pick)"),
            z.literal("coastline").describe("Coastline Question"),
            z
                .literal("airport")
                .describe("Commercial Airport In Zone Question"),
            z
                .literal("city")
                .describe("Major City (1,000,000+ people) Question"),
            z
                .literal("highspeed-measure-shinkansen")
                .describe("High-Speed Rail Question"),
            z.literal("admin-measure").describe("Admin Zone Border Question"),
            ...fullFacilityLiterals,
        ])
        .default("pick-type"),
    /**
     * Only the `admin-measure` type reads this; it is optional so the other
     * ordinary measuring types don't carry a dead field in saved/shared JSON.
     */
    cat: z.object({ adminLevel: adminLevelSchema }).optional(),
});

const hidingZoneMeasuringQuestionsSchema = baseMeasuringQuestionSchema.extend({
    type: z.union([
        z.literal("mcdonalds").describe("McDonald's Question"),
        z.literal("seven11").describe("7-Eleven Question"),
        z.literal("rail-measure").describe("Train Station Question"),
    ]),
});

const homeGameMeasuringQuestionsSchema = baseMeasuringQuestionSchema.extend({
    type: z.union([...homeGameFacilityLiterals]),
});

const customMeasuringQuestionSchema = baseMeasuringQuestionSchema.extend({
    type: z.literal("custom-measure").describe("Custom Measuring Question"),
    geo: z.any(),
});

export const measuringQuestionSchema = z.union([
    ordinaryMeasuringQuestionSchema.describe(NO_GROUP),
    customMeasuringQuestionSchema.describe(NO_GROUP),
    hidingZoneMeasuringQuestionsSchema.describe("Hiding Zone Mode"),
    homeGameMeasuringQuestionsSchema.describe("Hiding Zone Mode"),
]);

export const weatherMetricSchema = z.enum([
    "temperature",
    "wind_speed",
    "air_quality",
    "rain_chance",
    "humidity",
]);

/**
 * Expert Mode weather question: "Is your ___ higher or lower than mine?"
 * `samples` is a snapshot of the metric over the play area taken when the
 * question was asked, so the shaded answer doesn't drift as weather changes.
 */
const weatherQuestionSchema = ordinaryBaseQuestionSchema.extend({
    metric: weatherMetricSchema.default("temperature"),
    /** True when the hider's value is higher than the seekers'. */
    higher: z.boolean().default(true),
    /** Seekers' value; defaults to the sampled value at their pin. */
    seekerValue: z.number().nullable().default(null),
    /**
     * [lng, lat] where `seekerValue` applies. Once the pin moves away the
     * sampled value at the new spot is used instead.
     */
    seekerValueAt: z.tuple([z.number(), z.number()]).nullable().default(null),
    /** Unit system the snapshot was fetched in (°F/mph vs °C/km/h). */
    units: z.enum(["imperial", "metric"]).nullable().default(null),
    /** [lng, lat, value] samples on a grid over the play area. */
    samples: z.array(z.tuple([z.number(), z.number(), z.number()])).default([]),
    /** ISO time the samples were fetched. */
    fetchedAt: z.string().nullable().default(null),
    /**
     * The past local moment ("YYYY-MM-DDTHH:mm") the samples show, or null
     * for the weather when they were fetched.
     */
    asOf: z.string().nullable().default(null),
    /**
     * When this question was asked ("YYYY-MM-DDTHH:mm", local), for
     * replaying a game whose questions came hours apart. Null uses the
     * weather time in Options.
     */
    askedAt: z.string().nullable().default(null),
});

export const questionSchema = z.union([
    z.object({
        id: z.literal("radius"),
        key: z.number().default(Math.random),
        data: radiusQuestionSchema,
    }),
    z.object({
        id: z.literal("thermometer"),
        key: z.number().default(Math.random),
        data: thermometerQuestionSchema,
    }),
    z.object({
        id: z.literal("tentacles"),
        key: z.number().default(Math.random),
        data: tentacleQuestionSchema,
    }),
    z.object({
        id: z.literal("measuring"),
        key: z.number().default(Math.random),
        data: measuringQuestionSchema,
    }),
    z.object({
        id: z.literal("matching"),
        key: z.number().default(Math.random),
        data: matchingQuestionSchema,
    }),
    z.object({
        id: z.literal("weather"),
        key: z.number().default(Math.random),
        data: weatherQuestionSchema,
    }),
]);

export const questionsSchema = z.array(questionSchema);

export type Units = z.infer<typeof unitsSchema>;
export type RadiusQuestion = z.infer<typeof radiusQuestionSchema>;
export type WeatherQuestion = z.infer<typeof weatherQuestionSchema>;
export type WeatherMetric = z.infer<typeof weatherMetricSchema>;
export type ThermometerQuestion = z.infer<typeof thermometerQuestionSchema>;
export type TentacleQuestion = z.infer<typeof tentacleQuestionSchema>;
export type APILocations = z.infer<typeof apiLocationSchema>;
export type MatchingQuestion = z.infer<typeof matchingQuestionSchema>;
/** Union-safe access to optional facility OSM exclusions on ordinary matching types. */
export type MatchingQuestionWithFacilityOsmRefs = MatchingQuestion & {
    disabledFacilityOsmRefs?: string[];
};
export type HomeGameMatchingQuestions = z.infer<
    typeof homeGameMatchingQuestionsSchema
>;

export type CustomMatchingQuestion = z.infer<
    typeof customMatchingQuestionSchema
>;
export type CustomMeasuringQuestion = z.infer<
    typeof customMeasuringQuestionSchema
>;
export type MeasuringQuestion = z.infer<typeof measuringQuestionSchema>;
/** OSM admin level a zone/border question is asked about. */
export type AdminLevel = z.infer<typeof adminLevelSchema>;
/** Union-safe access to the optional admin-zone category on measuring types. */
export type MeasuringQuestionWithAdminZone = MeasuringQuestion & {
    cat?: { adminLevel: AdminLevel };
};
export type MeasuringQuestionWithFacilityOsmRefs = MeasuringQuestion & {
    disabledFacilityOsmRefs?: string[];
};
export type HomeGameMeasuringQuestions = z.infer<
    typeof homeGameMeasuringQuestionsSchema
>;
export type Question = z.infer<typeof questionSchema>;
export type Questions = z.infer<typeof questionsSchema>;
export type DeepPartial<T> = {
    [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};
export type TraditionalTentacleQuestion =
    | z.infer<typeof tentacleQuestionSpecificSchemaFifteen>
    | z.infer<typeof tentacleQuestionSpecificSchemaOne>;
export type EncompassingTentacleQuestionSchema = z.infer<
    typeof encompassingTentacleQuestionSchema
>;
export type CustomTentacleQuestion = z.infer<
    typeof customTentacleQuestionSchema
>;
