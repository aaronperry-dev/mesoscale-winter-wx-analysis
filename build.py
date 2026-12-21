#!/usr/bin/env python3
"""Fetch the latest HRRR and RRFS runs from NOAA's open-data buckets, derive the winter-weather products, and write the files the page reads.

    python build.py                      # latest complete run of each model -> data/
    python build.py --check              # only print which cycles would be used
    python build.py --hours 0,3,6        # a few forecast hours (testing)
    python build.py --bounds             # (re)make basemap.json (land, water, borders, counties, places) -- needs internet, run once

Data are read with HTTP byte-range requests: each model's .idx file says where every GRIB message starts, so only the ~90 fields per hour we use
are downloaded, not the 300-600 MB files.  HRRR and RRFS CONUS products share one 3 km Lambert grid, so no regridding is needed; the output is that
grid cropped to the northeastern US.
"""
from __future__ import annotations

import argparse
import json
import math
import multiprocessing
import os
import re
import sys
import time
import zlib
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

import numpy as np

import derive as dv
import thermo as th
from products import BY_KEY, GROUPS, PRODUCTS, catalog

HRRR_BASE = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com"
RRFS_BASE = "https://noaa-rrfs-ops-pds.s3.amazonaws.com"
DOMAIN = dict(lon0=-80.9, lon1=-66.4, lat0=38.8, lat1=47.6)      # the Northeast: Erie and Pittsburgh to Downeast Maine, Cape May to the Canadian border
MARGIN = 30                                                      # extra cells read around the domain so the smoothed fields (advection uses a 10-cell Gaussian) are right at its edge
SHORT_FHR = 18                                                   # every cycle runs to 18 h
LONG_FHR = dict(hrrr=48, rrfs=84)                                # 00/06/12/18Z cycles go on: HRRR to 48 h, deterministic RRFS to 84 h (the 60 h figure is the REFS ensemble)
CHUNK = 24                                                       # frames per data file: the page downloads only the days it is showing
FORMAT_VERSION = 4                                               # 4: same files as 3, but model snowfall (asnow) written before the day-label fix (see fcst_hours) is wrong and must not be reused
                                                                 # 3: files belong to a run ({run}.{key}.{chunk}.bin) and a model's timeline can be stitched from several runs (see compose_frames)
ZLEVEL = 6                                                       # zlib level of every data file. Level 9 took ten times as long as 6 for files only 5 percent smaller (measured on real frames)
MIN_LIVE_HOURS = 3                                               # a new run goes on the page once it has this many hours, and grows from there as hours are published
MAX_RUNS = 3                                                     # runs one model's timeline may be stitched from (the newest, the run still being finished before it, the last complete one)
SND_STEP = 4                                                     # model soundings are stored on every 4th grid point (12 km) to keep the files small
RETRY_PASSES, RETRY_WAIT_S = 2, 20                               # forecast hours that fail to download or decode are tried again this many times, after this pause


# ------------------------------------------------------------------------------------------------------ grid
class Lambert:
    """The HRRR/RRFS CONUS 3 km grid: Lambert conformal, tangent at 38.5N, centered on 97.5W, spherical Earth of radius 6371229 m."""
    R = 6371229.0
    LAT1 = 38.5
    LOV = -97.5
    DX = 3000.0
    NX, NY = 1799, 1059
    FIRST = (21.138123, -122.719528)         # latitude, longitude of grid point (0, 0): the south-west corner

    def __init__(self):
        p1 = math.radians(self.LAT1)
        self.n = math.sin(p1)
        self.F = math.cos(p1) * math.tan(math.pi / 4 + p1 / 2) ** self.n / self.n
        self.rho0 = self.R * self.F / math.tan(math.pi / 4 + p1 / 2) ** self.n
        self.x0, self.y0 = self.fwd(*self.FIRST)

    def fwd(self, lat, lon):
        lat, lon = np.asarray(lat, float), np.asarray(lon, float)
        rho = self.R * self.F / np.tan(np.pi / 4 + np.radians(lat) / 2) ** self.n
        d = (lon - self.LOV + 180.0) % 360.0 - 180.0
        th_ = self.n * np.radians(d)
        return rho * np.sin(th_), self.rho0 - rho * np.cos(th_)

    def ij(self, lat, lon):
        x, y = self.fwd(lat, lon)
        return (x - self.x0) / self.DX, (y - self.y0) / self.DX

    def angle_grid(self, win):
        """Grid convergence angle (radians) of every cell: rotate grid-relative winds by it to get east/north components."""
        j0, j1, i0, i1 = win
        X, Y = np.meshgrid(self.x0 + np.arange(i0, i1) * self.DX, self.y0 + np.arange(j0, j1) * self.DX)
        return np.arctan2(X, self.rho0 - Y).astype(np.float32)

    def lat_grid(self, win):
        """Latitude (deg) of every cell of the index window (j0, j1, i0, i1)."""
        j0, j1, i0, i1 = win
        X, Y = np.meshgrid(self.x0 + np.arange(i0, i1) * self.DX, self.y0 + np.arange(j0, j1) * self.DX)
        rho = np.hypot(X, self.rho0 - Y)
        return np.degrees(2 * np.arctan((self.R * self.F / rho) ** (1 / self.n)) - np.pi / 2).astype(np.float32)


def windows(margin: int = MARGIN):
    """Index windows (j0, j1, i0, i1) of the domain and of the domain plus margin, on the full CONUS grid."""
    lam = Lambert()
    e = np.linspace(0.0, 1.0, 400)
    lat = np.concatenate([DOMAIN["lat0"] + e * (DOMAIN["lat1"] - DOMAIN["lat0"])] * 2 + [np.full(400, DOMAIN["lat0"]), np.full(400, DOMAIN["lat1"])])
    lon = np.concatenate([np.full(400, DOMAIN["lon0"]), np.full(400, DOMAIN["lon1"])] + [DOMAIN["lon0"] + e * (DOMAIN["lon1"] - DOMAIN["lon0"])] * 2)
    i, j = lam.ij(lat, lon)
    i0, i1 = int(math.floor(i.min())), int(math.ceil(i.max())) + 1
    j0, j1 = int(math.floor(j.min())), int(math.ceil(j.max())) + 1
    clamp = lambda a, hi: max(0, min(hi, a))
    dom = (clamp(j0, lam.NY), clamp(j1, lam.NY), clamp(i0, lam.NX), clamp(i1, lam.NX))
    big = (clamp(j0 - margin, lam.NY), clamp(j1 + margin, lam.NY), clamp(i0 - margin, lam.NX), clamp(i1 + margin, lam.NX))
    return dom, big


# ------------------------------------------------------------------------------------------------------ models
def _hrrr_sfc(c, fh):
    return f"{HRRR_BASE}/hrrr.{c:%Y%m%d}/conus/hrrr.t{c:%H}z.wrfsfcf{fh:02d}.grib2"


def _hrrr_prs(c, fh):
    return f"{HRRR_BASE}/hrrr.{c:%Y%m%d}/conus/hrrr.t{c:%H}z.wrfprsf{fh:02d}.grib2"


def _rrfs_sfc(c, fh):
    return f"{RRFS_BASE}/rrfs.{c:%Y%m%d}/{c:%H}/rrfs.t{c:%H}z.2dfld.3km.f{fh:03d}.conus.grib2"


def _rrfs_prs(c, fh):
    return f"{RRFS_BASE}/rrfs.{c:%Y%m%d}/{c:%H}/rrfs.t{c:%H}z.prslev.3km.f{fh:03d}.conus.grib2"


MODELS = {
    "hrrr": dict(label="HRRR", sfc=_hrrr_sfc, prs=_hrrr_prs, mslp="MSLMA", w="VVEL", ice="CIMIXR"),
    "rrfs": dict(label="RRFS", sfc=_rrfs_sfc, prs=_rrfs_prs, mslp="MSLET", w="DZDT", ice="ICMR"),
}

# (key, variable, level text, kind): kind 'inst' = instantaneous at the forecast hour, 'acc1' = the last hour's accumulation, 'accN' = accumulation since the start
SFC_FIELDS = [
    ("t2", "TMP", "2 m above ground", "inst"), ("d2", "DPT", "2 m above ground", "inst"), ("rh2", "RH", "2 m above ground", "inst"),
    ("u10", "UGRD", "10 m above ground", "inst"), ("v10", "VGRD", "10 m above ground", "inst"), ("gust", "GUST", "surface", "inst"),
    ("tsfc", "TMP", "surface", "inst"),          # the skin (surface) temperature: the ground, snow or water itself, not the air 2 m above it. Optional
    ("ps", "PRES", "surface", "inst"), ("zs", "HGT", "surface", "inst"), ("mslp", None, "mean sea level", "inst"),
    ("vis", "VIS", "surface", "inst"), ("refc", "REFC", "entire atmosphere*", "inst"), ("pwat", "PWAT", "entire atmosphere*", "inst"),
    ("snod", "SNOD", "surface", "inst"), ("fz", "HGT", "0C isotherm", "inst"),
    ("csnow", "CSNOW", "surface", "inst"), ("cicep", "CICEP", "surface", "inst"), ("cfrzr", "CFRZR", "surface", "inst"), ("crain", "CRAIN", "surface", "inst"),
    ("apcp1", "APCP", "surface", "acc1"), ("asnow", "ASNOW", "surface", "accN"),
    # thundersnow ingredients: elevated (most unstable, lowest 255 mb) CAPE, the model's lightning threat (HRRR: instantaneous, RRFS: maximum over the last hour),
    # the hour's strongest updraft, and reflectivity at the -10 degC level (the mixed-phase charging region)
    # snow squalls: surface-based CAPE, the best discriminator between squall days and ordinary winter days in the NWS Burlington study
    ("sbcape", "CAPE", "surface", "inst"),
    ("mucape", "CAPE", "255-0 mb above ground", "inst"), ("ltng", "LTNG", "entire atmosphere", "instmax"),
    ("maxuvv", "MAXUVV", "100-1000 mb*", "max1"), ("refd263", "REFD", "263 K level", "inst"),
    # the hour's largest reflectivity at the -10 degC level (HRRR calls it REFD, RRFS MAXREF; "A|B" accepts either name)
    ("refmx263", "REFD|MAXREF", "263 K level", "max1"),
]
# mixing ratios (kg/kg) read on these pressure levels for the lightning ingredients: tag -> GRIB variable (the cloud-ice name differs by model, see MODELS)
HYD_TAGS = {"cw": "CLMR", "sn": "SNMR", "gr": "GRLE"}
# fields without which a frame is useless; everything else may be missing and then shows as no data
ESSENTIAL = {"t2", "ps", "zs"}


# ------------------------------------------------------------------------------------------------------ network
_SESSION = None


def session():
    global _SESSION
    if _SESSION is None:
        import requests
        from requests.adapters import HTTPAdapter
        s = requests.Session()
        s.mount("https://", HTTPAdapter(pool_connections=4, pool_maxsize=24, max_retries=0))
        s.headers["User-Agent"] = "winterwx-blender (github pages build)"
        _SESSION = s
    return _SESSION


def http(method, url, retries=5, **kw):
    """requests wrapper with exponential backoff.  Returns the response; 404 is returned, not raised."""
    last = None
    for a in range(retries):
        try:
            r = session().request(method, url, timeout=60, **kw)
            if r.status_code in (200, 206, 404):
                return r
            last = RuntimeError(f"HTTP {r.status_code} for {url}")
        except Exception as e:                       # noqa: BLE001 - network errors of every kind get the same retry
            last = e
        time.sleep(min(20.0, 0.6 * 2 ** a))
    raise last


def exists(url):
    return http("HEAD", url).status_code == 200


def parse_idx(text):
    rows = []
    for line in text.strip().splitlines():
        p = line.split(":")
        if len(p) < 6:
            continue
        rows.append(dict(start=int(p[1]), var=p[3], level=p[4], ftype=p[5]))
    for a, b in zip(rows, rows[1:]):
        a["end"] = b["start"] - 1
    if rows:
        rows[-1]["end"] = None
    return rows


def level_ok(want, have):
    return have.startswith(want[:-1]) if want.endswith("*") else have == want


_FTYPE = re.compile(r"^(?:(\d+)-)?(\d+) (hour|day) (.*)$")


def fcst_hours(ftype):
    """An idx time label with days written as hours.  Whenever both ends of a period are whole days NOAA's index says so in days: the snowfall since the start of the run
    is '0-23 hour acc fcst' at f23, '0-1 day acc fcst' at f24 and '0-25 hour acc fcst' at f25.  Unread, f24 (f48, f72) had no accumulation, and the next hour was
    then given the snow of the whole run."""
    m = _FTYPE.match(ftype)
    if not m or m[3] != "day":
        return ftype
    return (f"{int(m[1]) * 24}-" if m[1] else "") + f"{int(m[2]) * 24} hour {m[4]}"


def pick(rows, var, level, kind, fh):
    for r in rows:
        if r["var"] not in var.split("|") or not level_ok(level, r["level"]):
            continue
        ft = fcst_hours(r["ftype"])
        if kind == "inst" and (ft == f"{fh} hour fcst" or ft == "anl"):
            return r
        if kind == "acc1" and fh >= 1 and ft == f"{fh - 1}-{fh} hour acc fcst":
            return r
        if kind == "max1" and fh >= 1 and ft == f"{fh - 1}-{fh} hour max fcst":
            return r
        if kind == "instmax" and (ft == f"{fh} hour fcst" or (fh >= 1 and ft == f"{fh - 1}-{fh} hour max fcst")):
            return r
        if kind == "accN" and fh >= 1 and ft == f"0-{fh} hour acc fcst":
            return r
    return None


def fetch_msg(url, row):
    rng = f"bytes={row['start']}-{row['end']}" if row["end"] is not None else f"bytes={row['start']}-"
    r = http("GET", url, headers={"Range": rng})
    if r.status_code == 404:
        raise FileNotFoundError(url)
    return r.content


def decode(raw, win):
    import pygrib
    a = pygrib.fromstring(raw).values
    j0, j1, i0, i1 = win
    # copy the crop: a slice of the full CONUS array would keep all 7.6 MB of it alive, which for ~170 fields per hour and several workers is gigabytes
    return np.ma.filled(a[j0:j1, i0:i1].astype(np.float32), np.nan)


# ------------------------------------------------------------------------------------------------------ one forecast hour
def fetch_raw(model: str, cycle: datetime, fh: int, win):
    """Download and decode every field needed for one forecast hour.  Returns {("s", key) | (tag, level): 2-D array} cropped to win."""
    spec = MODELS[model]
    sfc_url, prs_url = spec["sfc"](cycle, fh), spec["prs"](cycle, fh)
    sfc_rows = parse_idx(http("GET", sfc_url + ".idx").text)
    prs_rows = parse_idx(http("GET", prs_url + ".idx").text)
    if not sfc_rows or not prs_rows:
        raise FileNotFoundError("idx missing")
    jobs = []       # (name, url, row)
    for key, var, level, kind in SFC_FIELDS:
        row = pick(sfc_rows, var or spec["mslp"], level, kind, fh)
        if row is not None:
            jobs.append((("s", key), sfc_url, row))
    for p in dv.LEVELS:
        for tag, var in (("T", "TMP"), ("RH", "RH"), ("W", spec["w"])):
            row = pick(prs_rows, var, f"{p} mb", "inst", fh)
            if row is not None:
                jobs.append(((tag, p), prs_url, row))
    for p in dv.Z_LEVELS:
        row = pick(prs_rows, "HGT", f"{p} mb", "inst", fh)
        if row is not None:
            jobs.append((("Z", p), prs_url, row))
    for p in dv.UV_LEVELS:
        for tag, var in (("U", "UGRD"), ("V", "VGRD")):
            row = pick(prs_rows, var, f"{p} mb", "inst", fh)
            if row is not None:
                jobs.append(((tag, p), prs_url, row))
    for p in dv.HYD_LEVELS:
        for tag, var in list(HYD_TAGS.items()) + [("ci", spec["ice"])]:
            row = pick(prs_rows, var, f"{p} mb", "inst", fh)
            if row is not None:
                jobs.append((("H" + tag, p), prs_url, row))
    with ThreadPoolExecutor(12) as ex:
        blobs = list(ex.map(lambda j: fetch_msg(j[1], j[2]), jobs))
    return {name: decode(b, win) for (name, _, _), b in zip(jobs, blobs)}


def derive_from_raw(model: str, raw: dict, win=None):
    """Assemble derive.derive()'s input from fetch_raw()'s output and run it.  Raises ValueError if a field every diagnostic needs is missing."""
    get = lambda key: raw.get(("s", key))
    missing = [k for k in ESSENTIAL if get(k) is None]
    if missing:
        raise ValueError(f"missing essential fields {missing}")
    for tag in ("T", "RH"):
        gaps = [p for p in dv.LEVELS if (tag, p) not in raw]
        if gaps:
            raise ValueError(f"missing {tag} levels {gaps}")
    inp = {f[0]: get(f[0]) for f in SFC_FIELDS if get(f[0]) is not None}
    inp["T"] = {p: raw[("T", p)] for p in dv.LEVELS}
    inp["RH"] = {p: raw[("RH", p)] for p in dv.LEVELS}
    inp["Z"] = {p: raw[("Z", p)] for p in dv.Z_LEVELS if ("Z", p) in raw}
    inp["U"] = {p: raw[("U", p)] for p in dv.UV_LEVELS if ("U", p) in raw}
    inp["V"] = {p: raw[("V", p)] for p in dv.UV_LEVELS if ("V", p) in raw}
    if all(("W", p) in raw for p in dv.LEVELS):
        if model == "hrrr":                          # VVEL, Pa/s -> microbar/s
            inp["OM"] = {p: raw[("W", p)] * 10.0 for p in dv.LEVELS}
        else:                                        # DZDT, m/s -> microbar/s
            inp["OM"] = {p: th.omega_from_w(raw[("W", p)], raw[("T", p)] - th.T0, float(p)) for p in dv.LEVELS}
    else:
        inp["OM"] = None
    hyd = {tag: {p: raw[("H" + tag, p)] for p in dv.HYD_LEVELS if ("H" + tag, p) in raw} for tag in ("cw", "sn", "gr", "ci")}
    if all(len(v) == len(dv.HYD_LEVELS) for v in hyd.values()):          # all four species on every level, or no lightning ingredients (never a partly zero column)
        inp["HYD"] = hyd
    if win is not None:
        lam = Lambert()
        inp["lat"] = lam.lat_grid(win)
        inp["rot"] = lam.angle_grid(win)
    return dv.derive(inp, dx=Lambert.DX)


def process_hour(model: str, cycle: datetime, fh: int, win):
    """Download, decode and derive one forecast hour.  Returns (model, fh, products dict or None, message)."""
    t_start = time.time()
    try:
        raw = fetch_raw(model, cycle, fh, win)
        out = derive_from_raw(model, raw, win)
    except Exception as e:                           # noqa: BLE001 - one bad hour must not stop the run
        return model, fh, None, f"{type(e).__name__}: {e}"
    gone = [k for k in ("apcp1", "asnow") if fh >= 1 and ("s", k) not in raw]          # the totals are sums of these, so never let one go missing in silence
    if gone:
        print(f"::warning::{model} f{fh:02d}: no {' or '.join(gone)} in NOAA's file; totals that include this hour may be low", flush=True)
    return model, fh, out, f"{time.time() - t_start:.1f}s"


def _trim(arrays: dict, dom, big):
    j0, j1, i0, i1 = dom
    bj0, _, bi0, _ = big
    sl = (slice(j0 - bj0, j1 - bj0), slice(i0 - bi0, i1 - bi0))
    return {k: np.ascontiguousarray(v[sl]) for k, v in arrays.items()}


def _worker(args):
    model, cycle, fh, win, dom = args
    m, f, out, msg = process_hour(model, cycle, fh, win)
    if out is not None:
        out = _trim(out, dom, win)
        for k in [k for k in out if k.startswith("snd_")]:
            out[k] = np.ascontiguousarray(out[k][::SND_STEP, ::SND_STEP])
        for prod in PRODUCTS:                       # codes take 1-2 bytes a cell instead of 4: 130 frames of float32 would not fit in a runner's memory
            if prod.key in out:
                out[prod.key] = quantize(out[prod.key], prod)
    return m, f, out, msg


# ------------------------------------------------------------------------------------------------------ cycles
def plan_hours(cycle_hour: int, short: int = SHORT_FHR, long: int = LONG_FHR["hrrr"]):
    """Forecast hours a cycle should have: the long run on 00/06/12/18Z, the short one on every other hour."""
    return list(range(0, (long if cycle_hour % 6 == 0 else short) + 1))


def floor_hour(dt):
    return dt.replace(minute=0, second=0, microsecond=0)


def have_hour(model, cycle, fh):
    spec = MODELS[model]
    return exists(spec["sfc"](cycle, fh) + ".idx") and exists(spec["prs"](cycle, fh) + ".idx")


def pick_cycle(model, now, short, long, override=None, back=14):
    """Which cycle to show.  The long 00/06/12/18Z runs come first: the newest one that has finished publishing its last hour (HRRR f48, RRFS f84).
    A short run is newer for the first hours, but it would cut the page off at 18 h, so it is used only when no long run is complete.
    Failing both, the newest cycle with at least 7 hours."""
    if override is not None:
        hrs = [fh for fh in plan_hours(override.hour, short, long) if have_hour(model, override, fh)]
        return override, hrs
    base = floor_hour(now)
    for only_long in (True, False):
        for k in range(back):
            c = base - timedelta(hours=k)
            if only_long and c.hour % 6:
                continue
            hrs = plan_hours(c.hour, short, long)
            if have_hour(model, c, hrs[-1]):
                return c, hrs
    for k in range(back):
        c = base - timedelta(hours=k)
        got = []
        for fh in plan_hours(c.hour, short, long):
            if not have_hour(model, c, fh):
                break
            got.append(fh)
        if len(got) >= 7:
            return c, got
    return None, []


# ------------------------------------------------------------------------------------------------------ runs, and the live site as saved state
# The files of the page belong to *runs*: {run}.{key}.{chunk}.bin, run = model + cycle (hrrr2026120212).  A model's timeline is composed by valid time from the newest
# run that has each hour.  While a new run is still being published its hours replace the previous run's one by one, the previous complete run filling the later
# hours until the new one catches up, so the page never loses hours when a new run starts, or stalls.  A finished chunk file never changes again, which makes the
# deployed site a cache: the next poll downloads the manifest, builds only the hours NOAA has published since, and re-encodes only the chunk they fall in.
class CarryError(RuntimeError):
    """The live site's data could not be reused as it is; the caller rebuilds from NOAA instead."""


def run_id(model: str, cycle: datetime) -> str:
    return f"{model}{cycle:%Y%m%d%H}"


def parse_time(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def runs_from_manifest(man, model: str) -> dict:
    """The runs a manifest holds for a model: {run id: {cycle (datetime), n (frames built), planned (last forecast hour), created, cv (version of each chunk file)}}."""
    mi = ((man or {}).get("models") or {}).get(model)
    if not mi or not mi.get("runs"):
        return {}
    return {rid: dict(r, cycle=parse_time(r["cycle"]), cv=list(r.get("cv", []))) for rid, r in mi["runs"].items()}


def is_complete(run: dict) -> bool:
    return run["n"] >= run["planned"] + 1


def compose_frames(base_cycle: datetime, runs: dict) -> list:
    """[(run id, forecast hour of that run, valid time)] for a model's timeline.  Frame i is valid base + i hours and comes from the newest run that has built it,
    so index == hours since the newest run's start, and the timeline runs on until no run has the next hour."""
    order = sorted(runs, key=lambda r: runs[r]["cycle"], reverse=True)
    frames = []
    while True:
        valid = base_cycle + timedelta(hours=len(frames))
        for rid in order:
            fh = int((valid - runs[rid]["cycle"]).total_seconds() // 3600)
            if 0 <= fh < runs[rid]["n"]:
                frames.append((rid, fh, valid))
                break
        else:
            return frames


def trim_runs(base_rid: str, runs: dict):
    """Drop runs the timeline does not use (a finished run covers everything the one before it did), and the oldest when more than MAX_RUNS remain.
    Returns (runs, frames)."""
    runs = dict(runs)
    while True:
        frames = compose_frames(runs[base_rid]["cycle"], runs)
        used = {rid for rid, _, _ in frames}
        for rid in [r for r in runs if r not in used and r != base_rid]:
            del runs[rid]
        if len(runs) <= MAX_RUNS:
            return runs, frames
        del runs[min(runs, key=lambda r: runs[r]["cycle"])]


def data_names(base_rid: str, frames: list, has_snd: bool) -> set:
    """Every data file the frames need: a file per product for each (run, chunk) they touch, a sounding per frame, and the static products of the base run."""
    names = {f"{rid}.{p.key}.{fh // CHUNK}.bin" for rid, fh, _ in frames for p in PRODUCTS if not p.static}
    names |= {f"{base_rid}.{p.key}.0.bin" for p in PRODUCTS if p.static}
    if has_snd:
        names |= {f"{rid}.snd.{fh:02d}.bin" for rid, fh, _ in frames}
    return names


def file_token(run: dict, name: str) -> str:
    """The ?v= of a data file, as the page computes it: a chunk file's own version; a sounding's or a static field's, the run's (written once, never changed)."""
    _, key, idx = name[:-4].split(".")
    if key == "snd" or BY_KEY[key].static:
        return run["created"]
    return run["cv"][int(idx)]


def live_get_json(base_url: str, name: str, timeout: float = 30.0):
    """data/{name} of the deployed site, or None.  The query string defeats the CDN's 10-minute cache, which would otherwise show the build the previous deploy."""
    try:
        r = session().get(f"{base_url.rstrip('/')}/data/{name}?cb={int(time.time())}", timeout=timeout, headers={"Cache-Control": "no-cache"})
        return r.json() if r.status_code == 200 else None
    except Exception:                                # noqa: BLE001 - any failure just means "no live state"
        return None


def live_manifest(base_url: str):
    """The manifest of the site that is deployed now, if it is one this build can continue from (same format, has models); otherwise None."""
    man = live_get_json(base_url, "manifest.json")
    if not man or man.get("version") != FORMAT_VERSION or not man.get("models"):
        return None
    return man


def carry_over(base_url: str, man: dict, names: set, out_dir: str, workers: int = 16) -> dict:
    """Download `names` from the deployed site into out_dir, checking each against the size and CRC that files.json recorded when it was written.
    Returns {name: [size, crc32]}.  Anything missing or different raises CarryError: a mixed-up site is worse than a rebuild."""
    sums = live_get_json(base_url, "files.json")
    if not isinstance(sums, dict):
        raise CarryError("the live site has no files.json")
    runs = {m: runs_from_manifest(man, m) for m in man["models"]}
    by_run = {rid: r for rs in runs.values() for rid, r in rs.items()}

    def one(name):
        want = sums.get(name)
        run = by_run.get(name.split(".")[0])
        if want is None or run is None:
            raise CarryError(f"{name} is not on the live site")
        r = http("GET", f"{base_url.rstrip('/')}/data/{name}?v={file_token(run, name)}")
        if r.status_code != 200:
            raise CarryError(f"{name}: HTTP {r.status_code}")
        blob = r.content
        if len(blob) != want[0] or zlib.crc32(blob) != want[1]:
            raise CarryError(f"{name} does not match the checksum the live site recorded")
        with open(os.path.join(out_dir, name), "wb") as fh_:
            fh_.write(blob)
        return name, want

    with ThreadPoolExecutor(workers) as ex:
        return dict(ex.map(one, sorted(names)))


AVAIL_CAP = None                                     # testing: pretend no run has published more than this many hours


def probe_hours(model: str, cycle: datetime, start: int, last: int, workers: int = 16) -> int:
    """How many hours are published from forecast hour `start` on, counting up to `last` and stopping at the first one that is not: both of its files must exist."""
    if AVAIL_CAP is not None:
        last = min(last, AVAIL_CAP - 1)
    got, fh = 0, start
    with ThreadPoolExecutor(workers) as ex:
        while fh <= last:
            batch = list(range(fh, min(fh + workers, last + 1)))
            for ok in ex.map(lambda h: have_hour(model, cycle, h), batch):
                if not ok:
                    return got
                got += 1
            fh = batch[-1] + 1
    return got


def long_cycles(now: datetime, n: int = 3) -> list:
    """The newest long (00/06/12/18Z) cycles at or before `now`, newest first."""
    base = floor_hour(now)
    base -= timedelta(hours=base.hour % 6)
    return [base - timedelta(hours=6 * k) for k in range(n)]


def plan_classic(model, now, short, long, forced=None, hours=None):
    """Start from nothing: the newest complete long run (or a forced one) built whole, as before runs could be stitched.  None if there is no usable cycle."""
    c, hrs = pick_cycle(model, now, short, long, forced)
    if c is None or not hrs:
        return None
    if hours:
        want = {int(x) for x in hours.split(",")}
        hrs = [h for h in hrs if h in want]
        n = 0
        while n in hrs:                              # a run is kept from f00 up to its first gap
            n += 1
        hrs = list(range(n))
        if not hrs:
            return None
    rid = run_id(model, c)
    planned = plan_hours(c.hour, short, long)[-1]
    return dict(model=model, base=rid, classic=True, new_hours=hrs, runs={rid: dict(cycle=c, n=0, planned=planned, created=None, cv=[])})


def plan_model(model, now, live_runs, short, long):
    """What to do for one model given the runs the live site holds.  The newest long cycle with at least MIN_LIVE_HOURS published hours is the base run, and its
    new hours are built; while it is unfinished the last complete run stays as the fallback.  With no such fallback (first deploy, or a format change) the model
    starts over from the newest complete run.  Returns a plan dict, or None when the model has no usable cycle."""
    for c in long_cycles(now):
        rid = run_id(model, c)
        have = live_runs[rid]["n"] if rid in live_runs else 0
        total = have + probe_hours(model, c, have, long)
        if total < MIN_LIVE_HOURS:
            continue
        runs = {r: dict(v) for r, v in live_runs.items() if v["cycle"] <= c}
        fallback = [r for r in runs.values() if r["cycle"] < c and is_complete(r)]
        if total >= long + 1 or fallback:
            runs[rid] = runs.get(rid) or dict(cycle=c, n=0, planned=long, created=None, cv=[])
            return dict(model=model, base=rid, classic=False, new_hours=list(range(runs[rid]["n"], total)), runs=runs)
        break                                        # newest run is unfinished and nothing complete is saved to fall back on
    plan = plan_classic(model, now, short, long)
    if plan and plan["base"] in live_runs and is_complete(live_runs[plan["base"]]):        # that run is already on the site whole
        runs = {r: dict(v) for r, v in live_runs.items() if v["cycle"] <= live_runs[plan["base"]]["cycle"]}
        return dict(model=model, base=plan["base"], classic=False, new_hours=[], runs=runs)
    return plan


def describe_plan(plan: dict) -> str:
    run = plan["runs"][plan["base"]]
    new, n0 = plan["new_hours"], run["n"]
    c = run["cycle"]
    if not new:
        what = f"nothing new (f00-f{n0 - 1:02d} of f{run['planned']:02d} already live)"
    elif n0:
        what = f"adding f{new[0]:02d}-f{new[-1]:02d} to the f00-f{n0 - 1:02d} already live (of f{run['planned']:02d})"
    else:
        what = f"building f{new[0]:02d}-f{new[-1]:02d} ({len(new)} frames, of f{run['planned']:02d})"
    fill = sorted((r for r in plan["runs"].values() if r["cycle"] < c), key=lambda r: r["cycle"], reverse=True)
    return f"cycle {c:%Y-%m-%d %HZ}: {what}" + (f"; later hours from the {fill[0]['cycle']:%HZ %d} run" if fill and run["n"] + len(new) < run["planned"] + 1 else "")


def set_output(name: str, value: str):
    """Write a step output for GitHub Actions ($GITHUB_OUTPUT); a no-op anywhere else."""
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a") as fh_:
            fh_.write(f"{name}={value}\n")


# ------------------------------------------------------------------------------------------------------ encoding
def quantize(stack: np.ndarray, prod) -> np.ndarray:
    """Float array -> the product's integer codes (the top code means missing)."""
    code_max, dt = (255, np.uint8) if prod.dtype == "u8" else (65535, np.uint16)
    ok = np.isfinite(stack)
    raw = np.where(ok, np.rint((np.where(ok, stack, 0.0) - prod.offset) / prod.scale), code_max)
    return np.where(ok, np.clip(raw, 0, code_max - 1), code_max).astype(dt)


def encode_codes(raw: np.ndarray) -> bytes:
    """(nframes, ny, nx) integer codes -> deflated bytes: delta-coded along x, byte-shuffled."""
    d = raw.copy()
    d[..., 1:] = raw[..., 1:] - raw[..., :-1]                  # wraps modulo 2**bits, exactly invertible
    if raw.dtype == np.uint16:
        b = d.astype("<u2").view(np.uint8).reshape(-1, 2).T.copy()      # all low bytes, then all high bytes
    else:
        b = d
    return zlib.compress(b.tobytes(), ZLEVEL)


def decode_codes(blob: bytes, shape: tuple, dtype) -> np.ndarray:
    """Inverse of encode_codes: deflated bytes -> (nframes, ny, nx) integer codes.  Raises ValueError if the file does not hold `shape`."""
    raw = zlib.decompress(blob)
    n = int(np.prod(shape))
    if np.dtype(dtype) == np.uint16:
        if len(raw) != 2 * n:
            raise ValueError(f"expected {2 * n} bytes, found {len(raw)}")
        b = np.frombuffer(raw, np.uint8).reshape(2, n)
        d = (b[0].astype(np.uint16) | (b[1].astype(np.uint16) << 8)).reshape(shape)
        return np.cumsum(d, axis=-1, dtype=np.uint16)          # unsigned sums wrap modulo 2**16, which undoes the wrapped differences
    if len(raw) != n:
        raise ValueError(f"expected {n} bytes, found {len(raw)}")
    return np.cumsum(np.frombuffer(raw, np.uint8).reshape(shape), axis=-1, dtype=np.uint8)


def encode_stack(stack: np.ndarray, prod) -> bytes:
    """(nframes, ny, nx) float array -> deflated bytes.  Values are quantized per the product, delta-coded along x, byte-shuffled."""
    return encode_codes(quantize(stack, prod))


def sounding_vars():
    """(name, offset, scale) of every plane in a sounding file, in file order.  Temperatures degC, pressure hPa, winds m/s (east, north)."""
    T = lambda name: (name, -100.0, 0.01)
    v = [("snd_ps", 0.0, 0.02), T("snd_t2"), T("snd_d2"), ("snd_qpf", 0.0, 0.001)]
    v += [(f"snd_rb_{k}", 0.0, 0.01) for k in ("ra", "sn", "pl", "zr")]
    v += [T(f"snd_t{p}") for p in dv.LEVELS] + [T(f"snd_d{p}") for p in dv.LEVELS]
    for tag in ["s"] + [str(p) for p in dv.UV_LEVELS]:
        v += [(f"snd_u{tag}", -150.0, 0.01), (f"snd_v{tag}", -150.0, 0.01)]
    return v


def encode_sounding(frame: dict) -> bytes:
    """One forecast hour of decimated profile fields -> deflated bytes (same delta/shuffle container as the map products, 16-bit codes)."""
    import types
    planes = []
    for name, off, sc in sounding_vars():
        a = frame[name].astype(np.float64)
        planes.append(np.where(np.isfinite(a), np.clip(np.rint((a - off) / sc), 0, 65534), np.nan))
    return encode_stack(np.stack(planes), types.SimpleNamespace(dtype="u16", scale=1.0, offset=0.0))


def _fmt_time(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _put(out_dir: str, name: str, blob: bytes, files: dict):
    with open(os.path.join(out_dir, name), "wb") as fh_:
        fh_.write(blob)
    files[name] = [len(blob), zlib.crc32(blob)]


def append_frames(out_dir: str, rid: str, run: dict, frames: dict, stamp: str, files: dict, workers: int = 4) -> bool:
    """Add frames {forecast hour: quantized products}, contiguous from run['n'], to the run's files.  Only the chunk files that hold a new frame are written; the
    first of them is read back first, since it already holds frames of the run (they are on disk from the live site).  A finished chunk is never touched again.
    Updates run (n, created, cv) and `files`.  Returns whether soundings were written."""
    fhs = sorted(frames)
    n0, n1 = run["n"], run["n"] + len(fhs)
    if fhs != list(range(n0, n1)):
        raise ValueError(f"frames must continue the run: have {n0}, got {fhs[:3]}...")

    def chunk(prod, c):
        lo = c * CHUNK
        new = np.stack([frames[fh][prod.key] for fh in range(max(lo, n0), min(n1, lo + CHUNK))])
        name, keep = f"{rid}.{prod.key}.{c}.bin", max(0, n0 - lo)
        if keep:
            try:
                with open(os.path.join(out_dir, name), "rb") as f:
                    new = np.concatenate([decode_codes(f.read(), (keep,) + new.shape[1:], new.dtype), new])
            except (OSError, ValueError, zlib.error) as e:
                raise CarryError(f"{name}: the frames already in it cannot be read ({e})")
        return name, encode_codes(new)

    has_snd = all("snd_ps" in frames[fh] for fh in fhs)
    jobs = [(lambda p=p, c=c: chunk(p, c)) for p in PRODUCTS if not p.static for c in range(n0 // CHUNK, (n1 - 1) // CHUNK + 1)]
    if n0 == 0:
        jobs += [(lambda p=p: (f"{rid}.{p.key}.0.bin", encode_codes(frames[0][p.key][None]))) for p in PRODUCTS if p.static]
    if has_snd:
        jobs += [(lambda fh=fh: (f"{rid}.snd.{fh:02d}.bin", encode_sounding(frames[fh]))) for fh in fhs]
    with ThreadPoolExecutor(workers) as ex:                 # zlib and numpy release the GIL, so threads scale on the runner's cores
        for name, blob in ex.map(lambda j: j(), jobs):
            _put(out_dir, name, blob, files)
    run["created"] = run.get("created") or stamp
    run["cv"] = list(run.get("cv", [])) + [stamp] * (((n1 - 1) // CHUNK + 1) - len(run.get("cv", [])))
    for c in range(n0 // CHUNK, (n1 - 1) // CHUNK + 1):
        run["cv"][c] = stamp
    run["n"] = n1
    return has_snd


def build_manifest(models: dict, dom, now, snd_meta):
    """models: {model: (base run id, {run id: run}, frames)} with frames from compose_frames."""
    lam = Lambert()
    j0, j1, i0, i1 = dom
    manifest = dict(
        version=FORMAT_VERSION, chunk=CHUNK, generated=_fmt_time(now),
        grid=dict(nx=i1 - i0, ny=j1 - j0, dx=lam.DX, R=lam.R, lat1=lam.LAT1, lov=lam.LOV, x0=lam.x0 + i0 * lam.DX, y0=lam.y0 + j0 * lam.DX),
        domain=DOMAIN, models={}, groups=[dict(key=k, label=v) for k, v in GROUPS], products=catalog(),
    )
    for model, (base, runs, frames) in models.items():
        manifest["models"][model] = dict(
            label=MODELS[model]["label"], cycle=_fmt_time(runs[base]["cycle"]), base=base,
            runs={rid: dict(cycle=_fmt_time(r["cycle"]), n=r["n"], planned=r["planned"], created=r["created"], cv=r["cv"]) for rid, r in runs.items()},
            frames=[dict(fh=fh, valid=_fmt_time(v), **({} if rid == base else dict(run=rid))) for rid, fh, v in frames],
            missing=[])
    if snd_meta:
        manifest["sounding"] = snd_meta
    return manifest


def sounding_meta(shape) -> dict:
    ny_d, nx_d = shape
    return dict(step=SND_STEP, nx=nx_d, ny=ny_d, levels=list(dv.LEVELS), wind_levels=list(dv.UV_LEVELS), vars=[dict(n=n[4:], off=o, sc=s) for n, o, s in sounding_vars()])


# ------------------------------------------------------------------------------------------------------ vector basemap


def _clip_line(coords, box):
    """Keep runs of a line that fall inside the box (no interpolation: the box has a margin so cut ends are off screen)."""
    lon0, lon1, lat0, lat1 = box
    runs, cur = [], []
    for x, y in coords:
        if lon0 <= x <= lon1 and lat0 <= y <= lat1:
            cur.append([round(x, 3), round(y, 3)])
        else:
            if len(cur) > 1:
                runs.append(cur)
            cur = []
    if len(cur) > 1:
        runs.append(cur)
    return runs


def _simplify(line, tol=0.002):
    """Douglas-Peucker on [lon, lat] lists.  A closed ring is split at its farthest point first, since a zero-length baseline has no direction."""
    if len(line) < 4:
        return line
    if line[0] == line[-1]:
        a = np.array(line)
        k = int(np.argmax(np.hypot(*(a - a[0]).T)))
        return _simplify(line[:k + 1], tol)[:-1] + _simplify(line[k:], tol)
    a = np.array(line)
    keep = np.zeros(len(a), bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(a) - 1)]
    while stack:
        s, e = stack.pop()
        if e <= s + 1:
            continue
        p, q = a[s], a[e]
        seg = q - p
        L = np.hypot(*seg) or 1e-12
        d = np.abs(seg[0] * (a[s + 1:e, 1] - p[1]) - seg[1] * (a[s + 1:e, 0] - p[0])) / L
        k = int(np.argmax(d))
        if d[k] > tol:
            keep[s + 1 + k] = True
            stack += [(s, s + 1 + k), (s + 1 + k, e)]
    return a[keep].tolist()


# ------------------------------------------------------------------------------------------------------ main
def process_hours(tasks, procs):
    """Download, decode and derive every (model, cycle, hour, window, domain) task.  Hours that fail are tried again RETRY_PASSES times after a pause: a run is kept
    only up to its first missing hour, so one hour lost to a passing network error would otherwise drop every hour after it.  Returns ({model: {hour: products}}, failed)."""
    results, failed, todo = {}, [], tasks
    t0 = time.time()
    with ProcessPoolExecutor(procs, mp_context=multiprocessing.get_context("spawn")) as ex:        # not fork: the download thread may be mid-request
        for attempt in range(RETRY_PASSES + 1):
            if attempt:
                print(f"retry pass {attempt}: {len(todo)} failed hour(s) again after {RETRY_WAIT_S} s", flush=True)
                time.sleep(RETRY_WAIT_S)
            futs = [ex.submit(_worker, t) for t in todo]
            failed = []
            for n, fu in enumerate(as_completed(futs), 1):
                m, fh, out, msg = fu.result()
                if out is None:
                    failed.append((m, fh))
                    print(f"[{n}/{len(futs)}] {m} f{fh:02d} FAILED: {msg}", flush=True)
                else:
                    results.setdefault(m, {})[fh] = out
                    print(f"[{n}/{len(futs)}] {m} f{fh:02d} ok ({msg})", flush=True)
            todo = [t for t in tasks if (t[0], t[2]) in set(failed)]
            if not todo:
                break
    print(f"processed in {time.time() - t0:.0f}s; {len(failed)} failed")
    return results, failed


def fetch_prev_cum(model, cycle, fh, win, dom):
    """The run's accumulated snowfall at hour fh (inches), to difference against the first newly built hour; None if it cannot be read."""
    if fh == 0:
        return np.zeros((dom[1] - dom[0], dom[3] - dom[2]), np.float32)
    try:
        spec = MODELS[model]
        url = spec["sfc"](cycle, fh)
        row = pick(parse_idx(http("GET", url + ".idx").text), "ASNOW", "surface", "accN", fh)
        if row is None:
            return None
        a = decode(fetch_msg(url, row), win) * dv.M_TO_IN
        return _trim({"a": a}, dom, win)["a"]
    except Exception:                                # noqa: BLE001
        return None


def hourly_snow(frames: dict, first_prev):
    """Replace each frame's accumulated snowfall by the hour's (quantized), differencing against the previous hour; the first hour of a run is zero and a first hour
    whose predecessor could not be read is missing, not the whole accumulation.
    An hour without the field is missing too, and the difference is then taken against the last hour that had it, so a gap can neither add snow nor lose any.
    The accumulation is rounded to the stored step before differencing, not the hourly amounts after it, so the hours always add back up to the model's own total."""
    asnow, prev = BY_KEY["asnow"], first_prev
    step = lambda cum: np.rint(cum / asnow.scale)
    base = None if prev is None else step(prev)
    for fh in sorted(frames):
        cur = step(frames[fh].pop("asnow_cum"))
        if fh == 0:
            d = base = np.zeros_like(cur)
        elif base is None:
            d, base = np.full_like(cur, np.nan), (cur if np.isfinite(cur).any() else None)
        else:
            d = np.maximum(cur - base, 0.0)
            base = np.fmax(base, cur)                # the higher of the two, ignoring missing: an accumulation never goes down
        frames[fh]["asnow"] = quantize(d * asnow.scale, asnow)


def run_build(plans, live_man, args, now):
    """Carry what the live site already holds, build the new hours, write the files, the manifest and files.json.  Raises CarryError if the live data cannot be reused."""
    dom, big = windows()
    out = args.out
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith(".bin") or f in ("manifest.json", "files.json"):
            os.remove(os.path.join(out, f))
    stamp, files = _fmt_time(now), {}
    has_snd_live = bool(live_man and live_man.get("sounding"))

    # what the finished timelines will need, and which of it the live site has
    final = {}
    for m, p in plans.items():
        runs = {r: dict(v) for r, v in p["runs"].items()}
        runs[p["base"]]["n"] += len(p["new_hours"])
        final[m] = trim_runs(p["base"], runs)
    carry = set()
    if live_man is not None:
        for m, p in plans.items():
            if p["classic"]:
                continue
            runs, frames = final[m]
            built = {n for n in data_names(p["base"], frames, has_snd_live)}
            live_runs = runs_from_manifest(live_man, m)
            carry |= {n for n in built if n.split(".")[0] in live_runs and _in_live(n, live_runs[n.split(".")[0]])}
    carried = {}
    tasks = [(m, p["runs"][p["base"]]["cycle"], fh, big, dom) for m, p in plans.items() for fh in p["new_hours"]]
    with ThreadPoolExecutor(1) as bg:                # the download overlaps the (longer) fetching and deriving of the new hours
        carry_fut = bg.submit(carry_over, args.from_live, live_man, carry, out) if carry else None
        results, _ = process_hours(tasks, args.procs) if tasks else ({}, [])
        if carry_fut is not None:
            carried = carry_fut.result()
    files.update(carried)

    snd_meta = None
    models = {}
    for m, p in plans.items():
        rid, runs = p["base"], p["runs"]
        run, got = runs[rid], results.get(m, {})
        keep = []
        for fh in p["new_hours"]:                    # a hole would make accumulated products wrong, so the new hours stop at the first one that failed
            if fh not in got:
                break
            keep.append(fh)
        if len(keep) < len(p["new_hours"]):
            print(f"::warning::{m} {run['cycle']:%Y-%m-%d %HZ}: built f{keep[0]:02d}-f{keep[-1]:02d} of f{p['new_hours'][0]:02d}-f{p['new_hours'][-1]:02d}" if keep
                  else f"::warning::{m} {run['cycle']:%Y-%m-%d %HZ}: none of the {len(p['new_hours'])} new hours could be built", flush=True)
        frames = {fh: got[fh] for fh in keep}                  # already cropped and quantized by _worker
        if frames:
            first_prev = fetch_prev_cum(m, run["cycle"], run["n"] - 1, big, dom) if run["n"] else None
            hourly_snow(frames, first_prev)
            if append_frames(out, rid, run, frames, stamp, files, args.procs * 2):
                snd_meta = snd_meta or sounding_meta(frames[keep[0]]["snd_ps"].shape)
        if run["n"] == 0:                            # a model that gave nothing
            print(f"{m}: no data produced", file=sys.stderr)
            continue
        runs, fr = trim_runs(rid, runs)
        models[m] = (rid, runs, fr)
    if not models:
        print("no data produced", file=sys.stderr)
        return 1
    if snd_meta is None and live_man is not None:
        snd_meta = live_man.get("sounding")
    keepnames = set()
    for m, (rid, runs, fr) in models.items():
        keepnames |= data_names(rid, fr, bool(snd_meta))
    for n in [n for n in files if n not in keepnames]:            # whatever the final timelines do not use
        files.pop(n)
        if os.path.exists(os.path.join(out, n)):
            os.remove(os.path.join(out, n))
    manifest = build_manifest(models, dom, now, snd_meta)
    with open(os.path.join(out, "files.json"), "w") as fh_:
        json.dump(files, fh_, separators=(",", ":"))
    with open(os.path.join(out, "manifest.json"), "w") as fh_:
        json.dump(manifest, fh_, separators=(",", ":"))
    total = sum(v[0] for v in files.values())
    for m, (rid, runs, fr) in models.items():
        r = runs[rid]
        print(f"{m}: {len(fr)} frames on the page: {r['cycle']:%HZ} run f00-f{r['n'] - 1:02d} of f{r['planned']:02d}" + "".join(
            f", {x['cycle']:%HZ} run for the later hours" for x in sorted((x for k, x in runs.items() if k != rid), key=lambda x: x["cycle"], reverse=True)))
    print(f"wrote {len(files)} files, {total / 1e6:.1f} MB to {out}/ ({len(carried)} reused from the live site)")
    set_output("built", "true")
    return 0


def _in_live(name: str, run: dict) -> bool:
    """Is this file one the live run record says exists?  (chunks up to its frame count, soundings of its frames, static fields once)"""
    _, key, idx = name[:-4].split(".")
    if key == "snd":
        return int(idx) < run["n"]
    if BY_KEY[key].static:
        return bool(run.get("created"))
    return int(idx) * CHUNK < run["n"]


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="data", help="output folder (default data)")
    ap.add_argument("--procs", type=int, default=max(1, min(4, os.cpu_count() or 1)), help="parallel forecast hours")
    ap.add_argument("--hours", help="comma-separated forecast hours to build (testing); a run is kept from f00 up to its first gap")
    ap.add_argument("--short", type=int, default=SHORT_FHR, help="last forecast hour for off-synoptic cycles")
    ap.add_argument("--long", type=int, help="last forecast hour for 00/06/12/18Z cycles, both models (default: HRRR 48, RRFS 84)")
    ap.add_argument("--models", default="hrrr,rrfs")
    ap.add_argument("--cycle", action="append", default=[], metavar="MODEL=YYYYMMDDHH", help="force a cycle")
    ap.add_argument("--now", help="pretend it is this UTC time (YYYYMMDDHHMM)")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--avail-cap", type=int, help="testing: act as if no run had published more than this many hours")
    ap.add_argument("--from-live", "--skip-if-live", dest="from_live", metavar="SITE_URL",
                    help="scheduled polling: use the deployed site at SITE_URL as saved state. Build only the hours NOAA has published since (reusing the site's files), "
                         "and do nothing at all (exit 0, step output built=false) if there are none. Without it, or if the site's data cannot be reused, everything is built "
                         "from NOAA. Step output built=true when a site was written")
    ap.add_argument("--bounds", action="store_true", help="write basemap.json (Natural Earth vector basemap) and exit; needs internet")
    args = ap.parse_args(argv)

    if args.bounds:
        import basemap
        basemap.main("basemap.json")
        return 0
    global AVAIL_CAP
    AVAIL_CAP = args.avail_cap
    now = datetime.strptime(args.now, "%Y%m%d%H%M").replace(tzinfo=timezone.utc) if args.now else datetime.now(timezone.utc)
    forced = {}
    for c in args.cycle:
        m, v = c.split("=")
        forced[m] = datetime.strptime(v, "%Y%m%d%H").replace(tzinfo=timezone.utc)
    models = args.models.split(",")
    longs = {m: args.long or LONG_FHR[m] for m in models}
    live = live_manifest(args.from_live) if args.from_live and not forced and not args.hours else None
    if args.from_live and live is None and not forced and not args.hours:
        print("no live site to continue from: building everything")

    def make_plans(live_man):
        plans = {}
        for m in models:
            if forced or args.hours or live_man is None:
                p = plan_classic(m, now, args.short, longs[m], forced.get(m), args.hours)
            else:
                p = plan_model(m, now, runs_from_manifest(live_man, m), args.short, longs[m])
            if p is None:
                print(f"{m}: no usable cycle found", file=sys.stderr)
                continue
            plans[m] = p
            print(f"{m}: {describe_plan(p)}")
        return plans

    plans = make_plans(live)
    if len({p["runs"][p["base"]]["cycle"] for p in plans.values()}) > 1:
        print("the models are on different cycles; the page matches their frames by valid time, so they still blend where the hours overlap")
    if live is not None and plans and not any(p["new_hours"] for p in plans.values()) and all(
            p["base"] == live["models"].get(m, {}).get("base") for m, p in plans.items()) and set(live["models"]) == set(plans):
        print("SKIP: the live site already has everything NOAA has published")
        set_output("built", "false")
        return 0
    if args.check or not plans:
        return 0 if plans else 1
    try:
        return run_build(plans, live, args, now)
    except CarryError as e:
        print(f"::warning::the live site's data could not be reused ({e}); building everything from NOAA", flush=True)
        return run_build(make_plans(None), None, args, now)


if __name__ == "__main__":
    sys.exit(main())

