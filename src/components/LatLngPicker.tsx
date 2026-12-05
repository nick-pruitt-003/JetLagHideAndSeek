import { useStore } from "@nanostores/react";
import {
    ClipboardCopyIcon,
    ClipboardPasteIcon,
    EditIcon,
    EllipsisIcon,
    LocateIcon,
    MapPinIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "react-toastify";

import { Button } from "@/components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/components/ui/command";
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";
import { SidebarMenuItem } from "@/components/ui/sidebar-l";
import { useDebounce } from "@/hooks/useDebounce";
import { isLoading, mapPickMode } from "@/lib/context";
import { cn } from "@/lib/utils";
import {
    determineName,
    geocode,
    ICON_COLOR_USE_DARK_TEXT,
    ICON_COLORS,
} from "@/maps/api";

const parseCoordinatesFromText = (
    text: string,
): { lat: number | null; lng: number | null } => {
    // Format: decimal degrees (e.g., 37.7749, -122.4194 or 37,7749, -122,4194)
    const decimalPattern = /(-?\d+[.,]\d+)\s*,\s*(-?\d+[.,]\d+)/;

    // Format: degrees, minutes, seconds (e.g., 37°46'26"N, 122°25'10"W)
    const dmsPattern =
        /(\d+)°\s*(\d+)['′]?\s*(?:(\d+(?:\.\d+)?)["″]?\s*)?([NS])[,\s]+(\d+)°\s*(\d+)['′]?\s*(?:(\d+(?:\.\d+)?)["″]?\s*)?([EW])/i;

    // Format: decimal degrees with cardinal directions (e.g., 48,89607° N, 9,09885° E or 48.89607° N, 9.09885° E)
    const decimalCardinalPattern =
        /(\d+[.,]\d+)°\s*([NS])\s*,\s*(\d+[.,]\d+)°\s*([EW])/i;

    const decimalMatch = text.match(decimalPattern);
    if (decimalMatch) {
        return {
            lat: parseFloat(decimalMatch[1].replace(",", ".")),
            lng: parseFloat(decimalMatch[2].replace(",", ".")),
        };
    }

    const dmsMatch = text.match(dmsPattern);
    if (dmsMatch) {
        let lat =
            parseInt(dmsMatch[1]) +
            parseInt(dmsMatch[2]) / 60 +
            (parseFloat(dmsMatch[3]) || 0) / 3600;
        let lng =
            parseInt(dmsMatch[5]) +
            parseInt(dmsMatch[6]) / 60 +
            (parseFloat(dmsMatch[7]) || 0) / 3600;

        if (dmsMatch[4].toUpperCase() === "S") lat = -lat;
        if (dmsMatch[8].toUpperCase() === "W") lng = -lng;

        return { lat, lng };
    }

    const decimalCardinalMatch = text.match(decimalCardinalPattern);
    if (decimalCardinalMatch) {
        let lat = parseFloat(decimalCardinalMatch[1].replace(",", "."));
        let lng = parseFloat(decimalCardinalMatch[3].replace(",", "."));

        if (decimalCardinalMatch[2].toUpperCase() === "S") lat = -lat;
        if (decimalCardinalMatch[4].toUpperCase() === "W") lng = -lng;

        return { lat, lng };
    }

    return { lat: null, lng: null };
};

const LatLngEditForm = ({
    latitude,
    longitude,
    onChange,
    disabled,
}: {
    latitude: number;
    longitude: number;
    onChange: (lat: number | null, lng: number | null) => void;
    disabled?: boolean;
}) => {
    const [inputValue, setInputValue] = useState("");
    const debouncedValue = useDebounce<string>(inputValue);
    const [results, setResults] = useState<any[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(false);

    useEffect(() => {
        // Debounced query effect: resetting/loading-flag bookkeeping is
        // the whole point, so `set-state-in-effect` warnings are expected.

        if (debouncedValue === "") {
            setResults([]);
            return;
        } else {
            setLoading(true);
            setResults([]);
            geocode(debouncedValue, "en", false)
                .then((x) => {
                    setResults(x);
                    setLoading(false);
                })
                .catch(() => {
                    setError(true);
                    setLoading(false);
                });
        }
    }, [debouncedValue]);

    const _latlngLabels = results.map((r) => determineName(r));
    const _latlngLabelCounts: Record<string, number> = {};
    _latlngLabels.forEach((l) => {
        _latlngLabelCounts[l] = (_latlngLabelCounts[l] || 0) + 1;
    });
    const _latlngLabelByKey: Record<string, string> = {};
    const _latlngOcc: Record<string, number> = {};
    results.forEach((r) => {
        const key = `${r.properties.osm_id}${r.properties.name}`;
        const lbl = determineName(r);
        const idx = (_latlngOcc[lbl] = (_latlngOcc[lbl] || 0) + 1);
        _latlngLabelByKey[key] =
            _latlngLabelCounts[lbl] > 1 ? `${lbl} (${idx})` : lbl;
    });

    return (
        <>
            <Command shouldFilter={false}>
                <CommandInput
                    placeholder="Search place..."
                    onKeyUp={(x) => setInputValue(x.currentTarget.value)}
                    disabled={disabled}
                />
                <CommandList>
                    <CommandEmpty>
                        {loading
                            ? "Loading..."
                            : error
                              ? "Error loading places."
                              : "No locations found."}
                    </CommandEmpty>
                    <CommandGroup>
                        {results.map((result) => (
                            <CommandItem
                                key={`${result.properties.osm_id}${result.properties.name}`}
                                onSelect={() => {
                                    const coords = result.geometry.coordinates;
                                    onChange(coords[0], coords[1]);
                                }}
                                className="cursor-pointer"
                            >
                                {(() => {
                                    const _key = `${result.properties.osm_id}${result.properties.name}`;
                                    return (
                                        _latlngLabelByKey[_key] ||
                                        determineName(result)
                                    );
                                })()}
                            </CommandItem>
                        ))}
                    </CommandGroup>
                </CommandList>
            </Command>
            <div className="flex gap-2 items-center">
                <Label className="min-w-16">Latitude</Label>
                <Input
                    type="number"
                    value={Math.abs(latitude)}
                    min={0}
                    max={90}
                    onChange={(e) => {
                        if (isNaN(parseFloat(e.target.value))) return;
                        onChange(
                            parseFloat(e.target.value) *
                                (latitude !== 0 ? Math.sign(latitude) : -1),
                            null,
                        );
                    }}
                    disabled={disabled}
                />
                <Button
                    variant="outline"
                    onClick={() => onChange(-latitude, null)}
                    disabled={disabled}
                >
                    {latitude > 0 ? "N" : "S"}
                </Button>
            </div>
            <div className="flex gap-2 items-center">
                <Label className="min-w-16">Longitude</Label>
                <Input
                    type="number"
                    value={Math.abs(longitude)}
                    min={0}
                    max={180}
                    onChange={(e) => {
                        if (isNaN(parseFloat(e.target.value))) return;
                        onChange(
                            null,
                            parseFloat(e.target.value) *
                                (longitude !== 0 ? Math.sign(longitude) : -1),
                        );
                    }}
                    disabled={disabled}
                />
                <Button
                    variant="outline"
                    onClick={() => onChange(null, -longitude)}
                    disabled={disabled}
                >
                    {longitude > 0 ? "E" : "W"}
                </Button>
            </div>
        </>
    );
};

export const LatitudeLongitude = ({
    latitude,
    longitude,
    onChange,
    label = "Location",
    colorName,
    children,
    disabled,
    inlineEdit = false,
}: {
    latitude: number;
    longitude: number;
    onChange: (lat: number | null, lng: number | null) => void;
    label?: string;
    colorName?: keyof typeof ICON_COLORS;
    className?: string;
    children?: React.ReactNode;
    disabled?: boolean;
    inlineEdit?: boolean;
}) => {
    const $isLoading = useStore(isLoading);
    const [editing, setEditing] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);

    const color = colorName ? ICON_COLORS[colorName] : "transparent";
    const coords = `${Math.abs(latitude).toFixed(5)}° ${latitude > 0 ? "N" : "S"}, ${Math.abs(longitude).toFixed(5)}° ${longitude > 0 ? "E" : "W"}`;

    const pickOnMap = () =>
        mapPickMode.set((lat, lng) => {
            onChange(lat, lng);
        });

    const useMyLocation = () => {
        if (!navigator || !navigator.geolocation)
            return alert("Geolocation not supported");

        isLoading.set(true);

        toast.promise(
            new Promise<GeolocationPosition>((resolve, reject) => {
                navigator.geolocation.getCurrentPosition(resolve, reject, {
                    maximumAge: 0,
                    enableHighAccuracy: true,
                });
            })
                .then((position) => {
                    onChange(
                        position.coords.latitude,
                        position.coords.longitude,
                    );
                })
                .finally(() => {
                    isLoading.set(false);
                }),
            {
                pending: "Fetching location",
                success: "Location fetched",
                error: "Could not fetch location",
            },
            { autoClose: 500 },
        );
    };

    const pasteCoordinates = () => {
        if (!navigator || !navigator.clipboard) {
            toast.error("Clipboard API not supported in your browser");
            return;
        }

        isLoading.set(true);

        toast.promise(
            navigator.clipboard
                .readText()
                .then((text) => {
                    const parsed = parseCoordinatesFromText(text);
                    if (parsed.lat !== null && parsed.lng !== null) {
                        onChange(parsed.lat, parsed.lng);
                        return;
                    }
                    throw new Error(
                        "Could not find coordinates in clipboard content",
                    );
                })
                .finally(() => {
                    isLoading.set(false);
                }),
            {
                pending: "Reading from clipboard",
                success: "Coordinates set from clipboard",
                error: "No valid coordinates found in clipboard",
            },
            { autoClose: 1000 },
        );
    };

    const copyCoordinates = () => {
        if (!navigator || !navigator.clipboard) {
            toast.error("Clipboard API not supported in your browser");
            return;
        }

        toast.promise(
            navigator.clipboard.writeText(
                `${Math.abs(latitude)}°${latitude > 0 ? "N" : "S"}, ${Math.abs(
                    longitude,
                )}°${longitude > 0 ? "E" : "W"}`,
            ),
            {
                pending: "Writing to clipboard...",
                success: "Coordinates copied!",
                error: "An error occurred while copying",
            },
            { autoClose: 1000 },
        );
    };

    const darkText = !!colorName && ICON_COLOR_USE_DARK_TEXT.has(colorName);

    if (inlineEdit) {
        return (
            <>
                <SidebarMenuItem
                    style={{ backgroundColor: color }}
                    className={cn(
                        "p-2 rounded-md space-y-1 mt-2",
                        $isLoading && "brightness-50",
                    )}
                >
                    <div className="flex flex-col gap-2 w-full mb-2">
                        <LatLngEditForm
                            latitude={latitude}
                            longitude={longitude}
                            onChange={onChange}
                            disabled={disabled}
                        />
                    </div>
                    <div className="flex justify-center gap-2">
                        <Button
                            variant="outline"
                            onClick={useMyLocation}
                            disabled={disabled}
                            title="Set to current location"
                            aria-label="Set to current location"
                        >
                            <LocateIcon aria-hidden="true" />
                        </Button>
                        <Button
                            variant="outline"
                            onClick={pasteCoordinates}
                            disabled={disabled}
                            title="Paste coordinates from clipboard"
                            aria-label="Paste coordinates from clipboard"
                        >
                            <ClipboardPasteIcon aria-hidden="true" />
                        </Button>
                        <Button
                            variant="outline"
                            onClick={copyCoordinates}
                            title="Copy coordinates to clipboard"
                            aria-label="Copy coordinates to clipboard"
                        >
                            <ClipboardCopyIcon aria-hidden="true" />
                        </Button>
                    </div>
                </SidebarMenuItem>
                {children}
            </>
        );
    }

    // One header line and three buttons: the two moves people make during a
    // game get words, everything else sits behind "More". On a phone this
    // halves the height of every pin compared with five bare icons.
    return (
        <>
            <SidebarMenuItem
                style={{ backgroundColor: color }}
                className={cn(
                    "p-2 rounded-md mt-2 flex flex-col gap-2",
                    $isLoading && "brightness-50",
                )}
            >
                <div
                    className={cn(
                        "flex flex-wrap justify-between items-baseline gap-x-3",
                        $isLoading && "opacity-50",
                    )}
                    style={{ color: darkText ? "black" : undefined }}
                >
                    <div className="text-lg font-semibold font-poppins leading-tight">
                        {label}
                    </div>
                    <div className="tabular-nums text-xs font-oxygen">
                        {coords}
                    </div>
                </div>
                {/* Words only when there's room: the desktop sidebar is too
                    narrow for both labels plus More, so it shows icons. */}
                <div className="@container">
                    <div className="flex gap-2">
                        <Button
                            variant="outline"
                            className="flex-1 min-w-0 px-2"
                            title="Pick location on map"
                            aria-label="Pick on map"
                            disabled={disabled}
                            onClick={pickOnMap}
                        >
                            <MapPinIcon aria-hidden="true" />
                            <span className="hidden @[19rem]:inline">
                                Pick on map
                            </span>
                        </Button>
                        <Button
                            variant="outline"
                            className="flex-1 min-w-0 px-2"
                            title="Set to current location"
                            aria-label="My location"
                            disabled={disabled}
                            onClick={useMyLocation}
                        >
                            <LocateIcon aria-hidden="true" />
                            <span className="hidden @[19rem]:inline">
                                My location
                            </span>
                        </Button>
                        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                            <PopoverTrigger asChild>
                                <Button
                                    variant="outline"
                                    className="shrink-0 px-3"
                                    title={`More for ${label}`}
                                    aria-label={`More for ${label}`}
                                >
                                    <EllipsisIcon aria-hidden="true" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent
                                align="end"
                                className="w-56 p-1 flex flex-col"
                            >
                                {[
                                    {
                                        icon: EditIcon,
                                        text: "Edit coordinates",
                                        run: () => setEditing(true),
                                        off: disabled,
                                    },
                                    {
                                        icon: ClipboardPasteIcon,
                                        text: "Paste coordinates",
                                        run: pasteCoordinates,
                                        off: disabled,
                                    },
                                    {
                                        icon: ClipboardCopyIcon,
                                        text: "Copy coordinates",
                                        run: copyCoordinates,
                                        off: false,
                                    },
                                ].map(({ icon: Icon, text, run, off }) => (
                                    <Button
                                        key={text}
                                        variant="ghost"
                                        className="justify-start h-11"
                                        disabled={off}
                                        onClick={() => {
                                            setMoreOpen(false);
                                            run();
                                        }}
                                    >
                                        <Icon aria-hidden="true" />
                                        {text}
                                    </Button>
                                ))}
                            </PopoverContent>
                        </Popover>
                    </div>
                </div>
            </SidebarMenuItem>
            <Dialog open={editing} onOpenChange={setEditing}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle className="text-2xl">
                            Update {label}
                        </DialogTitle>
                    </DialogHeader>
                    <LatLngEditForm
                        latitude={latitude}
                        longitude={longitude}
                        onChange={onChange}
                        disabled={disabled}
                    />
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button>Done</Button>
                        </DialogClose>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            {children}
        </>
    );
};
