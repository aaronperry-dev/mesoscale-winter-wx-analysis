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
FORMAT_VERSION = 2                                               # 2: every product is stored as {model}.{key}.{chunk}.bin, CHUNK frames a file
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


def pick(rows, var, level, kind, fh):
    for r in rows:
        if r["var"] not in var.split("|") or not level_ok(level, r["level"]):
            continue
        ft = r["ftype"]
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
        out = derive_from_raw(model, fetch_raw(model, cycle, fh, win), win)
    except Exception as e:                           # noqa: BLE001 - one bad hour must not stop the run
        return model, fh, None, f"{type(e).__name__}: {e}"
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


def live_manifest(base_url: str, timeout: float = 30.0):
    """The manifest of the site that is deployed now, or None if it cannot be read (first deploy, site down, not JSON)."""
    try:
        r = session().get(base_url.rstrip("/") + "/data/manifest.json", timeout=timeout, headers={"Cache-Control": "no-cache"})
        return r.json() if r.status_code == 200 else None
    except Exception:                                # noqa: BLE001 - any failure just means "build"
        return None


def live_is_current(man, cycles: dict, now: datetime, retry_after_min: int = 45):
    """Does the deployed site already hold the cycles `cycles` ({model: (cycle, hours)}) would build?  Returns (current, reason).

    A model counts as current when the live manifest has the same cycle, every planned hour is there and none was dropped.  A model whose
    cycle matches but is short of hours (a failed download) is rebuilt only once the live data is `retry_after_min` old, so one hour that never
    publishes cannot trigger a rebuild on every poll."""
    if not man or man.get("version") != FORMAT_VERSION or not man.get("models"):
        return False, "no readable live manifest"
    try:
        age_min = (now - datetime.strptime(man["generated"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)).total_seconds() / 60
    except Exception:                                # noqa: BLE001
        return False, "live manifest has no usable time"
    for m, (c, hrs) in cycles.items():
        mi = man["models"].get(m)
        if not mi or mi.get("cycle") != _fmt_time(c):
            return False, f"{m}: live site has {mi.get('cycle') if mi else 'no data'}, newest complete is {_fmt_time(c)}"
        have = [f["fh"] for f in mi.get("frames", [])]          # a built run is contiguous from f00, so a full run equals the planned hours
        if have != hrs:
            if age_min >= retry_after_min:
                return False, f"{m}: live {_fmt_time(c)} run has {len(have)} of {len(hrs)} hours; retrying"
            return True, f"{m}: live {_fmt_time(c)} run is short ({len(have)} of {len(hrs)} hours) but only {age_min:.0f} min old; waiting"
    gone = [m for m in man["models"] if m not in cycles]
    if gone:
        return False, f"live site has {gone} but no usable cycle was found for it now"
    return True, "live site already has these cycles"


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
    return zlib.compress(b.tobytes(), 9)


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


def write_dataset(out_dir, results, cycles, dom, now):
    os.makedirs(out_dir, exist_ok=True)
    for f in os.listdir(out_dir):
        if f.endswith(".bin") or f == "manifest.json":
            os.remove(os.path.join(out_dir, f))
    lam = Lambert()
    j0, j1, i0, i1 = dom
    manifest = dict(
        version=FORMAT_VERSION, chunk=CHUNK,
        generated=_fmt_time(now),
        grid=dict(nx=i1 - i0, ny=j1 - j0, dx=lam.DX, R=lam.R, lat1=lam.LAT1, lov=lam.LOV, x0=lam.x0 + i0 * lam.DX, y0=lam.y0 + j0 * lam.DX),
        domain=DOMAIN,
        models={}, groups=[dict(key=k, label=v) for k, v in GROUPS], products=catalog(),
    )
    sizes = {}
    for model, (cycle, hours) in cycles.items():
        has_snd = all("snd_ps" in results[model][h] for h in results[model])
        frames = results[model]
        fhs = [fh for fh in hours if fh in frames]
        # hourly accumulated snowfall from the run-total field
        prev = None
        asnow = BY_KEY["asnow"]
        for fh in fhs:
            cur = frames[fh].pop("asnow_cum")
            frames[fh]["asnow"] = quantize(np.maximum(cur - prev, 0.0) if prev is not None else np.zeros_like(cur), asnow)
            prev = cur
        info = dict(label=MODELS[model]["label"], cycle=_fmt_time(cycle),
                    frames=[dict(fh=fh, valid=_fmt_time(cycle + timedelta(hours=fh))) for fh in fhs],
                    missing=[fh for fh in hours if fh not in frames])
        manifest["models"][model] = info
        for prod in PRODUCTS:
            if not fhs:
                continue
            if prod.static:
                stack = frames[fhs[0]][prod.key][None]
            else:
                stack = np.stack([frames[fh][prod.key] for fh in fhs])
            for c, a in enumerate(range(0, len(stack), CHUNK)):
                blob = encode_codes(stack[a:a + CHUNK])
                name = f"{model}.{prod.key}.{c}.bin"
                with open(os.path.join(out_dir, name), "wb") as fh_:
                    fh_.write(blob)
                sizes[name] = len(blob)
        if fhs and has_snd:
            for fh in fhs:
                blob = encode_sounding(frames[fh])
                name = f"{model}.snd.{fh:02d}.bin"
                with open(os.path.join(out_dir, name), "wb") as fh_:
                    fh_.write(blob)
                sizes[name] = len(blob)
            ny_d, nx_d = frames[fhs[0]]["snd_ps"].shape
            manifest["sounding"] = dict(step=SND_STEP, nx=nx_d, ny=ny_d, levels=list(dv.LEVELS), wind_levels=list(dv.UV_LEVELS),
                                        vars=[dict(n=n[4:], off=o, sc=s) for n, o, s in sounding_vars()])
    with open(os.path.join(out_dir, "manifest.json"), "w") as fh_:
        json.dump(manifest, fh_, separators=(",", ":"))
    return manifest, sizes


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
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="data", help="output folder (default data)")
    ap.add_argument("--procs", type=int, default=max(1, min(4, os.cpu_count() or 1)), help="parallel forecast hours")
    ap.add_argument("--hours", help="comma-separated forecast hours to build (testing)")
    ap.add_argument("--short", type=int, default=SHORT_FHR, help="last forecast hour for off-synoptic cycles")
    ap.add_argument("--long", type=int, help="last forecast hour for 00/06/12/18Z cycles, both models (default: HRRR 48, RRFS 84)")
    ap.add_argument("--models", default="hrrr,rrfs")
    ap.add_argument("--cycle", action="append", default=[], metavar="MODEL=YYYYMMDDHH", help="force a cycle")
    ap.add_argument("--now", help="pretend it is this UTC time (YYYYMMDDHHMM)")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--skip-if-live", metavar="SITE_URL",
                    help="scheduled polling: read SITE_URL/data/manifest.json and, if the deployed site already has the cycles that would be built, do nothing "
                         "(exit 0, step output built=false); otherwise build as usual (step output built=true)")
    ap.add_argument("--bounds", action="store_true", help="write basemap.json (Natural Earth vector basemap) and exit; needs internet")
    args = ap.parse_args(argv)

    if args.bounds:
        import basemap
        basemap.main("basemap.json")
        return 0
    now = datetime.strptime(args.now, "%Y%m%d%H%M").replace(tzinfo=timezone.utc) if args.now else datetime.now(timezone.utc)
    forced = {}
    for c in args.cycle:
        m, v = c.split("=")
        forced[m] = datetime.strptime(v, "%Y%m%d%H").replace(tzinfo=timezone.utc)
    cycles = {}
    for m in args.models.split(","):
        c, hrs = pick_cycle(m, now, args.short, args.long or LONG_FHR[m], forced.get(m))
        if c is None:
            print(f"{m}: no usable cycle found", file=sys.stderr)
            continue
        if args.hours:
            want = {int(x) for x in args.hours.split(",")}
            hrs = [h for h in hrs if h in want]
        cycles[m] = (c, hrs)
        print(f"{m}: cycle {c:%Y-%m-%d %HZ}, forecast hours {hrs[0]}-{hrs[-1]} ({len(hrs)} frames)")
    if len({c for c, _ in cycles.values()}) > 1:
        print("the models are on different cycles; the page matches their frames by valid time, so they still blend where the hours overlap")
    if args.skip_if_live and cycles and not args.hours and not forced:
        current, why = live_is_current(live_manifest(args.skip_if_live), cycles, now)
        print(("SKIP: " if current else "BUILD: ") + why)
        if current:
            set_output("built", "false")
            return 0
    if args.check or not cycles:
        return 0 if cycles else 1

    dom, big = windows()
    print(f"grid window {dom[3] - dom[2]} x {dom[1] - dom[0]} cells (read {big[3] - big[2]} x {big[1] - big[0]})")
    tasks = [(m, c, fh, big, dom) for m, (c, hrs) in cycles.items() for fh in hrs]
    results = {m: {} for m in cycles}
    t0 = time.time()
    failed = []
    with ProcessPoolExecutor(args.procs) as ex:
        todo = tasks
        for attempt in range(RETRY_PASSES + 1):
            # A run is kept only up to its first missing hour, so one hour lost to a passing network error would drop every hour after it.
            # Failed hours are therefore tried again (after a pause) before the run is cut there.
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
                    results[m][fh] = out
                    print(f"[{n}/{len(futs)}] {m} f{fh:02d} ok ({msg})", flush=True)
            todo = [t for t in tasks if (t[0], t[2]) in set(failed)]
            if not todo:
                break
    print(f"processed in {time.time() - t0:.0f}s; {len(failed)} failed")
    if not any(results.values()):
        print("no data produced", file=sys.stderr)
        return 1
    # a frame is kept only if the run is contiguous from its first hour: a hole would make accumulated products wrong
    for m, (c, hrs) in cycles.items():
        got = sorted(results[m])
        keep = []
        for fh in hrs:
            if fh in results[m]:
                keep.append(fh)
            elif keep:
                break
        for fh in got:
            if fh not in keep:
                del results[m][fh]
        if len(keep) < len(hrs):                      # shows as a yellow annotation on the run page in GitHub
            print(f"::warning::{m} {c:%Y-%m-%d %HZ} is short: built f{keep[0]:02d}-f{keep[-1]:02d} of f{hrs[0]:02d}-f{hrs[-1]:02d}" if keep
                  else f"::warning::{m} {c:%Y-%m-%d %HZ}: no hours could be built", flush=True)
        cycles[m] = (c, hrs)
    manifest, sizes = write_dataset(args.out, results, cycles, dom, now)
    total = sum(sizes.values())
    print(f"wrote {len(sizes)} files, {total / 1e6:.1f} MB to {args.out}/")
    set_output("built", "true")
    return 0


if __name__ == "__main__":
    sys.exit(main())
