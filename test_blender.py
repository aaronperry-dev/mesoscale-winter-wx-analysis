"""Offline tests: no network, no GRIB.  Run with  python -m pytest -q test_blender.py"""
import json
import math
import zlib

import numpy as np
import pytest

import thermo as th
import build
import products


def column(ny=1, nx=1):
    """Pressure-level profile builder: returns (p_lev, t, rh, om, psfc, zsfc, t2, rh2) for a uniform column."""
    p = np.arange(1000, 499, -25, dtype=np.float32)
    return p


def profile(tfun, rh=95.0, psfc=1000.0, zsfc=0.0, t2=None):
    p = np.arange(1000, 499, -25, dtype=np.float32)
    t = np.array([tfun(pp) for pp in p], np.float32).reshape(-1, 1, 1)
    r = np.full_like(t, rh)
    om = np.zeros_like(t)
    t2a = np.full((1, 1), tfun(psfc) if t2 is None else t2, np.float32)
    return th.build_profile(p, t, r, om, np.full((1, 1), psfc, np.float32), np.full((1, 1), zsfc, np.float32), t2a, np.full((1, 1), rh, np.float32))


def cold(pp):
    return -5.0 - (1000.0 - pp) * 0.05           # cold everywhere


def warm_nose_profile(pp):
    """Sub-freezing at the surface, +3 C between about 900 and 800 hPa, cold above."""
    base = -3.0 - (1000.0 - pp) * 0.08
    if 800 <= pp <= 925:
        base = 3.0
    return base


def warm(pp):
    return 8.0 - (1000.0 - pp) * 0.04


def test_wetbulb_known_values():
    tw = float(th.wetbulb(np.float32(20.0), np.float32(50.0), np.float32(1000.0)))
    assert 13.0 < tw < 14.3                     # psychrometric charts: about 13.7 C
    assert float(th.wetbulb(np.float32(5.0), np.float32(100.0), np.float32(1000.0))) == pytest.approx(5.0, abs=0.05)
    assert float(th.wetbulb(np.float32(-5.0), np.float32(40.0), np.float32(900.0))) < -5.0


def test_bourgouin_snow_rain_and_freezing_rain():
    cold_p = th.bourgouin(profile(cold))
    assert cold_p["rb_sn"][0, 0] > 80 and cold_p["rb_ra"][0, 0] == 0
    warm_p = th.bourgouin(profile(warm))
    assert warm_p["rb_ra"][0, 0] > 80 and warm_p["rb_sn"][0, 0] < 5
    zr = th.bourgouin(profile(warm_nose_profile))
    assert zr["rb_zr"][0, 0] + zr["rb_pl"][0, 0] > 50, zr        # warm nose over a cold surface: ice pellets or freezing rain
    assert zr["rb_sn"][0, 0] < 20


def test_dry_column_has_no_ice_nuclei_probability_for_snow():
    p = th.bourgouin(profile(cold, rh=20.0))
    assert p["rb_sn"][0, 0] < 20


def test_warm_nose_found():
    pr = profile(warm_nose_profile)
    tmax, depth = th.warm_nose(pr["t"], pr["dz"])
    assert tmax[0, 0] == pytest.approx(3.0, abs=0.6)
    assert 400 < depth[0, 0] < 2500
    tmax2, depth2 = th.warm_nose(profile(cold)["t"], profile(cold)["dz"])
    assert np.isnan(tmax2[0, 0]) or depth2[0, 0] == 0


def test_heights_increase_and_match_standard_atmosphere():
    pr = profile(lambda pp: 15.0 - 6.5 * (44.3308 * (1 - (pp / 1013.25) ** 0.190284)), psfc=1013.25)
    z = pr["z"][:, 0, 0]
    assert np.all(np.diff(z) >= -1e-3)
    i500 = int(np.argmin(np.abs(pr["p"][:, 0, 0] - 500)))
    assert z[i500] == pytest.approx(5574, abs=60)


def test_kuchera_ratio_cold_is_fluffier_and_clamped():
    t = np.array([[[-15.0]], [[-12.0]]], np.float32)
    assert 20 < float(th.kuchera_slr(t)[0, 0]) <= 35
    tw = np.array([[[1.0]], [[2.0]]], np.float32)
    assert float(th.kuchera_slr(tw)[0, 0]) >= 3
    mid = np.array([[[-2.0]], [[-1.0]]], np.float32)
    assert 8 < float(th.kuchera_slr(mid)[0, 0]) < 14


def test_dgz_depth_is_the_minus12_to_minus18_layer():
    p = np.arange(1000, 499, -25, dtype=np.float32)
    pr = profile(lambda pp: -(1000 - pp) * 0.06 + 0.0, rh=95.0)
    d = th.dgz_stats(pr["t"], pr["rh"], pr["om"], pr["dz"], np.full((1, 1), 0.6, np.float32))
    depth = d["dgz_depth"][0, 0]
    assert 500 < depth < 3500                    # a 6 C slice of a 6 C/km-ish lapse rate is about 1 km
    assert d["dgz_sat"][0, 0] <= depth + 1e-3


def test_frontogenesis_sign():
    ny = nx = 60
    y, x = np.mgrid[0:ny, 0:nx].astype(np.float32)
    thv = 280.0 + 0.002 * x * 3.0                # warm toward +x
    u = -0.0003 * (x - nx / 2) * 3.0 * np.ones_like(thv)       # convergence along x: confluence concentrates the gradient
    v = np.zeros_like(thv)
    f = th.frontogenesis(thv, u, v, dx=3000.0, sigma=1.0)
    assert np.nanmean(f[20:40, 20:40]) > 0
    f2 = th.frontogenesis(thv, -u, v, dx=3000.0, sigma=1.0)
    assert np.nanmean(f2[20:40, 20:40]) < 0


def test_lapse_rate():
    r = th.lapse_rate(np.float32(10.0), np.float32(-5.0), np.float32(0.0), np.float32(2000.0))
    assert float(r) == pytest.approx(7.5)


def test_lambert_round_trip_and_known_point():
    lam = build.Lambert()
    i, j = lam.ij(*lam.FIRST)
    assert abs(i) < 1e-6 and abs(j) < 1e-6
    x, y = lam.fwd(38.5, -97.5)
    assert abs(x) < 1e-6
    # inverse by the formula the browser uses
    lat, lon = 44.0, -70.5
    x, y = lam.fwd(lat, lon)
    dy = lam.rho0 - y
    rho = math.hypot(x, dy)
    la = math.degrees(2 * math.atan((lam.R * lam.F / rho) ** (1 / lam.n)) - math.pi / 2)
    lo = math.degrees(math.radians(lam.LOV) + math.atan2(x, dy) / lam.n)
    assert la == pytest.approx(lat, abs=1e-9) and lo == pytest.approx(lon, abs=1e-9)


def decode_like_browser(blob, prod, nf, ny, nx):
    raw = zlib.decompress(blob)
    n = nf * ny * nx
    if prod.dtype == "u8":
        a = np.frombuffer(raw, np.uint8).reshape(nf, ny, nx).astype(np.uint8)
        return np.cumsum(a.astype(np.uint32), axis=2).astype(np.uint8), 255
    b = np.frombuffer(raw, np.uint8).reshape(2, n)
    a = (b[0].astype(np.uint32) | (b[1].astype(np.uint32) << 8)).reshape(nf, ny, nx)
    return (np.cumsum(a, axis=2) & 0xFFFF).astype(np.uint16), 65535


@pytest.mark.parametrize("key", ["t2m", "qpf", "mslp", "fzlvl", "ptype"])
def test_encode_round_trip(key):
    prod = next(p for p in products.PRODUCTS if p.key == key)
    rng = np.random.default_rng(3)
    lo = prod.vmin if prod.vmin is not None else 0.0
    hi = prod.vmax if prod.vmax is not None else lo + 10
    if key == "ptype":
        lo, hi = 0, 15
    hi = min(hi, prod.offset + prod.scale * (254 if prod.dtype == "u8" else 65534))     # stay inside what the encoding can hold
    st = (lo + (hi - lo) * rng.random((2, 20, 30))).astype(np.float32)
    st[0, 3, 4] = np.nan
    if prod.dtype == "u8" and key == "ptype":
        st = np.rint(st)
    blob = build.encode_stack(st, prod)
    raw, mx = decode_like_browser(blob, prod, 2, 20, 30)
    assert raw[0, 3, 4] == mx
    ok = np.isfinite(st)
    dec = raw.astype(np.float32) * prod.scale + prod.offset
    assert np.nanmax(np.abs(dec[ok] - st[ok])) <= prod.scale * 0.5 + 1e-4


def test_catalog_is_consistent():
    cat = products.catalog()
    keys = [c["key"] for c in cat]
    assert len(keys) == len(set(keys)) >= 40
    groups = {g["key"] if isinstance(g, dict) else g[0] for g in products.GROUPS}
    for c in cat:
        assert c["group"] in groups
        assert c["dtype"] in ("u8", "u16")
        json.dumps(c)
    for need in ("ptype", "qpf", "snow_le", "sleet_le", "zr_le", "slr", "asnow", "vis", "gust", "terrain", "rb_sn", "rb_pl", "rb_zr", "rb_ra"):
        assert need in keys


def test_plan_hours_and_cycle_lengths():
    assert max(build.plan_hours(0)) == build.LONG_FHR
    assert max(build.plan_hours(7)) == build.SHORT_FHR
    assert build.plan_hours(7)[0] == 0


# ------------------------------------------------------------------------------------------------ new in the products update
def test_cobb_ratio_peaks_in_the_dgz_and_follows_lift():
    """Saturated rising air near -15 C gives a fluffy ratio; the same column with no lift falls back to a depth-weighted mean; warm air stays low."""
    def prof(tfun, om):
        p = np.arange(1000, 499, -25, dtype=np.float32)
        t = np.array([tfun(pp) for pp in p], np.float32).reshape(-1, 1, 1)
        r = np.full_like(t, 98.0)
        o = np.full_like(t, om)
        return th.build_profile(p, t, r, o, np.full((1, 1), 1000.0, np.float32), np.zeros((1, 1), np.float32), t[0], r[0])
    dgz = lambda pp: -15.0 + (1000.0 - pp) * 0.0       # isothermal -15 C
    pr = prof(dgz, -20.0)
    r = th.cobb_slr(pr["t"], pr["rh"], pr["om"], pr["dz"])
    assert 24 <= float(r[0, 0]) <= 27
    pr0 = prof(dgz, 0.0)
    assert 24 <= float(th.cobb_slr(pr0["t"], pr0["rh"], pr0["om"], pr0["dz"])[0, 0]) <= 27
    near0 = prof(lambda pp: -1.0, -20.0)
    assert float(th.cobb_slr(near0["t"], near0["rh"], near0["om"], near0["dz"])[0, 0]) < 8


def test_kakq_ratio_is_linear_then_clamped():
    assert float(th.kakq_slr(np.float32(1540))) == pytest.approx(th.KAKQ_A * 1540 + th.KAKQ_B, abs=1e-3)
    assert float(th.kakq_slr(np.float32(1700))) == 3.0
    assert float(th.kakq_slr(np.float32(1000))) == 40.0


def test_melting_level_is_the_highest_downward_crossing():
    p = np.arange(1000, 499, -25, dtype=np.float32)
    t = np.array([warm_nose_profile(pp) for pp in p], np.float32).reshape(-1, 1, 1)
    z = (np.arange(len(p)) * 200.0).astype(np.float32).reshape(-1, 1, 1)         # fake heights, 200 m per level
    h = th.melting_level(t, z)
    idx = [i for i in range(1, len(p)) if t[i - 1, 0, 0] > 0 >= t[i, 0, 0]]
    assert len(idx) == 1
    assert z[idx[0] - 1, 0, 0] <= h[0, 0] <= z[idx[0], 0, 0]
    assert np.isnan(th.melting_level(np.full_like(t, -5.0), z)[0, 0])            # snow all the way: no melting level


def test_moist_pv_sign_for_a_stable_and_an_unstable_layer():
    ny = nx = 40
    lat = np.full((ny, nx), 42.0, np.float32)
    zero = np.zeros((ny, nx), np.float32)
    stable = th.moist_pv(np.full((ny, nx), 320.0, np.float32), np.full((ny, nx), 326.0, np.float32), zero, zero, zero, zero, 850.0, 700.0, lat)
    unstable = th.moist_pv(np.full((ny, nx), 326.0, np.float32), np.full((ny, nx), 320.0, np.float32), zero, zero, zero, zero, 850.0, 700.0, lat)
    assert stable[20, 20] > 0 > unstable[20, 20]
    # 6 K per 150 hPa at 42N is of the order of one PVU
    assert 0.3 < stable[20, 20] < 3.0


def test_wind_chill_matches_the_nws_table_and_is_undefined_in_light_wind():
    assert float(th.wind_chill_f(np.float32(0), np.float32(15))) == pytest.approx(-19.4, abs=0.2)     # NWS chart: 0 F at 15 mph is -19
    assert float(th.wind_chill_f(np.float32(20), np.float32(2))) == 20.0
    assert float(th.wind_chill_f(np.float32(60), np.float32(20))) == 60.0


def test_new_products_are_in_the_catalog_and_the_ratio_menu_has_no_10_to_1():
    keys = {p.key for p in products.PRODUCTS}
    assert {"slr_cobb", "slr_kakq", "bb_ht", "mpv75", "mpv87", "band_n", "wchill"} <= keys
    js = open("app.js").read()
    assert "ratio: 10" not in js and 'value="10"' not in open("index.html").read()


def test_lat_grid_is_close_to_the_known_corner():
    lam = build.Lambert()
    g = lam.lat_grid((0, 3, 0, 3))
    assert g[0, 0] == pytest.approx(lam.FIRST[0], abs=1e-3)
    assert np.all(np.diff(g, axis=0) > 0)


def test_cloud_top_temperature_finds_the_highest_saturated_level():
    p = np.arange(1000, 499, -25, dtype=np.float32)
    t = np.array([-3.0 - (1000 - pp) * 0.06 for pp in p], np.float32).reshape(-1, 1, 1)
    rh = np.where(p[:, None, None] >= 800, 95.0, 30.0).astype(np.float32)           # saturated up to 800 hPa only
    pr = th.build_profile(p, t, rh, np.zeros_like(t), np.full((1, 1), 1000.0, np.float32), np.zeros((1, 1), np.float32), t[0], rh[0])
    top = th.cloud_top_temp(pr["t"], pr["rh"], pr["dz"])
    assert float(top[0, 0]) == pytest.approx(-3.0 - 200 * 0.06, abs=1e-3)
    dry = th.cloud_top_temp(pr["t"], np.full_like(pr["rh"], 20.0), pr["dz"])
    assert np.isnan(dry[0, 0])


# ----------------------------------------------------------------------------------------------------------------------- viewer-side checks (read the JS, no browser)
import re
import shutil
import subprocess
from pathlib import Path

HERE = Path(__file__).parent


def _js():
    return (HERE / "app.js").read_text()


def test_workflow_runs_only_one_build_and_never_cancels_the_deploy():
    import yaml
    wf = yaml.safe_load((HERE / ".github/workflows/update.yml").read_text())
    assert "concurrency" not in wf                                         # a workflow-level group would also cancel the deploy part way
    assert wf["jobs"]["build"]["concurrency"]["cancel-in-progress"] is True
    assert wf["jobs"]["deploy"]["concurrency"]["cancel-in-progress"] is False
    assert wf["jobs"]["build"]["concurrency"]["group"] != wf["jobs"]["deploy"]["concurrency"]["group"]
    cp = [s["run"] for s in wf["jobs"]["build"]["steps"] if "run" in s and "cp " in s["run"]][0]
    for f in ("basemap.json", "basemap.js", "app.js", "index.html", "style.css"):
        assert f in cp                                                      # the deploy ordering bug: a file missing here leaves the page on "Loading"


def test_basemap_box_is_wider_than_the_pan_limits():
    import basemap
    m = re.search(r"setMaxBounds\(\[\[([\d.-]+), ([\d.-]+)\], \[([\d.-]+), ([\d.-]+)\]\]\)", _js())
    lat0, lon0, lat1, lon1 = map(float, m.groups())
    assert basemap.BOX[0] < lon0 and basemap.BOX[1] > lon1 and basemap.BOX[2] < lat0 and basemap.BOX[3] > lat1
    d = json.loads((HERE / "basemap.json").read_text())
    lons = [p[0] for ring in d["land"] for p in ring]
    assert min(lons) < lon0 - 1                                             # data really reaches past the pan limit, so no clipped edge can show


def test_reflectivity_tables_have_the_sampled_cell_counts():
    js = _js()
    def count(name):
        body = re.search(r"const " + name + r" = \[(.*?)\];", js, re.S).group(1)
        return len(re.findall(r"'#[0-9a-f]{6}'", body))
    assert count("REFL_RAIN") == 63
    for t in ("snow", "sleet", "zr"):
        body = re.search(t + r": \[(.*?)\],\n", re.search(r"const REFL_FROZEN30 = \{(.*?)\n\};", js, re.S).group(1) + "\n", re.S).group(1)
        assert len(re.findall(r"'#[0-9a-f]{6}'", body)) == 30
    p = products.BY_KEY["refc"]
    assert (p.vmin, p.vmax, p.clear_below) == (9, 72, 9)                    # 63 one-dBZ cells line up with the legend range


def test_period_products_and_groups_exist():
    js = _js()
    assert "const PERIODS = [1, 3, 6, 12, 24, 48];" in js
    keys = [g[0] for g in products.GROUPS]
    assert "qpfw" in keys and "snoww" in keys
    for k in ("v_snowlik", "v_snowsup"):
        assert f"key: '{k}'" in js


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_snow_likelihood_formula():
    js = _js()
    fn = re.search(r"const ramp01 = .*?\nfunction snowLike\(.*?\n}\n", js, re.S).group(0)
    prog = "const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));" + fn + """
const r=(...a)=>snowLike(...a).map(v=>Math.round(v*10)/10);
console.log(JSON.stringify({
  deep: r(100, 28, 10, 3000, -10, 5),        // snow, cold, deep saturated DGZ, strong lift and fgen: 100
  weak: r(100, 28, 25, 0, 5, 0),             // snow type but warm cloud top, no DGZ saturation or lift: 60
  rain: r(0, 40, 25, 0, 5, 0),               // rain
  mixed: r(50, 33, 14, 3000, -10, 5),        // marginal
  norb: r(NaN, 30, 14, 3000, -10, 5),        // no Bourgouin value, no answer
  nosup: r(100, NaN, NaN, NaN, NaN, NaN)     // no support fields at all: support 0, phase from RB alone
}));
"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out["deep"][0] == 100.0 and out["deep"][1] == 100.0
    assert out["weak"][0] == 60.0 and out["weak"][1] == 0.0
    assert out["rain"][0] < 10                                                # below the first break, so nothing is drawn
    assert 25 <= out["mixed"][0] <= 60
    assert out["norb"][0] is None                                             # NaN comes back from JSON as null
    assert out["nosup"][0] == 60.0
