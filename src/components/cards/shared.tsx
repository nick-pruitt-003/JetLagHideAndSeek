import { useStore } from "@nanostores/react";
import type * as React from "react";
import { useEffect, useState } from "react";

import CustomInitDialog from "@/components/CustomInitDialog";
import PresetsDialog from "@/components/PresetsDialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    MENU_ITEM_CLASSNAME,
    SidebarMenuItem,
} from "@/components/ui/sidebar-l";
import { UnitSelect } from "@/components/UnitSelect";
import {
    drawingQuestionKey,
    isLoading,
    questionModified,
    questions,
} from "@/lib/context";
import { cn } from "@/lib/utils";
import { findAdminLevelsAt } from "@/maps/api";
import type { Question, Units } from "@/maps/schema";
import { determineUnionizedStrings, NO_GROUP } from "@/maps/schema";

/** Props every question card takes; `data` is that card's own question. */
export type QuestionCardComponentProps<T> = {
    data: T;
    questionKey: number;
    sub?: string;
    className?: string;
};

/** One member of a discriminated-union question schema. */
type UnionSchemaOption = { description?: string | undefined; shape: any };

const literalEntries = (option: UnionSchemaOption, field: string) =>
    determineUnionizedStrings(option.shape[field]).map(
        (literal) => [literal.value, literal.description] as [string, string],
    );

/**
 * Select options for the schema members that opted out of grouping
 * (`NO_GROUP`), keyed by the question's discriminator field.
 */
export const ungroupedTypeOptions = (
    options: readonly UnionSchemaOption[],
    field: string,
) =>
    Object.fromEntries(
        options
            .filter((option) => option.description === NO_GROUP)
            .flatMap((option) => literalEntries(option, field)),
    );

/**
 * Grouped Select options, merging schema members that share a group label
 * (e.g. several "Hiding Zone Mode" members).
 */
export const groupedTypeOptions = (
    options: readonly UnionSchemaOption[],
    field: string,
    { disabled = false }: { disabled?: boolean } = {},
) =>
    options
        .filter((option) => option.description !== NO_GROUP)
        .reduce<
            Record<
                string,
                { disabled: boolean; options: Record<string, string> }
            >
        >((acc, option) => {
            const group = option.description!;
            const entries = Object.fromEntries(literalEntries(option, field));

            acc[group] = {
                disabled,
                options: { ...acc[group]?.options, ...entries },
            };

            return acc;
        }, {});

const QUESTION_LABELS: Record<Question["id"], string> = {
    radius: "Radius",
    thermometer: "Thermometer",
    tentacles: "Tentacles",
    matching: "Matching",
    measuring: "Measuring",
    weather: "Weather",
};

/**
 * Card heading: the question's kind plus its position among the questions of
 * that same kind ("Radius 2").
 */
export const useQuestionLabel = (id: Question["id"], questionKey: number) => {
    const $questions = useStore(questions);

    const index =
        $questions
            .filter((q) => q.id === id)
            .map((q) => q.key)
            .indexOf(questionKey) + 1;

    return `${QUESTION_LABELS[id]}\n    ${index}`;
};

/**
 * Wires the card chrome — collapse, lock, hide — to the question's own data.
 * Spread into `QuestionCard`.
 */
export const questionCardControls = (data: {
    collapsed?: boolean;
    drag: boolean;
    hidden?: boolean;
}) => ({
    collapsed: data.collapsed,
    setCollapsed: (collapsed: boolean) => {
        data.collapsed = collapsed; // Doesn't trigger a re-render so no need for questionModified
    },
    locked: !data.drag,
    setLocked: (locked: boolean) => questionModified((data.drag = !locked)),
    hidden: data.hidden,
    setHidden: (hidden: boolean) => questionModified((data.hidden = hidden)),
});

/**
 * OSM admin-level labels for the zone/border pickers, NYC-metro meaning
 * first since that is where this fork is played. Checked against OSM on
 * 2026-10-07: NYC is L5; each borough is both a county (L6, "Kings County")
 * and a borough (L7, "Brooklyn") with the same outline; NJ/NY counties and
 * CT planning regions are L6; NY towns are L7; Newark and Stamford are L8.
 * The US doesn't use L3. Other countries use the levels differently.
 */
const ADMIN_LEVEL_OPTIONS: Record<string, string> = {
    2: "Admin L2 (country)",
    3: "Admin L3 (not used in the US)",
    4: "Admin L4 (state)",
    5: "Admin L5 (New York City as a whole)",
    6: "Admin L6 (county — NYC borough, NJ/NY county, CT region)",
    7: "Admin L7 (NYC borough — same as L6 — or NY town)",
    8: "Admin L8 (city/town, e.g. Newark, Stamford)",
    9: "Admin L9 (city subdivision; rarely mapped)",
    10: "Admin L10 (neighborhood; rarely mapped)",
};

/**
 * Admin levels with a boundary at `lat`/`lng`, or null while unknown (still
 * loading, or the lookup failed). Unknown means every level stays selectable.
 */
export const useAdminLevelsAt = (
    lat: number,
    lng: number,
    enabled: boolean = true,
) => {
    const [levels, setLevels] = useState<Set<number> | null>(null);
    useEffect(() => {
        let cancelled = false;
        setLevels(null);
        if (!enabled) return;
        // Wait for the pin to settle: dragging fires many coordinate updates.
        const timer = setTimeout(() => {
            findAdminLevelsAt(lat, lng)
                .then((found) => {
                    // An empty answer usually means a failed or cancelled
                    // query, not a point outside every boundary.
                    if (!cancelled && found.size > 0) setLevels(found);
                })
                .catch(() => {});
        }, 400);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [lat, lng, enabled]);
    return levels;
};

/**
 * Zone-picker options, with levels that have no boundary at the pin moved to
 * a greyed-out group. Picking one of those would find nothing to measure or
 * match against. Pass `levels = null` to leave every level selectable.
 */
export const adminLevelGroups = (levels: Set<number> | null) => {
    if (!levels) return { options: ADMIN_LEVEL_OPTIONS };
    const here: Record<string, string> = {};
    const missing: Record<string, string> = {};
    for (const [level, label] of Object.entries(ADMIN_LEVEL_OPTIONS)) {
        (levels.has(Number(level)) ? here : missing)[level] = label;
    }
    return {
        groups: {
            "At this location": here,
            "None at this location": { disabled: true, options: missing },
        },
    };
};

/** Writes back whichever of the two coordinates the picker changed. */
export const applyLatLng =
    (data: { lat: number; lng: number }) =>
    (lat: number | null, lng: number | null) => {
        if (lat !== null) {
            data.lat = lat;
        }
        if (lng !== null) {
            data.lng = lng;
        }
        questionModified();
    };

export const HidingZoneClickNotice = () => (
    <span className="px-2 text-center text-orange-500">
        Answering this won&apos;t shade the map. Open the Hiding Zone panel and
        tap a station to see what it rules out there. To shade the whole map,
        pick the &ldquo;whole map&rdquo; version of this question instead.
    </span>
);

/** Numeric radius plus its unit, as used by the radius and tentacle cards. */
export const RadiusUnitRow = ({
    data,
    disabled,
}: {
    data: { radius: number; unit: Units };
    disabled?: boolean;
}) => (
    <SidebarMenuItem>
        <div className={cn(MENU_ITEM_CLASSNAME, "gap-2 flex flex-row")}>
            <Input
                type="number"
                className="rounded-md p-2 w-16"
                value={data.radius}
                disabled={disabled}
                onChange={(e) => {
                    // An empty or half-typed field parses to NaN, which would
                    // poison every downstream distance calculation.
                    const radius = parseFloat(e.target.value);
                    if (!Number.isFinite(radius)) return;
                    questionModified((data.radius = radius));
                }}
            />
            <UnitSelect
                unit={data.unit}
                disabled={disabled}
                onChange={(unit) => questionModified((data.unit = unit))}
            />
        </div>
    </SidebarMenuItem>
);

/**
 * "To modify …, enable it: [x] and use the buttons at the bottom left of the
 * map." plus the presets shortcut, shared by every draw-your-own question.
 */
export const DrawingEnableNotice = ({
    subject,
    questionKey,
    data,
    presetTypeHint,
    disabled,
}: {
    /** What is being drawn, e.g. "tentacle locations" — also the a11y name. */
    subject: string;
    questionKey: number;
    data: any;
    presetTypeHint: string;
    disabled?: boolean;
}) => {
    const $drawingQuestionKey = useStore(drawingQuestionKey);

    return (
        <>
            <p className="px-2 mb-1 text-center text-orange-500">
                To modify {subject}, enable it:
                <Checkbox
                    className="mx-1 my-1"
                    aria-label={`Enable drawing ${subject} on the map`}
                    checked={$drawingQuestionKey === questionKey}
                    onCheckedChange={(checked) => {
                        if (checked) {
                            drawingQuestionKey.set(questionKey);
                        } else {
                            drawingQuestionKey.set(-1);
                        }
                    }}
                    disabled={disabled}
                />
                and use the buttons at the bottom left of the map.
            </p>
            <div className="flex justify-center mb-2">
                <PresetsDialog data={data} presetTypeHint={presetTypeHint} />
            </div>
        </>
    );
};

/**
 * `CustomInitDialog` with a single handler: cards initialise custom geometry
 * the same way for both choices apart from which seed they use.
 */
export const CustomInitChoiceDialog = ({
    open,
    onOpenChange,
    onChoice,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onChoice: (choice: "blank" | "prefill") => void | Promise<void>;
}) => {
    // Callers own their error reporting; this is the backstop that keeps a
    // rejected choice from becoming an unhandled promise rejection.
    const run = async (choice: "blank" | "prefill") => {
        try {
            await onChoice(choice);
        } catch (error) {
            console.error("Custom question initialization failed", error);
        }
    };

    return (
        <CustomInitDialog
            open={open}
            onOpenChange={onOpenChange}
            onBlank={() => run("blank")}
            onPrefill={() => run("prefill")}
        />
    );
};

/** The "Result" label plus whichever toggle group the question answers with. */
export const ResultRow = ({
    className,
    labelClassName,
    children,
}: {
    className?: string;
    labelClassName?: string;
    children: React.ReactNode;
}) => {
    const $isLoading = useStore(isLoading);

    return (
        <div className={cn("flex gap-2 items-center p-2", className)}>
            <Label
                className={cn(
                    "font-semibold text-lg",
                    $isLoading && "text-muted-foreground",
                    labelClassName,
                )}
            >
                Result
            </Label>
            {children}
        </div>
    );
};
