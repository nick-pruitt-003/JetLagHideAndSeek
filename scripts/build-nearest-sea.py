"""
Precompute "nearest sea" regions for the Major External Body of Water
question [Expert rule book p.39], so the app only has to look up which
region a pin is in.

Input: IHO Sea Areas v3 from Marine Regions (marineregions.org, CC BY 4.0)
as GeoJSON, with properties {name, mrgid}. Download the shapefile there,
convert it to GeoJSON (simplified to ~0.01 deg, islands under 100 km^2
dropped), and pass its path.

Method: sample every sea's coastline every ~1.5 km, leaving out borders
shared with another sea (open water, not coast). Label each cell of a
0.02 deg grid with the sea of its nearest coast sample (great-circle
distance, via a k-d tree on unit vectors), then merge cells into one
polygon per sea, simplified together so borders stay shared.

Usage: nice -n 15 python3 scripts/build-nearest-sea.py <seas.geojson> <out.json>
"""

import json
import sys
import time

import numpy as np
import shapely
from scipy.spatial import cKDTree
from shapely.geometry import box, mapping, shape

# Europe, from the Azores and Canaries to the Urals' foothills and North Cape.
REGION = (-32.0, 27.0, 45.0, 72.0)
# Seas this far outside the region can still be some inland point's nearest.
MARGIN = 15.0
CELL = 0.02  # grid step, degrees (~2 km)
STEP = 0.0135  # coast sample spacing, degrees (~1.5 km)
SHARED = 0.005  # within this of another sea, a border is open water (~0.5 km)
SIMPLIFY = 0.01  # smooth the grid's steps out of the output
DIGITS = 3


def log(*a):
    print(f"[{time.strftime('%H:%M:%S')}]", *a, flush=True)


def unit(lon, lat):
    lon, lat = np.radians(lon), np.radians(lat)
    c = np.cos(lat)
    return np.column_stack([c * np.cos(lon), c * np.sin(lon), np.sin(lat)])


def main(src, out):
    seas = json.load(open(src))["features"]
    w, s, e, n = REGION
    reach = box(w - MARGIN, s - MARGIN, e + MARGIN, n + MARGIN)
    # Clip to a box past `reach`, so the clip's own edges are never coast.
    clip = box(w - MARGIN - 1, s - MARGIN - 1, e + MARGIN + 1, n + MARGIN + 1)
    names, geoms = [], []
    for f in seas:
        g = shapely.make_valid(shape(f["geometry"]))
        if g.intersects(reach):
            names.append(f["properties"]["name"])
            geoms.append(g.intersection(clip))
    log(f"{len(names)} seas near the region")

    index = shapely.STRtree(geoms)
    pts, labels = [], []
    for i, g in enumerate(geoms):
        near = index.query(g.buffer(SHARED))
        others = shapely.union_all([geoms[j] for j in near if j != i])
        coast = g.boundary.difference(others.buffer(SHARED))
        coast = coast.intersection(reach)
        if coast.is_empty:
            continue
        dense = shapely.segmentize(coast, STEP)
        xy = shapely.get_coordinates(dense)
        pts.append(xy)
        labels.append(np.full(len(xy), i, dtype=np.int16))
        log(f"  {names[i]}: {len(xy)} coast points")
    pts = np.concatenate(pts)
    labels = np.concatenate(labels)
    tree = cKDTree(unit(pts[:, 0], pts[:, 1]))
    log(f"{len(pts)} coast points in all")

    xs = np.arange(w + CELL / 2, e, CELL)
    ys = np.arange(s + CELL / 2, n, CELL)
    grid = np.empty((len(ys), len(xs)), dtype=np.int16)
    for r, y in enumerate(ys):
        _, idx = tree.query(unit(xs, np.full_like(xs, y)))
        grid[r] = labels[idx]
    log(f"labelled {grid.size} cells")

    # Runs of equal labels along each row become rectangles; union per sea.
    rects = {}
    for r, y in enumerate(ys):
        row = grid[r]
        cuts = np.flatnonzero(np.diff(row)) + 1
        starts = np.concatenate([[0], cuts])
        ends = np.concatenate([cuts, [len(row)]])
        y0 = s + r * CELL
        for a, b in zip(starts, ends):
            rects.setdefault(int(row[a]), []).append(
                box(w + a * CELL, y0, w + b * CELL, y0 + CELL)
            )
    order = sorted(rects, key=lambda i: names[i])
    merged = [shapely.union_all(rects[i]) for i in order]
    # Simplify together, so neighbours keep one shared border (no gaps).
    smooth = shapely.coverage_simplify(np.array(merged), SIMPLIFY)
    features = []
    for i, g in zip(order, smooth):
        g = shapely.set_precision(g, 10 ** -DIGITS)
        if g.is_empty:
            continue
        features.append(
            {
                "type": "Feature",
                "properties": {"name": names[i]},
                "geometry": mapping(g),
            }
        )
        log(f"  region {names[i]}")
    json.dump(
        {
            "type": "FeatureCollection",
            "bbox": list(REGION),
            "features": features,
        },
        open(out, "w"),
        separators=(",", ":"),
    )
    log(f"wrote {len(features)} regions to {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
