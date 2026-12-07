"""Build src/data/nyc-train-graph.json: ride, wait and transfer times from 10am
to 6pm on one date, and miles of track between stations, for the subway, LIRR
and Metro-North. The app uses it to find the most central station of a game
area, by train time and by track distance.

Usage: python3 scripts/build-train-graph.py \\
           gtfs_supplemented.zip gtfslirr.zip gtfsmnr.zip 20261205 C

For no particular game day, use the normal timetable and a Saturday with
typical railroad service, and name it with --label:
       python3 scripts/build-train-graph.py --label "a normal Saturday" \\
           gtfs_subway.zip gtfslirr.zip gtfsmnr.zip 20270116

The MTA's gtfs_supplemented.zip is the subway timetable with the next week's
planned work; gtfs_subway.zip is the normal one. Any line names after the date
are left out, for suspensions the timetable misses (check mta.info/alerts).
"""

import collections
import csv
import datetime
import io
import json
import math
import pathlib
import statistics
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "src/data/nyc-train-graph.json"
START, END = 10 * 3600, 18 * 3600
MIN_SUBWAY_TRAINS = 8  # at least one an hour, which drops rare detours
MIN_RAIL_TRAINS = 4  # at least one every two hours
TRANSFER_MILES = 0.25  # subway <-> railroad, or railroad <-> railroad
CLOSED_WALK_MILES = 1  # from a station with no trains that day to its neighbors
TRANSFER_SECONDS = 240  # stairs and corridors, on top of the walk
# None of the feeds has the ferry: South Ferry <-> St George, sailing plus wait.
FERRY = ("142", "S31", 40 * 60)


def reader(feed):
    archive = zipfile.ZipFile(feed)
    return archive.namelist(), lambda name: csv.DictReader(
        io.TextIOWrapper(archive.open(name), "utf-8-sig")
    )


def seconds(text):
    h, m, s = map(int, text.split(":"))
    return h * 3600 + m * 60 + s


def trip_calls(rows, trip_ids):
    """trip_id -> ordered (sequence, stop, arrival, departure, pickup, drop-off)"""
    calls = collections.defaultdict(list)
    for r in rows("stop_times.txt"):
        if r["trip_id"] in trip_ids:
            calls[r["trip_id"]].append(
                (
                    int(r["stop_sequence"]),
                    r["stop_id"],
                    seconds(r["arrival_time"]),
                    seconds(r["departure_time"]),
                    r.get("pickup_type") != "1",
                    r.get("drop_off_type") != "1",
                )
            )
    for stop_calls in calls.values():
        stop_calls.sort()
    return calls


def average_wait(trains):
    return (END - START) / trains / 2


def miles(a, b):
    mid = math.radians((a[1] + b[1]) / 2)
    return math.hypot((a[0] - b[0]) * math.cos(mid), a[1] - b[1]) * 69.09


def position(stop):
    return [round(float(stop["stop_lon"]), 5), round(float(stop["stop_lat"]), 5)]


def trips_on(rows, names, date):
    """trip_id -> trip, for every trip that runs on the date."""
    running = set()
    if "calendar.txt" in names:
        day = datetime.datetime.strptime(date, "%Y%m%d").strftime("%A").lower()
        running = {
            c["service_id"]
            for c in rows("calendar.txt")
            if c[day] == "1" and c["start_date"] <= date <= c["end_date"]
        }
    for c in rows("calendar_dates.txt"):
        if c["date"] == date:
            change = running.add if c["exception_type"] == "1" else running.discard
            change(c["service_id"])
    trips = {t["trip_id"]: t for t in rows("trips.txt") if t["service_id"] in running}
    if not trips:
        sys.exit(f"No trains on {date}")
    return trips


def track_miles(rows, trips, calls, where, min_trains):
    """(stop, next stop) -> miles along the line's drawn route."""
    points = collections.defaultdict(list)
    for r in rows("shapes.txt"):
        points[r["shape_id"]].append(
            (
                int(r["shape_pt_sequence"]),
                float(r["shape_pt_lon"]),
                float(r["shape_pt_lat"]),
            )
        )
    lines = {}
    for shape, line in points.items():
        line.sort()
        total, along = 0, []
        for i, (_, *at) in enumerate(line):
            total += miles(line[i - 1][1:], at) if i else 0
            along.append((at, total))
        lines[shape] = along
    cache = {}

    def along(shape, stop):
        """(miles from the start of the line, miles from the line)"""
        if (shape, stop) not in cache:
            at, total = min(lines[shape], key=lambda p: miles(p[0], where[stop]))
            cache[shape, stop] = total, miles(at, where[stop])
        return cache[shape, stop]

    def between(shape, a, b):
        (from_a, off_a), (from_b, off_b) = along(shape, a), along(shape, b)
        crow, track = miles(where[a], where[b]), abs(from_a - from_b)
        near = max(off_a, off_b) < 0.1
        return track if near and 0.95 * crow <= track <= 3 * crow else None

    trains = collections.Counter()
    shapes_for = collections.defaultdict(set)
    for trip, stop_calls in calls.items():
        for (_, a, *_), (_, b, *_) in zip(stop_calls, stop_calls[1:]):
            trains[a, b] += 1
            shapes_for[a, b].add(trips[trip]["shape_id"])
    found = {}
    for (a, b), count in trains.items():
        if count < min_trains:
            continue
        # Trains rerouted for planned work have no drawn route of their own, so
        # use any line drawn through both stops, then the straight line.
        own = [between(s, a, b) for s in shapes_for[a, b] if s in lines]
        lengths = [v for v in own if v] or [
            v for v in (between(s, a, b) for s in lines) if v
        ]
        found[a, b] = min(lengths) if lengths else miles(where[a], where[b])
        if not lengths:
            print("straight line used for", a, b, round(found[a, b], 2))
    return found


args = sys.argv[1:]
label = None
if "--label" in args:
    at = args.index("--label")
    label = args[at + 1]
    args = args[:at] + args[at + 2 :]
subway, lirr, mnr, date, *suspended = args

# --- Subway: one platform per line and direction, linked stop to stop ---
names, rows = reader(subway)
stops = {s["stop_id"]: s for s in rows("stops.txt")}
station_ids = sorted(s for s, v in stops.items() if v["location_type"] == "1")
station_index = {s: i for i, s in enumerate(station_ids)}
stations = [position(stops[s]) for s in station_ids]
subway_trips = {
    k: t
    for k, t in trips_on(rows, names, date).items()
    if t["route_id"] not in suspended
}
subway_calls = trip_calls(rows, subway_trips)
ride_times = collections.defaultdict(list)
departures = collections.Counter()
for trip, calls in subway_calls.items():
    route = subway_trips[trip]["route_id"]
    for (_, a, _, leaves, *_), (_, b, arrives, *_) in zip(calls, calls[1:]):
        if START <= leaves < END:
            ride_times[(route, a), (route, b)].append(arrives - leaves)
            departures[route, a] += 1
rides = {k: v for k, v in ride_times.items() if len(v) >= MIN_SUBWAY_TRAINS}
platform_ids = sorted({p for pair in rides for p in pair})
platform_index = {p: i for i, p in enumerate(platform_ids)}
platforms = [
    [
        station_index[stops[p[1]]["parent_station"]],
        # -1: the line ends here, so there is nothing to board.
        round(average_wait(departures[p]))
        if departures[p] >= MIN_SUBWAY_TRAINS
        else -1,
    ]
    for p in platform_ids
]
links = [
    [
        station_index[t["from_stop_id"]],
        station_index[t["to_stop_id"]],
        int(t["min_transfer_time"] or 180),
    ]
    for t in rows("transfers.txt")
    if t["from_stop_id"] != t["to_stop_id"]
]
a, b, ferry_seconds = FERRY
links += [
    [station_index[a], station_index[b], ferry_seconds],
    [station_index[b], station_index[a], ferry_seconds],
]

where = {s: position(v) for s, v in stops.items()}
track = {}
for (a, b), length in track_miles(
    rows, subway_trips, subway_calls, where, MIN_SUBWAY_TRAINS
).items():
    pair = [station_index[stops[s]["parent_station"]] for s in (a, b)]
    track[tuple(sorted(pair))] = length


def on_foot(i, j):
    """Changing trains (and the ferry) covers the ground between stations."""
    track.setdefault(tuple(sorted((i, j))), miles(stations[i], stations[j]))


for i, j, _ in links:
    on_foot(i, j)

# --- Railroads: one link per pair of stations with a direct train. Branches
# share tracks, so waits have to count every train that serves the pair. ---
subway_count = len(stations)
rail_open, rail_closed = [], []
for feed in (lirr, mnr):
    names, rows = reader(feed)
    trips = trips_on(rows, names, date)
    all_calls = trip_calls(rows, trips)
    direct = collections.defaultdict(list)
    for calls in all_calls.values():
        for i, (_, a, _, leaves, pickup, _) in enumerate(calls):
            if not pickup or not START <= leaves < END:
                continue
            for _, b, arrives, _, _, drop_off in calls[i + 1 :]:
                if drop_off:
                    direct[a, b].append(arrives - leaves)
    direct = {k: v for k, v in direct.items() if len(v) >= MIN_RAIL_TRAINS}
    served = sorted({s for pair in direct for s in pair})
    index = {s: len(stations) + i for i, s in enumerate(served)}
    where = {s["stop_id"]: position(s) for s in rows("stops.txt")}
    stations += [where[s] for s in served]
    stopping = {
        c[1]
        for calls in all_calls.values()
        for c in calls
        if START <= c[3] < END and (c[4] or c[5])
    }
    rail_open += [where[s] for s in sorted(where) if s in stopping]
    rail_closed += [where[s] for s in sorted(where) if s not in stopping]
    links += [
        [index[a], index[b], round(average_wait(len(v)) + statistics.median(v))]
        for (a, b), v in sorted(direct.items())
    ]
    # Skip rarely served stops, so the track on either side stays joined.
    kept_calls = {
        trip: [c for c in calls if c[1] in index] for trip, calls in all_calls.items()
    }
    for (a, b), length in track_miles(
        rows, trips, kept_calls, where, MIN_RAIL_TRAINS
    ).items():
        track[tuple(sorted((index[a], index[b])))] = length

for i in range(subway_count, len(stations)):
    for j in range(i):
        apart = miles(stations[i], stations[j])
        if apart <= TRANSFER_MILES:
            on_foot(i, j)
            cost = round(TRANSFER_SECONDS + apart / 3 * 3600)
            links += [[i, j, cost], [j, i, cost]]

open_stations = {station for station, _ in platforms}
for i in range(subway_count):
    if i in open_stations:
        continue
    print("no trains:", stops[station_ids[i]]["stop_name"], station_ids[i])
    for j in range(len(stations)):
        apart = miles(stations[i], stations[j])
        if i != j and apart <= CLOSED_WALK_MILES:
            on_foot(i, j)
            cost = round(apart / 3 * 3600)
            links += [[i, j, cost], [j, i, cost]]

neighbors = collections.defaultdict(set)
for i, j in track:
    neighbors[i].add(j)
    neighbors[j].add(i)
reached, todo = {0}, [0]
while todo:
    new = neighbors[todo.pop()] - reached
    reached |= new
    todo += new
print("stations cut off from the track network:", len(stations) - len(reached))

graph = {
    "date": date,
    # What the app calls the day, when it stands for any day like it.
    **({"label": label} if label else {}),
    "stations": stations,
    # Every station by whether trains stop there that day, 10am-6pm.
    "open": [stations[i] for i in sorted(open_stations)] + rail_open,
    "closed": [stations[i] for i in range(subway_count) if i not in open_stations]
    + rail_closed,
    "platforms": platforms,
    "rides": [
        [platform_index[p], platform_index[q], round(statistics.median(v))]
        for (p, q), v in sorted(rides.items())
    ],
    "links": links,
    # Miles, both ways: track between stops, or the walk between stations.
    "track": [[a, b, round(v, 2)] for (a, b), v in sorted(track.items())],
}
OUT.write_text(json.dumps(graph, separators=(",", ":")) + "\n")
print({k: len(v) for k, v in graph.items() if k != "date"}, OUT.stat().st_size, "bytes")
