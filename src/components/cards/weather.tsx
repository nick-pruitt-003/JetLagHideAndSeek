import { useStore } from "@nanostores/react";
import * as React from "react";
import { toast } from "react-toastify";

import { QuestionCard } from "@/components/cards/base";
import {
    applyLatLng,
    type QuestionCardComponentProps,
    questionCardControls,
    ResultRow,
    useQuestionLabel,
} from "@/components/cards/shared";
import { LatitudeLongitude } from "@/components/LatLngPicker";
import { Button } from "@/components/ui/button";
import { Input, RawInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import {
    MENU_ITEM_CLASSNAME,
    SidebarMenuItem,
} from "@/components/ui/sidebar-l";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
    hiderMode,
    isLoading,
    questionModified,
    triggerLocalRefresh,
    weatherAt,
} from "@/lib/context";
import {
    describeWeatherMoment as showMoment,
    normalizeWeatherMoment,
    WEATHER_METRIC_LABELS,
    weatherMetricUnit,
} from "@/maps/api/weather";
import {
    sampleWeather,
    weatherMomentFor,
    weatherThreshold,
    weatherUnitSystem,
} from "@/maps/questions/weather";
import type { WeatherMetric, WeatherQuestion } from "@/maps/schema";

export const WeatherQuestionComponent = ({
    data,
    questionKey,
    sub,
    className,
}: QuestionCardComponentProps<WeatherQuestion>) => {
    useStore(triggerLocalRefresh);
    const $hiderMode = useStore(hiderMode);
    const $isLoading = useStore(isLoading);
    const $weatherAt = useStore(weatherAt);
    const label = useQuestionLabel("weather", questionKey);
    const [fetching, setFetching] = React.useState(false);
    // Label in the units the snapshot was fetched in, not today's default.
    const unit = weatherMetricUnit(
        data.metric,
        data.units ?? weatherUnitSystem(),
    );
    const shownValue = data.samples.length
        ? Math.round(weatherThreshold(data) * 10) / 10
        : data.seekerValue;

    const refresh = React.useCallback(async () => {
        setFetching(true);
        try {
            await sampleWeather(data);
            questionModified();
        } catch (error) {
            toast.error(`Couldn't fetch weather: ${(error as Error).message}`, {
                toastId: "weather-fetch-failed",
            });
        } finally {
            setFetching(false);
        }
    }, [data]);

    // Typing a time fires a change per field (hour, minute…), so wait for
    // a pause before fetching.
    const [askedDraft, setAskedDraft] = React.useState(data.askedAt ?? "");
    const askedTimer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
    React.useEffect(() => () => clearTimeout(askedTimer.current), []);
    // Follow changes from elsewhere (a loaded game, another device).
    React.useEffect(() => {
        setAskedDraft((draft) =>
            normalizeWeatherMoment(draft) === data.askedAt
                ? draft
                : (data.askedAt ?? ""),
        );
    }, [data.askedAt]);
    const setAskedAt = (at: string | null) => {
        data.askedAt = at;
        questionModified();
        clearTimeout(askedTimer.current);
        askedTimer.current = setTimeout(() => void refresh(), 800);
    };
    const effectiveAt = weatherMomentFor(data, $weatherAt);

    // A new question samples the weather once, as soon as it is added.
    const autoFetched = React.useRef(false);
    React.useEffect(() => {
        if (autoFetched.current || data.samples.length || !data.drag) return;
        autoFetched.current = true;
        void refresh();
    }, [data.samples.length, data.drag, refresh]);

    const values = data.samples.map(([, , v]) => v);
    const range = values.length
        ? `${Math.min(...values).toFixed(1)}–${Math.max(...values).toFixed(1)} ${unit}`
        : null;
    const locked = !data.drag || $isLoading || fetching;

    return (
        <QuestionCard
            questionKey={questionKey}
            label={label}
            sub={sub}
            className={className}
            {...questionCardControls(data)}
        >
            <SidebarMenuItem className={MENU_ITEM_CLASSNAME}>
                <Select<WeatherMetric>
                    trigger="Weather metric"
                    options={WEATHER_METRIC_LABELS}
                    value={data.metric}
                    onValueChange={(metric) => {
                        // A different metric invalidates the snapshot.
                        data.metric = metric;
                        data.samples = [];
                        data.seekerValue = null;
                        data.seekerValueAt = null;
                        data.units = null;
                        data.fetchedAt = null;
                        data.asOf = null;
                        autoFetched.current = false;
                        questionModified();
                    }}
                    disabled={locked}
                />
            </SidebarMenuItem>
            <LatitudeLongitude
                latitude={data.lat}
                longitude={data.lng}
                colorName={data.color}
                onChange={applyLatLng(data)}
                disabled={locked}
            />
            <SidebarMenuItem
                className={`${MENU_ITEM_CLASSNAME} flex-col items-stretch gap-1.5`}
            >
                <Label
                    className="font-semibold"
                    htmlFor={`asked-${questionKey}`}
                >
                    Time asked
                </Label>
                <div className="flex flex-row gap-2">
                    <RawInput
                        type="datetime-local"
                        id={`asked-${questionKey}`}
                        className="[color-scheme:dark] rounded-md p-2"
                        value={askedDraft}
                        placeholder={$weatherAt ?? ""}
                        onChange={(e) => {
                            setAskedDraft(e.target.value);
                            const at = normalizeWeatherMoment(e.target.value);
                            if (at) setAskedAt(at);
                            else if (
                                !e.target.value &&
                                !e.target.validity.badInput
                            )
                                setAskedAt(null);
                        }}
                        disabled={locked}
                    />
                    <Button
                        variant="outline"
                        onClick={() => {
                            setAskedDraft("");
                            setAskedAt(null);
                        }}
                        disabled={locked || !data.askedAt}
                    >
                        Clear
                    </Button>
                </div>
                <p className="text-xs text-muted-foreground leading-tight">
                    {data.askedAt
                        ? "This question's own time, local to the play area."
                        : $weatherAt
                          ? `Blank: uses Options (${showMoment($weatherAt)}).`
                          : "Blank: uses Options (the weather right now)."}
                </p>
            </SidebarMenuItem>
            <SidebarMenuItem
                className={`${MENU_ITEM_CLASSNAME} flex-col items-stretch gap-1.5`}
            >
                <Label className="font-semibold">
                    Seekers&apos; {WEATHER_METRIC_LABELS[data.metric]} ({unit})
                </Label>
                <div className="flex flex-row gap-2">
                    <Input
                        type="number"
                        className="rounded-md p-2"
                        value={
                            shownValue === null || Number.isNaN(shownValue)
                                ? ""
                                : shownValue
                        }
                        placeholder="Fetching…"
                        onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (!Number.isFinite(v)) return;
                            // A typed value belongs to the pin's current spot.
                            data.seekerValueAt = [data.lng, data.lat];
                            questionModified((data.seekerValue = v));
                        }}
                        disabled={locked}
                    />
                    <Button onClick={refresh} disabled={locked}>
                        {fetching ? "Fetching…" : "Refresh"}
                    </Button>
                </div>
                <p className="text-xs text-muted-foreground leading-tight">
                    {data.fetchedAt
                        ? data.asOf
                            ? `Open-Meteo weather for ${showMoment(data.asOf)} (local time) · map reads ${range}. `
                            : `Open-Meteo snapshot from ${new Date(
                                  data.fetchedAt,
                              ).toLocaleTimeString()} · map reads ${range}. `
                        : "Samples the play area from Open-Meteo. "}
                    Edit the value to match the seekers&apos; weather app. Model
                    weather is coarse (a few km), so treat small-game results as
                    rough.
                </p>
                {data.fetchedAt &&
                    !fetching &&
                    (data.asOf ?? null) !== effectiveAt && (
                        <p className="text-xs text-orange-500 leading-tight">
                            {data.askedAt ? "Time asked" : "Options"} is set to{" "}
                            {effectiveAt
                                ? showMoment(effectiveAt)
                                : "the weather right now"}
                            . Tap Refresh to use it.
                        </p>
                    )}
            </SidebarMenuItem>
            <ResultRow>
                <ToggleGroup
                    className="grow"
                    type="single"
                    value={data.higher ? "higher" : "lower"}
                    onValueChange={(value: "higher" | "lower") => {
                        if (!value) return;
                        questionModified((data.higher = value === "higher"));
                    }}
                    disabled={!!$hiderMode || locked}
                >
                    <ToggleGroupItem value="lower">Lower</ToggleGroupItem>
                    <ToggleGroupItem value="higher">Higher</ToggleGroupItem>
                </ToggleGroup>
            </ResultRow>
        </QuestionCard>
    );
};
