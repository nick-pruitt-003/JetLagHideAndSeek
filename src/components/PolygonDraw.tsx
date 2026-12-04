import "leaflet-draw/dist/leaflet.draw.css";

import { useStore } from "@nanostores/react";
import * as turf from "@turf/turf";
import type {
    Feature,
    FeatureCollection,
    MultiPolygon,
    Point as GeoJSONPoint,
    Polygon as GeoJSONPolygon,
} from "geojson";
import L from "leaflet";
import uniqBy from "lodash/uniqBy";
import { useEffect, useRef, useState } from "react";
import { FeatureGroup, Marker, Polygon, Polyline, useMap } from "react-leaflet";
import { EditControl } from "react-leaflet-draw";

import { LatitudeLongitude } from "@/components/LatLngPicker";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SidebarMenu } from "@/components/ui/sidebar-l";
import {
    drawingQuestionKey,
    mapGeoJSON,
    polyGeoJSON,
    questionModified,
    questions,
} from "@/lib/context";
import { CacheType, clearCache } from "@/maps/api";
import { lngLatToText } from "@/maps/geo-utils";
import { areaPolygons, mergedOutlines } from "@/maps/geo-utils/operators";
import type {
    CustomMatchingQuestion,
    CustomMeasuringQuestion,
    CustomTentacleQuestion,
    Question,
} from "@/maps/schema";

/** The drawn layers, or null when the feature group is not mounted yet. */
const drawnLayers = (featureGroup: any): any[] | null =>
    featureGroup?._layers ? Object.values(featureGroup._layers) : null;

/** Drops the layers that are re-rendered from question data instead. */
const removeLayersExcept = (
    featureGroup: any,
    keep: (options: any) => boolean,
) => {
    if (!featureGroup?._layers) return;

    Object.values(featureGroup._layers).forEach((layer: any) => {
        if (!keep(layer.options)) {
            featureGroup.removeLayer(layer);
        }
    });
};

/**
 * Leaflet sometimes hands back the same point twice. Used for tentacle places,
 * matching points and measuring features alike, so it stays on the shared
 * point-feature shape rather than one question's type.
 */
const uniqueByCoordinates = <T extends Feature<GeoJSONPoint>>(features: T[]) =>
    uniqBy(features, (x) => x.geometry.coordinates.join(","));

const swapCoordinates = (geojson: any) => {
    return JSON.parse(JSON.stringify(geojson), (_key, value) => {
        if (
            Array.isArray(value) &&
            value.length >= 2 &&
            typeof value[0] === "number" &&
            typeof value[1] === "number"
        ) {
            return [value[1], value[0], ...value.slice(2)];
        }
        return value;
    });
};

/**
 * Red outline for the shapes mirroring a question's saved geometry. `isSpecial`
 * is forwarded into the Leaflet layer options so onChange can tell these
 * re-rendered layers apart from freshly drawn ones.
 */
const outlinedShape = (feature: any) => ({
    positions: swapCoordinates(feature.geometry.coordinates),
    isSpecial: true,
    stroke: true,
    pathOptions: { color: "red" },
    fill: false,
});

/**
 * Marker whose dialog edits the point's coordinates in place. Tentacle points
 * also carry an editable name; matching and measuring points do not.
 */
const EditablePointMarker = ({
    point,
    editableName = false,
}: {
    point:
        | CustomTentacleQuestion["places"][number]
        | CustomMatchingQuestion["geo"][number]
        | CustomMeasuringQuestion["geo"]["features"][number];
    editableName?: boolean;
}) => {
    const [open, setOpen] = useState(false);

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <Marker
                position={[
                    point.geometry.coordinates[1],
                    point.geometry.coordinates[0],
                ]}
                // @ts-expect-error These are passed to options, so they are not typed
                properties={editableName ? point.properties : undefined}
                isDialog={editableName ? undefined : true}
                eventHandlers={{
                    click: () => {
                        setOpen(true);
                    },
                }}
            />
            <DialogContent>
                <div className="flex flex-col gap-2">
                    {editableName && (
                        <Input
                            className="text-center text-2xl! font-bold font-poppins mt-3"
                            value={point.properties?.name ?? ""}
                            onChange={(e) => {
                                // Drawn points can arrive without properties.
                                point.properties ??=
                                    {} as typeof point.properties;
                                point.properties.name = e.target.value;
                                questionModified();
                            }}
                        />
                    )}
                    <SidebarMenu>
                        <LatitudeLongitude
                            latitude={point.geometry.coordinates[1]}
                            longitude={point.geometry.coordinates[0]}
                            inlineEdit
                            onChange={(lat, lng) => {
                                if (lat) {
                                    point.geometry.coordinates[1] = lat;
                                }
                                if (lng) {
                                    point.geometry.coordinates[0] = lng;
                                }

                                questionModified();
                            }}
                        />
                    </SidebarMenu>
                </div>
            </DialogContent>
        </Dialog>
    );
};

export const PolygonDraw = () => {
    const $drawingQuestionKey = useStore(drawingQuestionKey);
    const $questions = useStore(questions);
    const $polyGeoJSON = useStore(polyGeoJSON);

    const map = useMap();
    const featureRef = useRef<any | null>(null);

    /** Show each drawn shape's own line while one is being picked. */
    const showEachShape = (show: boolean) =>
        map.getContainer().classList.toggle("editing-areas", show);

    let question: Question | undefined;

    // The stock "Edit layers" / "Delete layers" tooltips don't say what can be
    // edited, so fixing a wobbly corner of a drawn area went unnoticed.
    L.drawLocal.edit.toolbar.buttons.edit =
        "Edit drawn areas (drag a corner, then Save)";
    L.drawLocal.edit.toolbar.buttons.editDisabled = "No drawn areas to edit";
    L.drawLocal.edit.toolbar.buttons.remove = "Delete a drawn area";
    L.drawLocal.edit.toolbar.buttons.removeDisabled =
        "No drawn areas to delete";
    L.drawLocal.edit.handlers.edit.tooltip.text =
        "Drag the white squares to move corners.";
    L.drawLocal.edit.handlers.edit.tooltip.subtext =
        "Click Cancel to undo, Save to keep.";

    if ($drawingQuestionKey === -1) {
        L.drawLocal.draw.toolbar.buttons.polygon = "Draw the hiding zone!";
    } else {
        question = $questions.find((q) => q.key === $drawingQuestionKey);

        if (question?.data.drag === false) {
            drawingQuestionKey.set(-1);
        }
        if (question?.id === "matching") {
            L.drawLocal.draw.toolbar.buttons.polygon =
                "Draw the matching zone(s)!";
        }
        if (question?.id === "measuring") {
            L.drawLocal.draw.toolbar.buttons.polygon =
                "Draw the measuring zone(s)!";
        }
    }

    const onChange = (event?: "edited") => {
        const layers = drawnLayers(featureRef.current);
        if (!layers) return;

        const drawnFeatures = () =>
            layers.map((layer: any) => layer.toGeoJSON());

        if (drawingQuestionKey.get() === -1) {
            const geoJSON = turf.featureCollection(
                drawnFeatures(),
            ) as FeatureCollection<GeoJSONPolygon | MultiPolygon>;

            mapGeoJSON.set(geoJSON);
            polyGeoJSON.set(geoJSON);
            // A new or deleted area is a new game. Nudging corners of the
            // existing one is a fix, not a restart — keep the answers.
            if (event !== "edited") questions.set([]);
            clearCache(CacheType.ZONE_CACHE);
        } else if (
            question?.id === "tentacles" &&
            question.data.locationType === "custom"
        ) {
            const geoJSONs = layers.map((layer: any) => {
                const geoJSON = layer.toGeoJSON();
                geoJSON.properties = layer.options.properties;

                if (!geoJSON.properties) {
                    geoJSON.properties = {
                        name: lngLatToText(geoJSON.geometry.coordinates),
                    };
                }

                return geoJSON;
            });

            question.data.places = uniqueByCoordinates(geoJSONs);
            removeLayersExcept(featureRef.current, (o) => !!o.properties);
            questionModified();
        } else if (
            question?.id === "matching" &&
            question.data.type === "custom-zone"
        ) {
            question.data.geo = turf.combine(
                turf.featureCollection(drawnFeatures()),
            ).features[0];
            removeLayersExcept(featureRef.current, (o) => !!o.isSpecial);
            questionModified();
        } else if (
            question?.id === "matching" &&
            question.data.type === "custom-points"
        ) {
            question.data.geo = uniqueByCoordinates(drawnFeatures());
            removeLayersExcept(featureRef.current, (o) => !!o.isDialog);
            questionModified();
        } else if (
            question?.id === "measuring" &&
            question.data.type === "custom-measure"
        ) {
            question.data.geo = turf.featureCollection(
                uniqueByCoordinates(drawnFeatures()),
            );
            removeLayersExcept(
                featureRef.current,
                (o) => !!o.isSpecial || !!o.isDialog,
            );
            questionModified();
        }
    };

    // Keep the draw layer in sync with the saved custom boundary. Without
    // this, a drawn game area only lives as editable layers until the page
    // reloads (or question-drawing mode clears them) — after which the
    // boundary still applies but can't be edited, and drawing anything new
    // silently REPLACES it. Hydrating polyGeoJSON back into the feature
    // group makes the boundary round-trip: reload, tweak a vertex, add a
    // second area, delete one — all through the same toolbar.
    //
    // No feedback loop: onChange → polyGeoJSON.set → this effect rebuilds
    // equivalent layers, which fires no draw events.
    useEffect(() => {
        const group = featureRef.current;
        if (!group) return;

        if ($drawingQuestionKey !== -1) {
            // Question-drawing mode shares this feature group; strip only
            // the hydrated boundary layers (never React-managed children)
            // so they can't leak into custom question geometry.
            removeLayersExcept(group, (o) => !o.isBoundary);
            return;
        }

        group.clearLayers();
        if (!$polyGeoJSON) return;
        const toLatLngs = (shape: Feature<GeoJSONPolygon>) =>
            L.GeoJSON.coordsToLatLngs(shape.geometry.coordinates, 1);

        // Biggest first, so a shape inside another stays on top and clickable.
        const shapes = areaPolygons($polyGeoJSON).sort(
            (a, b) => turf.area(b) - turf.area(a),
        );
        shapes.forEach((shape) => {
            // Match the shapeOptions used when drawing fresh polygons.
            group.addLayer(
                L.polygon(toLatLngs(shape), {
                    fillOpacity: 0,
                    isBoundary: true,
                    className: "drawn-area",
                } as any),
            );
        });

        // Each shape stays its own layer so it can be edited or deleted alone,
        // but its line is hidden until then (see globals.css). What shows is
        // one outline around them all, without the lines where they overlap.
        const outline = L.featureGroup(
            mergedOutlines(shapes).map((shape) =>
                L.polygon(toLatLngs(shape), {
                    fill: false,
                    interactive: false,
                    className: "drawn-area-outline",
                }),
            ),
        ).addTo(map);
        return () => {
            outline.remove();
        };
    }, [map, $drawingQuestionKey, $polyGeoJSON]);

    return (
        <FeatureGroup ref={featureRef}>
            {question &&
                question.id === "tentacles" &&
                question.data.locationType === "custom" &&
                question.data.places.map((x) => (
                    <EditablePointMarker
                        key={x.geometry.coordinates.join(",")}
                        point={x}
                        editableName
                    />
                ))}
            {question &&
                question.id === "matching" &&
                question.data.type === "custom-points" &&
                question.data.geo.map((x: any) => (
                    <EditablePointMarker
                        key={x.geometry.coordinates.join(",")}
                        point={x}
                    />
                ))}
            {question &&
                question.id === "measuring" &&
                question.data.type === "custom-measure" &&
                turf.flatten(question.data.geo).features.map((x: any) => {
                    const key = x.geometry.coordinates.join(",");

                    switch (turf.getType(x)) {
                        case "Point":
                            return <EditablePointMarker key={key} point={x} />;
                        case "Polygon":
                            return <Polygon key={key} {...outlinedShape(x)} />;
                        case "LineString":
                            return <Polyline key={key} {...outlinedShape(x)} />;
                        default:
                            return null;
                    }
                })}
            {question &&
                question.id === "matching" &&
                question.data.type === "custom-zone" &&
                question.data.geo &&
                (question.data.geo.type === "FeatureCollection"
                    ? turf.flatten(question.data.geo)
                    : turf.flatten(turf.featureCollection([question.data.geo]))
                ).features.map((x: any) => (
                    <Polygon key={JSON.stringify(x)} {...outlinedShape(x)} />
                ))}
            <EditControl
                position="bottomleft"
                draw={{
                    rectangle: false,
                    circle: false,
                    circlemarker: false,
                    marker:
                        question?.id === "tentacles" ||
                        (question?.id === "matching" &&
                            question.data.type === "custom-points") ||
                        question?.id === "measuring"
                            ? true
                            : false,
                    polyline: question?.id === "measuring",
                    polygon:
                        question?.id === "tentacles" ||
                        (question?.id === "matching" &&
                            question.data.type === "custom-points")
                            ? false
                            : {
                                  shapeOptions: { fillOpacity: 0 },
                              },
                }}
                onCreated={() => onChange()}
                onEdited={() => onChange("edited")}
                onDeleted={() => onChange()}
                onEditStart={() => showEachShape(true)}
                onEditStop={() => showEachShape(false)}
                onDeleteStart={() => showEachShape(true)}
                onDeleteStop={() => showEachShape(false)}
            />
        </FeatureGroup>
    );
};
