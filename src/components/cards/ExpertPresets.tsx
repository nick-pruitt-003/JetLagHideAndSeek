import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";

import { Label } from "@/components/ui/label";
import {
    MENU_ITEM_CLASSNAME,
    SidebarMenuItem,
} from "@/components/ui/sidebar-l";
import {
    defaultUnit,
    expertMode,
    gameSize,
    questionModified,
} from "@/lib/context";
import {
    EXPERT_RADAR_PRESETS,
    EXPERT_THERMOMETER_MILES,
} from "@/lib/expert-mode";
import { cn } from "@/lib/utils";
import type { RadiusQuestion, ThermometerQuestion } from "@/maps/schema";

const Chips = ({
    heading,
    chips,
    disabled,
}: {
    heading: string;
    chips: { label: string; selected: boolean; onClick: () => void }[];
    disabled?: boolean;
}) => (
    <SidebarMenuItem
        className={`${MENU_ITEM_CLASSNAME} flex-col items-start gap-1.5`}
    >
        <Label className="font-semibold">{heading}</Label>
        <div className="flex flex-wrap gap-1.5">
            {chips.map((chip) => (
                <button
                    key={chip.label}
                    type="button"
                    className={cn(
                        "rounded-md border px-2 py-1 text-xs font-semibold",
                        chip.selected
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background text-foreground",
                    )}
                    onClick={chip.onClick}
                    disabled={disabled}
                >
                    {chip.label}
                </button>
            ))}
        </div>
    </SidebarMenuItem>
);

/**
 * Radar distances for the current Expert game size. Miles games use the
 * mile figure, metric games the book's own metric figure (which is not an
 * exact conversion).
 */
export const ExpertRadarPresets = ({
    data,
    disabled,
}: {
    data: RadiusQuestion;
    disabled?: boolean;
}) => {
    const $expertMode = useStore(expertMode);
    const $gameSize = useStore(gameSize);
    const $defaultUnit = useStore(defaultUnit);
    if (!$expertMode) return null;
    const metric = $defaultUnit !== "miles";

    return (
        <Chips
            heading={`Expert radars (${$gameSize})`}
            disabled={disabled}
            chips={EXPERT_RADAR_PRESETS[$gameSize].map((preset) => {
                const radius = metric ? preset.kilometers : preset.miles;
                const unit = metric ? "kilometers" : "miles";
                return {
                    label: preset.label,
                    selected: data.radius === radius && data.unit === unit,
                    onClick: () => {
                        data.radius = radius;
                        data.unit = unit;
                        questionModified();
                    },
                };
            })}
        />
    );
};

/** Moves the thermometer's end pin to an Expert distance from its start. */
export const ExpertThermometerPresets = ({
    data,
    disabled,
}: {
    data: ThermometerQuestion;
    disabled?: boolean;
}) => {
    const $expertMode = useStore(expertMode);
    const $gameSize = useStore(gameSize);
    if (!$expertMode) return null;

    const start = turf.point([data.lngA, data.latA]);
    const end = turf.point([data.lngB, data.latB]);
    const current = turf.distance(start, end, { units: "miles" });
    // Keep the direction already drawn; default to due east.
    const bearing = current > 0.001 ? turf.bearing(start, end) : 90;

    return (
        <Chips
            heading={`Expert thermometers (${$gameSize}) — sets the end pin`}
            disabled={disabled}
            chips={EXPERT_THERMOMETER_MILES[$gameSize].map((miles) => ({
                label: `${miles} mi`,
                selected: Math.abs(current - miles) < 0.01,
                onClick: () => {
                    const [lng, lat] = turf.destination(start, miles, bearing, {
                        units: "miles",
                    }).geometry.coordinates as [number, number];
                    data.latB = lat;
                    // turf.destination can step past ±180°; the schema
                    // rejects that, so wrap it back into range.
                    data.lngB = ((((lng + 180) % 360) + 360) % 360) - 180;
                    questionModified();
                },
            }))}
        />
    );
};
