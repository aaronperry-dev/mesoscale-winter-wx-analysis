"""Build basemap.json: the vector basemap the viewer draws itself (no map tiles, so nothing can start asking for an API key).

Sources, all public domain: Natural Earth 1:10m (land, lakes, rivers, coastline, state/province lines, national boundary lines, populated places,
admin-1 and admin-2 polygons).  The US county lines in Natural Earth come from the Census Bureau.  Run:  python basemap.py   (needs network, numpy)

The file is committed to the repo and only rebuilt when you change the area.  Layout of basemap.json (all coordinates [lon, lat], rounded to 3 decimals):
  land      list of rings (filled, draws under everything)
  lakes     [[zmin, ring], ...]      zmin = lowest map zoom at which the lake is drawn
  rivers    [[zmin, weight, line], ...]
  coast     lines
  states    state and province lines;  border  national boundary lines;  counties  county rings (US only)
  places    [[name, lat, lon, zmin, rank], ...]  rank 0 = state/provincial capital, 1 = other
  regions   [[name, lat, lon, kind], ...]        state and province names, kind 'S' or 'P'
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np
import requests

from build import _simplify, _clip_line

BOX = (-85.0, -58.0, 34.5, 52.0)         # lon0, lon1, lat0, lat1: must stay wider than the viewer's pan limits (app.js setMaxBounds: 36 to 50.5 N, 83 to 60 W), or clipped polygon edges show up as false shoreline
NE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
OUT = "basemap.json"

# water body names Natural Earth does not label at this scale: name, lat, lon, lowest zoom, size (0 large .. 2 small)
WATER = [("Atlantic Ocean", 41.2, -66.8, 5, 0), ("Gulf of Maine", 43.0, -68.3, 6, 1), ("Bay of Fundy", 45.1, -66.2, 7, 2),
         ("Massachusetts Bay", 42.35, -70.55, 8, 2), ("Cape Cod Bay", 41.85, -70.3, 9, 2), ("Long Island Sound", 41.1, -72.8, 8, 2),
         ("Lake Ontario", 43.65, -77.7, 6, 1), ("Lake Erie", 42.3, -79.0, 6, 1), ("Lake Champlain", 44.55, -73.33, 8, 2),
         ("Gulf of St. Lawrence", 48.7, -62.6, 5, 1), ("Nantucket Sound", 41.35, -70.25, 9, 2), ("Penobscot Bay", 44.2, -68.9, 9, 2)]
COUNTRIES = [("CANADA", 47.3, -73.2), ("UNITED STATES", 40.9, -77.8)]

KEEP_ADM0 = {"US", "CA"}


def get(url):
    r = requests.get(url, timeout=180)
    r.raise_for_status()
    return r.json()


def clip_ring(ring, box=BOX):
    """Sutherland-Hodgman clip of a polygon ring to the box."""
    x0, x1, y0, y1 = box
    out = [tuple(p) for p in ring]
    if len(out) > 1 and out[0] == out[-1]:
        out = out[:-1]
    for edge in range(4):
        if not out:
            break
        inp, out = out, []
        def inside(p):
            return (p[0] >= x0, p[0] <= x1, p[1] >= y0, p[1] <= y1)[edge]
        def cut(a, b):
            if edge < 2:
                x = x0 if edge == 0 else x1
                t = (x - a[0]) / (b[0] - a[0])
                return (x, a[1] + t * (b[1] - a[1]))
            y = y0 if edge == 2 else y1
            t = (y - a[1]) / (b[1] - a[1])
            return (a[0] + t * (b[0] - a[0]), y)
        prev = inp[-1]
        for cur in inp:
            if inside(cur):
                if not inside(prev):
                    out.append(cut(prev, cur))
                out.append(cur)
            elif inside(prev):
                out.append(cut(prev, cur))
            prev = cur
    return [list(p) for p in out]


def ring_area(r):
    a = np.array(r)
    return 0.5 * abs(np.dot(a[:, 0], np.roll(a[:, 1], -1)) - np.dot(a[:, 1], np.roll(a[:, 0], -1)))


def rings_of(geom):
    if geom is None:
        return []
    polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"] if geom["type"] == "MultiPolygon" else []
    return [poly[0] for poly in polys]          # outer rings only


def tidy(ring, tol):
    ring = _simplify([[x, y] for x, y in ring] + [ring[0]], tol)
    return [[round(x, 3), round(y, 3)] for x, y in ring]


def lines_of(geom):
    if geom is None:
        return []
    if geom["type"] == "LineString":
        return [geom["coordinates"]]
    if geom["type"] == "MultiLineString":
        return geom["coordinates"]
    return []


def in_box(lon, lat):
    return BOX[0] <= lon <= BOX[1] and BOX[2] <= lat <= BOX[3]


def zoom_for_pop(pop):
    for z, lim in ((5, 700000), (6, 250000), (7, 90000), (8, 40000), (9, 15000)):
        if pop >= lim:
            return z
    return 10


def main(path=OUT):
    out = {}
    print("land ...", flush=True)
    land = []
    for f in get(NE + "ne_10m_land.geojson")["features"]:
        for ring in rings_of(f["geometry"]):
            r = clip_ring(ring)
            if len(r) >= 4 and ring_area(r) > 1e-5:
                land.append(tidy(r, 0.0012))
    out["land"] = land

    print("lakes ...", flush=True)
    lakes = []
    for name in ("ne_10m_lakes", "ne_10m_lakes_north_america"):
        for f in get(NE + name + ".geojson")["features"]:
            for ring in rings_of(f["geometry"]):
                r = clip_ring(ring)
                if len(r) < 4:
                    continue
                a = ring_area(r)
                if a < 2e-4:
                    continue
                z = 5 if a > 0.8 else 6 if a > 0.15 else 7 if a > 0.03 else 8 if a > 0.008 else 9 if a > 0.002 else 10
                lakes.append([z, tidy(r, 0.0010)])
    # the same lake can appear in both files: keep the first of any pair with nearly the same first vertex
    seen, uniq = set(), []
    for z, r in lakes:
        k = (round(r[0][0], 2), round(r[0][1], 2), len(r) // 10)
        if k in seen:
            continue
        seen.add(k)
        uniq.append([z, r])
    out["lakes"] = uniq

    print("rivers ...", flush=True)
    rivers = []
    for name in ("ne_10m_rivers_lake_centerlines", "ne_10m_rivers_north_america"):
        for f in get(NE + name + ".geojson")["features"]:
            p = f["properties"]
            if name.endswith("centerlines") and p.get("featurecla") not in (None, "River", "Lake Centerline"):
                continue
            mz = p.get("min_zoom") or 6
            z = int(min(10, max(6, round(mz))))
            w = 2 if p.get("strokeweig", 0) and p["strokeweig"] >= 1 else 1
            for ln in lines_of(f["geometry"]):
                for run in _clip_line(ln, BOX):
                    run = _simplify(run, 0.001)
                    if len(run) > 1:
                        rivers.append([z, w, run])
    out["rivers"] = rivers

    print("coastline, boundaries ...", flush=True)
    coast = []
    for f in get(NE + "ne_10m_coastline.geojson")["features"]:
        for ln in lines_of(f["geometry"]):
            for run in _clip_line(ln, BOX):
                coast.append(_simplify(run, 0.0012))
    out["coast"] = coast
    states, border = [], []
    for f in get(NE + "ne_10m_admin_1_states_provinces_lines.geojson")["features"]:
        for ln in lines_of(f["geometry"]):
            for run in _clip_line(ln, BOX):
                states.append(_simplify(run, 0.0012))
    for f in get(NE + "ne_10m_admin_0_boundary_lines_land.geojson")["features"]:
        for ln in lines_of(f["geometry"]):
            for run in _clip_line(ln, BOX):
                border.append(_simplify(run, 0.0012))
    out["states"], out["border"] = states, border

    print("counties ...", flush=True)
    counties = []
    for f in get(NE + "ne_10m_admin_2_counties.geojson")["features"]:
        for ring in rings_of(f["geometry"]):
            xs = [c[0] for c in ring]
            ys = [c[1] for c in ring]
            if max(xs) < BOX[0] or min(xs) > BOX[1] or max(ys) < BOX[2] or min(ys) > BOX[3]:
                continue
            counties.append(tidy(ring, 0.0020))
    out["counties"] = counties

    print("places, regions ...", flush=True)
    places = []
    for f in get(NE + "ne_10m_populated_places_simple.geojson")["features"]:
        p = f["properties"]
        lon, lat = p["longitude"], p["latitude"]
        if not in_box(lon, lat) or p.get("iso_a2") not in KEEP_ADM0:
            continue
        pop = p.get("pop_max") or 0
        cap = 0 if str(p.get("adm0cap")) in ("1", "1.0") or "capital" in str(p.get("featurecla", "")).lower() else 1
        if pop < 3000 and cap:
            continue
        places.append([p["nameascii"] or p["name"], round(lat, 3), round(lon, 3), zoom_for_pop(pop) if cap else min(zoom_for_pop(pop), 7), cap])
    out["places"] = places
    regions = []
    for f in get(NE + "ne_10m_admin_1_states_provinces.geojson")["features"]:
        p = f["properties"]
        if p.get("iso_a2") not in KEEP_ADM0:
            continue
        lon, lat = p["longitude"], p["latitude"]
        if in_box(lon, lat):
            regions.append([p["name"], round(lat, 3), round(lon, 3), "S" if p["iso_a2"] == "US" else "P"])
    out["regions"] = regions
    out["water"] = WATER
    out["countries"] = COUNTRIES

    with open(path, "w") as fh:
        json.dump(out, fh, separators=(",", ":"))
    for k, v in out.items():
        print(f"  {k}: {len(v)}")
    print(f"wrote {path}: {os.path.getsize(path) / 1e3:.0f} kB")


if __name__ == "__main__":
    main(*(sys.argv[1:2]))
