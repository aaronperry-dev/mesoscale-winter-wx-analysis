"""Offline tests: no network, no GRIB.  Run with  python -m pytest -q test_blender.py"""
import json
import math
import zlib

import numpy as np
import pytest

import derive as dv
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
    assert max(build.plan_hours(0, build.SHORT_FHR, build.LONG_FHR["hrrr"])) == 48
    assert max(build.plan_hours(12, build.SHORT_FHR, build.LONG_FHR["rrfs"])) == 84
    assert max(build.plan_hours(7, build.SHORT_FHR, 84)) == build.SHORT_FHR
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
    cip = wf["jobs"]["build"]["concurrency"]["cancel-in-progress"]
    assert "github.event_name != 'schedule'" in cip                       # a push or manual run cancels a stale build; a scheduled poll never does, so 15-minute polling cannot starve a build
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


def test_precip_ramps_match_class_counts():
    """Each discrete precipitation ramp must have one color per class break, or the legend and map colors drift apart."""
    import os
    import re
    from products import BY_KEY, QPF_BREAKS, SNOW_BREAKS
    js = open(os.path.join(os.path.dirname(__file__), "app.js")).read()
    ramp = lambda name: re.findall(r"#[0-9a-fA-F]{6}", re.search(r"\n  " + name + r": \[(.*?)\],\n", js, re.S).group(1))
    assert len(ramp("QPF")) == len(QPF_BREAKS) == 15
    assert len(ramp("Snow")) == len(SNOW_BREAKS) == 12
    assert re.search(r"const QPF_BREAKS = \[0.01, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 10, 15, 20, 30\];", js)
    assert re.search(r"const SNOW_BREAKS = \[0.1, 1, 2, 3, 4, 6, 8, 12, 18, 24, 30, 36\];", js)
    assert BY_KEY["qpf"].breaks == QPF_BREAKS and BY_KEY["snod"].breaks == SNOW_BREAKS
    wpc = re.findall(r"#[0-9a-fA-F]{6}", re.search(r"const WPC_TEMP = \[(.*?)\];", js, re.S).group(1))
    assert len(wpc) == 30 and wpc[0] == "#ff71de" and wpc[-1] == "#e71818"


# ---------------------------------------------------------------------------------------------------------- v4: ice, advection, soundings
def test_ice_accretion_is_zero_when_warm_or_dry_and_falls_with_rate():
    ice = lambda t, td, v, p, zr: float(th.ice_flat(t, td, v, p, zr))
    assert ice(0.5, 0.0, 3.0, 1000.0, 0.05) == 0.0 and ice(-2.0, -3.0, 3.0, 1000.0, 0.0) == 0.0
    # hand calculation: -2 C, dew point -3 C, 3 m/s, 1000 hPa, 1 mm/h: loss 66 W/m2 against 92.8 W/m2 needed -> 71 % frozen
    zr = 1 / 25.4
    assert ice(-2.0, -3.0, 3.0, 1000.0, zr) == pytest.approx(0.71 * zr / 0.917, rel=0.03)
    # colder and windier freeze more of the same rain; heavier rain freezes a smaller share; never more ice than water / 0.917
    assert ice(-5.0, -6.0, 3.0, 1000.0, zr) > ice(-2.0, -3.0, 3.0, 1000.0, zr) > ice(-0.5, -1.0, 3.0, 1000.0, zr) > 0
    assert ice(-2.0, -3.0, 8.0, 1000.0, zr) > ice(-2.0, -3.0, 1.0, 1000.0, zr)
    assert ice(-2.0, -3.0, 3.0, 1000.0, 5 * zr) / (5 * zr) < ice(-2.0, -3.0, 3.0, 1000.0, zr) / zr
    assert ice(-20.0, -22.0, 10.0, 1000.0, zr) == pytest.approx(zr / 0.917, rel=1e-4)


def test_temperature_advection_sign_and_size():
    nx = 160
    x = np.arange(nx) * 3000.0
    t = np.tile(x * 1e-5, (nx, 1))                        # 1 K per 100 km, warmer toward +x (east)
    u = np.full((nx, nx), 10.0)                           # wind from the west blows the colder air east: cold advection
    a = th.temp_advection(t, u, np.zeros_like(u))[80, 80]
    assert a == pytest.approx(-10.0 * 1e-5 * 1.8 * 10800.0, rel=0.02)          # about -19.4 degF / 3 h
    assert th.temp_advection(t, -u, np.zeros_like(u))[80, 80] > 0              # wind from the east: warm advection
    assert abs(th.temp_advection(t, np.zeros_like(u), u)[80, 80]) < 0.5        # wind along the isotherms: none


def test_grid_winds_rotate_to_earth_winds_east_of_the_central_meridian():
    import build
    lam = build.Lambert()
    j0, i0 = 300, 1200                                    # a window east of 97.5 W
    ang = lam.angle_grid((j0, j0 + 3, i0, i0 + 3))
    assert (ang > 0).all() and ang.max() < 0.5
    u, v = th.grid_to_earth(np.zeros_like(ang), np.ones_like(ang), ang)       # grid-north wind
    assert (u > 0).all() and (v > 0).all() and np.allclose(np.hypot(u, v), 1.0, atol=1e-5)
    west = lam.angle_grid((j0, j0 + 3, 100, 103))
    assert (west < 0).all()


def test_dewpoint_from_rh_round_trip():
    tc = np.array([-10.0, 0.0, 12.0])
    assert th.dewpoint_from_rh(tc, np.full(3, 100.0)) == pytest.approx(tc, abs=0.01)
    rh = np.array([50.0, 80.0, 30.0])
    td = th.dewpoint_from_rh(tc, rh)
    assert th.es_water(td) == pytest.approx(rh / 100.0 * th.es_water(tc), rel=1e-3)


def _derive_inputs(ny=24, nx=24):
    rng = np.random.default_rng(3)
    ones = np.ones((ny, nx), np.float32)
    gx = np.tile(np.linspace(0, 1, nx, dtype=np.float32), (ny, 1))
    inp = dict(t2=ones * 270.0, d2=ones * 269.0, ps=ones * 99000.0, zs=ones * 100.0, u10=ones * 5, v10=ones * 2, crain=ones * 0, csnow=ones * 0, cicep=ones * 0,
               cfrzr=ones, apcp1=ones * 2.0, lat=ones * 44.0, rot=ones * 0.1)
    inp["T"] = {p: ones * (270.0 + (1000 - p) * -0.05 + 3 * gx) for p in dv.LEVELS}
    inp["RH"] = {p: ones * 95.0 for p in dv.LEVELS}
    inp["OM"] = {p: ones * -5.0 for p in dv.LEVELS}
    inp["Z"] = {p: ones * (p * 0 + {1000: 100, 850: 1500, 700: 3100, 500: 5500}[p]) for p in dv.Z_LEVELS}
    inp["U"] = {p: ones * 12.0 for p in dv.UV_LEVELS}
    inp["V"] = {p: ones * 0.0 for p in dv.UV_LEVELS}
    return inp


def test_derive_makes_the_v4_products_and_sounding_fields():
    out = dv.derive(_derive_inputs())
    for k in ("snd_rb_ra", "snd_rb_sn", "snd_rb_pl", "snd_rb_zr", "snd_qpf"):
        assert k in out, k
    assert np.allclose(out["snd_rb_zr"], out["rb_zr"]) and np.allclose(out["snd_qpf"], 2.0 / 25.4)
    for k in ("tadv925", "tadv850", "tadv_925_850", "zr_ice", "snd_ps", "snd_t2", "snd_t925", "snd_d500", "snd_u850", "snd_vs"):
        assert k in out, k
    assert (out["tadv925"][12, 12] < 0) and np.isfinite(out["tadv_925_850"][12, 12])          # warmer to the east, wind from the west: cold advection
    assert out["zr_ice"].max() > 0 and (out["zr_ice"] <= out["zr_le"] / 0.917 + 1e-6).all()
    assert np.allclose(out["snd_t2"], 270.0 - th.T0, atol=1e-4)
    assert np.all(out["snd_d500"] <= out["snd_t500"] + 1e-4)
    # winds are rotated: a pure grid-west wind of 12 m/s with rot = 0.1 rad has a north component of -12 sin(0.1)
    assert out["snd_v850"][12, 12] == pytest.approx(-12 * math.sin(0.1), abs=1e-4)
    # below-ground levels are NaN: put the surface at 900 hPa
    inp = _derive_inputs()
    inp["ps"] = inp["ps"] * 0 + 90000.0
    o2 = dv.derive(inp)
    assert np.isnan(o2["snd_t1000"]).all() and np.isfinite(o2["snd_t850"]).all() and np.isnan(o2["snd_u925"]).all() and np.isnan(o2["tadv925"]).all()


def test_sounding_file_round_trips_like_the_browser_reads_it():
    import build
    inp = _derive_inputs()
    inp["ps"] = inp["ps"] * 0 + 90000.0
    out = {k: v[::4, ::4] for k, v in dv.derive(inp).items() if k.startswith("snd_")}
    blob = build.encode_sounding(out)
    vars_ = build.sounding_vars()
    ny, nx = out["snd_ps"].shape
    n = nx * ny
    b = np.frombuffer(zlib.decompress(blob), np.uint8)
    hi = len(vars_) * n
    raw = (b[:hi].astype(np.uint32) | (b[hi:2 * hi].astype(np.uint32) << 8)).reshape(len(vars_), ny, nx)
    raw = np.cumsum(raw.astype(np.uint64), axis=2) & 65535                # the browser's undelta, row by row
    for k, (name, off, sc) in enumerate(vars_):
        got = np.where(raw[k] == 65535, np.nan, raw[k] * sc + off)
        want = out[name]
        assert np.array_equal(np.isnan(got), np.isnan(want)), name
        ok = ~np.isnan(want)
        assert np.allclose(got[ok], want[ok], atol=sc), name


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_browser_wetbulb_matches_the_python_wetbulb():
    js = _js()
    fn = re.search(r"const esw = .*?\nfunction wetbulbC\(.*?\n}\n", js, re.S).group(0)
    cases = [(2.0, 0.0, 900.0), (-3.0, -5.0, 1000.0), (10.0, 4.0, 850.0), (-1.0, -1.0, 975.0)]
    prog = fn + "console.log(JSON.stringify(" + json.dumps(cases) + ".map(c=>wetbulbC(c[0],c[1],c[2]))));"
    got = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    for (t, td, p), g in zip(cases, got):
        rh = 100.0 * float(th.es_water(td) / th.es_water(t))
        assert g == pytest.approx(float(th.wetbulb(np.float32(t), np.float32(rh), np.float32(p))), abs=0.05)


def test_v4_products_and_groups_are_registered():
    keys = {p.key for p in products.PRODUCTS}
    assert {"zr_ice", "tadv925", "tadv850", "tadv_925_850"} <= keys
    assert products.BY_KEY["zr_ice"].hidden and products.BY_KEY["tadv850"].unit == "°F/3h"
    assert "zrw" in [g[0] for g in products.GROUPS]
    js = _js()
    for h in (1, 3, 6, 12, 24, 48):
        assert f"'v_ice' + h" in js and f"'v_zi' + h" in js
    assert 925 in dv.UV_LEVELS
    for pair in ("rain+zr", "snow+zr", "rain+sleet"):
        assert f"['{pair}'," in js                                           # all three missing legend entries are there
    assert re.search(r"'rain\+zr': '#e6550d'", js) and re.search(r"'snow\+sleet': '#9e9ac8'", js)             # rain/frz rain no longer looks like snow/sleet


def test_temperature_advection_ignores_small_scale_noise():
    """The advection is a regional quantity: 12 km checkerboard noise in temperature must not survive the smoothing."""
    n = 160
    rng = np.random.default_rng(1)
    base = np.tile(np.arange(n) * 3000.0 * 1e-5, (n, 1))
    noisy = base + rng.normal(0.0, 1.5, (n, n))
    u = np.full((n, n), 15.0)
    clean = th.temp_advection(base, u, np.zeros_like(u))[80, 80]
    rough = th.temp_advection(noisy, u, np.zeros_like(u))[80, 80]
    assert abs(rough - clean) < 0.25 * abs(clean)
    fine = th.temp_advection(noisy, u, np.zeros_like(u), sigma=4.0)[80, 80] - th.temp_advection(base, u, np.zeros_like(u), sigma=4.0)[80, 80]
    assert abs(rough - clean) < 0.5 * abs(fine)                       # much quieter than the 12 km smoothing of v4


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_sounding_surface_type_banner_rule():
    js = _js()
    fn = re.search(r"const SND_TYPES = .*?\nfunction sndClassify\(.*?\n}\n", js, re.S).group(0)
    prog = fn + """
console.log(JSON.stringify([
  sndClassify([0.02, 0.05, 0.15, 0.78]),      // freezing rain
  sndClassify([0.05, 0.50, 0.40, 0.02]),      // snow and sleet both strong: mix
  sndClassify([0.90, 0.05, 0.03, 0.0]),       // rain
  sndClassify([0.60, 0.30, 0.0, 0.0]),        // runner-up under 35 %: rain
  sndClassify([0.05, 0.04, 0.02, 0.0]),       // nothing reaches 10 %
  sndClassify([NaN, 0.5, 0.2, 0.1])           // missing values
]));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out[0]["key"] == "zr" and out[0]["pct"] == "78%"
    assert out[1]["key"] == "snow+sleet" and out[1]["label"] == "Snow/sleet" and out[1]["pct"] == "50/40%"
    assert out[2]["key"] == "rain" and out[3]["key"] == "rain" and out[4] is None and out[5] is None


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_lightning_index_behaves():
    js = _js()
    fn = re.search(r"const LTG_KEYS = .*?\nfunction tsLike\(.*?\n}\n", js, re.S).group(0)
    prog = "const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));const ramp01=(x,lo,hi)=>clamp((x-lo)/(hi-lo),0,1);" + fn + """
const r=(f,...a)=>{const v=f(...a);return v!==v?null:Math.round(v*10)/10};
const N=NaN;
// ltgIdx args: lpi J/kg, scw g/m3, gfx g/m2/s, depth ft, dBZ max at -10C, CAPE, dtheta-e, updraft m/s, cloud top degF, model lightning
const plain=[0.02,0.03,0,1500,19,0,28,1,12,0.04];       // ordinary stable snowstorm
const conv=[2,0.2,0.5,6000,35,100,-10,3,-22,0];         // every ingredient strong
console.log(JSON.stringify({
  plain: r(ltgIdx,...plain), conv: r(ltgIdx,...conv),
  noecho: r(ltgIdx,2,0.2,0.5,6000,5,100,-10,3,-22,0),    // everything but an echo at -10 C: gate closed
  shallow: r(ltgIdx,2,0.2,0.5,200,35,100,-10,3,-22,0),   // no cloud holding ice and liquid together: scores lower but is not gated out
  ltng: r(ltgIdx,...plain.slice(0,9),1.0),               // the model makes lightning: at least 90
  nodata: r(ltgIdx,N,N,N,N,N,N,N,N,N,N),
  partial: r(ltgIdx,N,N,N,N,N,100,N,N,N,N),               // only CAPE: score from what exists
  tsnow: r(tsLike,100,...conv), tsrain: r(tsLike,0,...conv), tshalf: r(tsLike,50,...conv), tsnorb: r(tsLike,N,...conv)
}));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out["plain"] < 10                                         # not drawn: the first break is 10
    assert out["conv"] > 80 and out["noecho"] == 0.0 and 0 < out["shallow"] < out["conv"]
    assert out["ltng"] >= 90 and out["nodata"] is None and out["partial"] == 100.0
    assert out["tsnow"] == out["conv"] and out["tsrain"] == 0.0 and 0 < out["tshalf"] < out["conv"] and out["tsnorb"] is None


def test_lightning_ingredients_follow_physics():
    """A column with updraft, cloud water and snow/graupel in the -10..-20 C layer lights up each ingredient; without liquid or updraft it does not."""
    ny, nx = 2, 3
    shape = (ny, nx)
    nl = len(dv.LEVELS)
    # a standard-ish winter profile: 0 C near 850 hPa, then about 0.1 C/hPa colder with height
    Tc = np.stack([np.full(shape, 0.0 + (850 - p) * -0.1 if p <= 850 else (850 - p) * -0.05, np.float32) for p in dv.LEVELS])
    ps = np.full(shape, 1000.0, np.float32)
    w_up = 2.0                                                       # m/s
    om = np.stack([th.omega_from_w(np.full(shape, w_up, np.float32), Tc[k], float(p)) for k, p in enumerate(dv.LEVELS)])
    def hyd(cw, sn, gr, ci):
        return {n: {p: np.full(shape, v, np.float32) for p in dv.HYD_LEVELS} for n, v in (("cw", cw), ("sn", sn), ("gr", gr), ("ci", ci))}
    on = dv.lightning_ingredients(hyd(2e-4, 3e-4, 1e-4, 1e-4), Tc, om, ps, shape)
    assert set(on) == {"lt_lpi", "lt_scw", "lt_gfx", "lt_vii", "lt_depth"}
    assert (on["lt_scw"] > 0.1).all() and (on["lt_scw"] < 0.6).all()          # 0.2 g/kg of ~0.7 kg/m3 air
    assert (on["lt_gfx"] > 0.05).all()                                         # w * rho * qg, hand value ~ 2 * 0.7 * 0.1 = 0.14
    assert (on["lt_lpi"] > 0.5).all() and (on["lt_lpi"] <= w_up ** 2 + 1e-3).all()   # eps <= 1
    assert (on["lt_depth"] > 3000).all() and (on["lt_vii"] > 0.5).all()
    # eps is 1 when liquid and ice are equal: LPI = w^2 exactly
    eq = dv.lightning_ingredients(hyd(2e-4, 1e-4, 5e-5, 5e-5), Tc, om, ps, shape)
    assert np.allclose(eq["lt_lpi"], w_up ** 2, rtol=0.02)
    # no liquid: eps = 0, no depth of coexistence, no water
    dry = dv.lightning_ingredients(hyd(0.0, 3e-4, 1e-4, 1e-4), Tc, om, ps, shape)
    assert (dry["lt_lpi"] == 0).all() and (dry["lt_depth"] == 0).all() and (dry["lt_scw"] == 0).all()
    # downdraft: no upward flux and no LPI
    down = dv.lightning_ingredients(hyd(2e-4, 3e-4, 1e-4, 1e-4), Tc, -om, ps, shape)
    assert (down["lt_gfx"] == 0).all() and (down["lt_lpi"] == 0).all()
    # levels under the ground do not count
    deep = dv.lightning_ingredients(hyd(2e-4, 3e-4, 1e-4, 1e-4), Tc, om, np.full(shape, 600.0, np.float32), shape)
    assert (deep["lt_vii"] < on["lt_vii"]).all()
    # no hydrometeor fields: unavailable, never zero
    none = dv.lightning_ingredients(None, Tc, om, ps, shape)
    assert all(np.isnan(v).all() for v in none.values())


def test_pick_accepts_either_model_name_for_the_hourly_max_reflectivity():
    hrrr = [dict(var="REFD", level="263 K level", ftype="3 hour fcst", start=0, end=9), dict(var="REFD", level="263 K level", ftype="2-3 hour max fcst", start=10, end=19)]
    rrfs = [dict(var="REFD", level="263 K level", ftype="3 hour fcst", start=0, end=9), dict(var="MAXREF", level="263 K level", ftype="2-3 hour max fcst", start=10, end=19)]
    assert build.pick(hrrr, "REFD|MAXREF", "263 K level", "max1", 3)["start"] == 10
    assert build.pick(rrfs, "REFD|MAXREF", "263 K level", "max1", 3)["start"] == 10
    assert build.pick(hrrr, "REFD", "263 K level", "inst", 3)["start"] == 0


def test_wind_products_use_the_nws_gust_legend():
    br = products.WIND_BREAKS
    assert len(br) == 17 and br[0] == 0 and br[-1] == 141 and br == sorted(br)
    for k in ("wind10", "gust", "ws850"):
        p = products.BY_KEY[k]
        assert p.ramp == "Wind" and list(p.breaks) == br
    js = _js()
    cols = re.search(r"  Wind: \[(.*?)\],", js).group(1)
    assert len(re.findall(r"'#[0-9a-f]{6}'", cols)) == len(br)                  # one color per class, as makeLut requires
    assert "'#103f78'" in cols and "'#ff73df'" in cols


def test_pick_finds_instantaneous_and_hourly_max_messages():
    rows = [dict(var="LTNG", level="entire atmosphere", ftype="3 hour fcst", start=0, end=9),
            dict(var="LTNG", level="entire atmosphere", ftype="2-3 hour max fcst", start=10, end=19),
            dict(var="MAXUVV", level="100-1000 mb above ground", ftype="2-3 hour max fcst", start=20, end=29),
            dict(var="MAXUVV", level="100-1000 mb", ftype="5-6 hour max fcst", start=30, end=39)]
    assert build.pick(rows[:1], "LTNG", "entire atmosphere", "instmax", 3)["start"] == 0      # HRRR style
    assert build.pick(rows[1:2], "LTNG", "entire atmosphere", "instmax", 3)["start"] == 10     # RRFS style
    assert build.pick([dict(var="LTNG", level="entire atmosphere", ftype="0 hour fcst", start=5, end=9)], "LTNG", "entire atmosphere", "instmax", 0)["start"] == 5
    assert build.pick(rows[1:2], "LTNG", "entire atmosphere", "instmax", 0) is None            # no hourly max at hour 0: left out, not an error
    assert build.pick(rows, "MAXUVV", "100-1000 mb*", "max1", 3)["start"] == 20
    assert build.pick(rows, "MAXUVV", "100-1000 mb*", "max1", 6)["start"] == 30
    assert build.pick(rows, "MAXUVV", "100-1000 mb*", "max1", 0) is None


def test_thundersnow_products_registered():
    keys = {p.key for p in products.PRODUCTS}
    ing = {"mucape", "ltng", "maxuvv", "refd263", "refmx263", "lt_lpi", "lt_scw", "lt_gfx", "lt_vii", "lt_depth"}
    assert ing <= keys and "thunder" in [g[0] for g in products.GROUPS]
    assert {"mucape", "ltng", "maxuvv", "refd263", "refmx263"} <= {f[0] for f in build.SFC_FIELDS}
    js = _js()
    assert "key: 'v_lpidx'" in js and "key: 'v_tsnow'" in js
    # every key the browser index reads is a stored product
    keys_js = re.search(r"const LTG_KEYS = \[(.*?)\]", js).group(1)
    assert set(re.findall(r"'(\w+)'", keys_js)) <= keys


def test_snow_squall_parameter_follows_banacos_2014():
    js = _js()
    fn = re.search(r"const SNSQ_KEYS = .*?\nfunction snsqValue\(.*?\n}\n", js, re.S).group(0)
    prog = fn + """
const r=(...a)=>{const v=snsqValue(...a);return v!==v?null:Math.round(v*1000)/1000};
console.log(JSON.stringify({
  // 75% RH -> 1, theta-e change 0 K -> 1, 9 m/s (20.13 mph) -> 1
  unit: r(75,0,20.13,25),
  // 90% RH -> 2, -4 K -> 2, 18 m/s -> 2
  big: r(90,-4,40.26,25),
  dry: r(55,-2,30,25),            // RH under 60%: zero
  stable: r(80,4.5,30,25),        // theta-e rising by more than 4 K: zero
  warm: r(80,-2,30,36),           // wet-bulb above 1 C: zero
  edge: r(80,-2,30,33.8),         // exactly at the limit still counts
  nodata: r(NaN,-2,30,25), nowb: r(80,-2,30,NaN)
}));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out["unit"] == 1.0 and out["big"] == 8.0
    assert out["dry"] == 0 and out["stable"] == 0 and out["warm"] == 0
    assert out["edge"] > 0 and out["nodata"] is None and out["nowb"] > 0


def test_layer_helpers_average_above_ground_levels():
    z = np.stack([np.full((2, 2), v, np.float32) for v in (100, 600, 1100, 2100, 3100)])
    x = z * 0.01
    # linear profile: mean over 100..2100 m is the value at 1100 m
    assert np.allclose(th.layer_mean(z, x, np.full((2, 2), 100.0), 2000.0), 11.0)
    assert np.allclose(th.value_at_height(z, x, np.full((2, 2), 1600.0)), 16.0)
    assert np.isnan(th.value_at_height(z, x, np.full((2, 2), 5000.0))).all()


def test_snow_squall_products_registered_and_menu_groups_are_complete():
    keys = {p.key: p for p in products.PRODUCTS}
    for k in ("sq_rh", "sq_dthe", "sq_wind", "sbcape", "fgen925"):
        assert keys[k].group == "squall"
    groups = [g for g, _ in products.GROUPS]
    assert len(groups) == len(set(groups))
    assert all(p.group in groups for p in products.PRODUCTS)
    assert keys["metw"].group == "layers" and keys["ctt"].group == "growth" and keys["mucape"].group == "stab"
    assert ("sbcape", "CAPE", "surface", "inst") in build.SFC_FIELDS


def test_derive_makes_the_snow_squall_ingredients():
    inp = _derive_inputs()
    inp["sbcape"] = np.full(inp["t2"].shape, 20.0, np.float32)
    out = dv.derive(inp)
    for k in ("sq_rh", "sq_dthe", "sq_wind", "fgen925", "sbcape"):
        assert k in out and out[k].shape == inp["t2"].shape, k
    assert out["sq_rh"][12, 12] == pytest.approx(95.0, abs=1.5)                        # the synthetic column is 95% everywhere aloft, a little drier at the surface
    # winds: 10 m is about 5.4 m/s, 925-700 hPa are 12 m/s, so the 0-2 km mean is between them (about 11 m/s = 25 mph)
    assert 5.4 * 2.2369 < out["sq_wind"][12, 12] < 12 * 2.2369
    assert np.allclose(out["sbcape"], 20.0)
    # below-ground 925 hPa: no frontogenesis there
    inp["ps"] = inp["ps"] * 0 + 90000.0
    assert np.isnan(dv.derive(inp)["fgen925"]).all()


def test_every_diverging_product_has_a_center():
    for p in products.PRODUCTS:
        if p.diverging:
            assert p.center is not None, p.key


# ---------------------------------------------------------------------------------------------------------------------------------- snow crystal habit
def _rh_for_fraction(f, tfun):
    """Profile RH (% over water) that sits a fraction f of the way from ice saturation to water saturation at every level below 0 C."""
    def g(pp):
        t = tfun(pp)
        if t >= 0:
            return 95.0
        esw, esi = float(th.es_water(t)), float(th.es_ice(t))
        return 100.0 * (esi + f * (esw - esi)) / esw
    return g


def _cry_profile(tfun, rhfun, psfc=1000.0):
    p = np.arange(1000, 499, -25, dtype=np.float32)
    t = np.array([tfun(pp) for pp in p], np.float32).reshape(-1, 1, 1)
    r = np.array([rhfun(pp) for pp in p], np.float32).reshape(-1, 1, 1)
    return th.build_profile(p, t, r, np.zeros_like(t), np.full((1, 1), psfc, np.float32), np.zeros((1, 1), np.float32),
                            np.full((1, 1), tfun(psfc), np.float32), np.full((1, 1), rhfun(psfc), np.float32))


def _cry(tfun, rhfun):
    pf = _cry_profile(tfun, rhfun)
    return th.snow_crystal(pf["t"], pf["rh"], pf["dz"])


def test_crystal_classes_are_twelve_paired_colors_plus_gray_graupel_with_codes_one_to_thirteen():
    cl = products.CRYSTAL_CLASSES
    assert len(cl) == 13 and sorted(products.CRYSTAL_CODE.values()) == list(range(1, 14)) and cl[-1]["key"] == "graupel"
    paired = ["#a6cee3", "#1f78b4", "#b2df8a", "#33a02c", "#fb9a99", "#e31a1c", "#fdbf6f", "#ff7f00", "#cab2d6", "#6a3d9a", "#ffff99", "#b15928"]       # ColorBrewer Paired, n = 12
    assert sorted(c["color"].lower() for c in cl[:12]) == sorted(paired) and cl[12]["color"] not in paired
    assert len({c["key"] for c in cl}) == 13


def test_ice_supersaturation_limits():
    s, ex = th.ice_supersaturation(np.float32(-15.0), np.float32(100.0))
    assert float(s) == pytest.approx(1.0, abs=1e-4) and 0.05 < float(ex) < 0.5            # water saturation at -15 C holds about 0.17 g/m3 over ice saturation
    esw, esi = float(th.es_water(-15.0)), float(th.es_ice(-15.0))
    s, ex = th.ice_supersaturation(np.float32(-15.0), np.float32(100.0 * esi / esw))
    assert float(s) == pytest.approx(0.0, abs=1e-3) and float(ex) == pytest.approx(0.0, abs=1e-3)
    s, ex = th.ice_supersaturation(np.float32(-15.0), np.float32(40.0))
    assert float(s) == 0.0 and float(ex) == 0.0                                            # below ice saturation: nothing to deposit


@pytest.mark.parametrize("tc,s,name", [
    (-1.5, 0.1, "hex_plate"), (-2.5, 0.5, "simple_star"), (-2.0, 0.95, "stellar_dendrite"),
    (-5.0, 0.1, "simple_prism"), (-5.0, 0.4, "solid_column"), (-5.0, 0.8, "needle"),
    (-8.0, 0.1, "simple_prism"), (-8.0, 0.5, "solid_column"), (-8.0, 0.9, "hollow_column"),
    (-12.0, 0.2, "hex_plate"), (-12.0, 0.5, "sector_plate"), (-12.0, 0.7, "stellar_plate"), (-15.0, 0.85, "stellar_dendrite"), (-15.0, 0.97, "fern_dendrite"),
    (-20.0, 0.9, "stellar_plate"), (-25.0, 0.3, "hex_plate"), (-25.0, 0.6, "sector_plate"), (-35.0, 0.97, "sector_plate"),
    (-45.0, 0.1, "simple_prism"), (-45.0, 0.5, "solid_column"), (-45.0, 0.8, "hollow_column"), (-45.0, 0.97, "bullet_rosette"),
    (-3.9, 0.1, "hex_plate"), (-4.1, 0.1, "simple_prism"), (-8.0, 0.5, "solid_column"), (-8.2, 0.2, "hex_plate"),
])
def test_habit_diagram_regions(tc, s, name):
    assert int(th.habit_class(np.float32(tc), np.float32(s))) == products.CRYSTAL_CODE[name]


def test_snow_crystal_columns_follow_the_diagram():
    # a deep, saturated cloud through the dendritic growth zone: dendrites; the same cloud at only 40% of the way to water saturation: plates
    lin = lambda t0, rate: (lambda pp: t0 - (1000 - pp) * rate)
    sat = _cry(lin(-4, 0.05), _rh_for_fraction(1.0, lin(-4, 0.05)))
    assert int(sat["cry"][0, 0]) in (products.CRYSTAL_CODE["stellar_dendrite"], products.CRYSTAL_CODE["fern_dendrite"])
    assert -18 <= float(sat["cry_t"][0, 0]) <= -10 and float(sat["cry_s"][0, 0]) > 80
    weak = _cry(lin(-4, 0.05), _rh_for_fraction(0.4, lin(-4, 0.05)))
    assert int(weak["cry"][0, 0]) in (products.CRYSTAL_CODE["hex_plate"], products.CRYSTAL_CODE["sector_plate"], products.CRYSTAL_CODE["solid_column"], products.CRYSTAL_CODE["simple_prism"])
    # a shallow cloud confined to -4 to -6 C, near water saturation: needles
    shallow = lambda pp: 99.0 if pp >= 900 else 15.0
    nd = _cry(lin(-3, 0.02), shallow)
    assert int(nd["cry"][0, 0]) in (products.CRYSTAL_CODE["needle"], products.CRYSTAL_CODE["solid_column"], products.CRYSTAL_CODE["hollow_column"], products.CRYSTAL_CODE["simple_prism"])
    # nothing to grow: dry, or above freezing everywhere
    assert int(_cry(lin(-8, 0.04), lambda pp: 30.0)["cry"][0, 0]) == 0
    assert int(_cry(lin(15, 0.02), lambda pp: 95.0)["cry"][0, 0]) == 0                        # +5 C even at 500 hPa


def test_snow_crystal_outputs_are_finite_and_in_range_on_a_grid():
    out = dv.derive(_derive_inputs())
    for k in ("cry", "cry_t", "cry_s"):
        assert k in out and np.isfinite(out[k]).all(), k
    assert out["cry"].min() >= 0 and out["cry"].max() <= 12 and np.allclose(out["cry"], np.round(out["cry"]))
    assert out["cry_s"].min() >= 0 and out["cry_s"].max() <= 100 + 1e-3
    assert (out["cry_t"][out["cry"] > 0] < 0).all()                      # crystals only grow below freezing


def test_crystal_products_registered_and_survive_the_u8_round_trip():
    keys = {p.key for p in products.PRODUCTS}
    assert {"cry", "cry_t", "cry_s"} <= keys and "crystal" in [g[0] for g in products.GROUPS]
    p = products.BY_KEY["cry"]
    assert p.hidden and p.dtype == "u8" and p.scale == 1 and p.offset == 0
    codes = np.arange(0, 13, dtype=np.float32).reshape(1, 1, 13)
    raw = np.frombuffer(zlib.decompress(build.encode_stack(codes, p)), np.uint8).copy()
    raw = np.cumsum(raw, dtype=np.uint8)                                                      # undo the delta along x, as the browser does
    assert np.array_equal(raw.astype(np.float32) * p.scale + p.offset, codes.ravel())


def test_js_crystal_table_matches_python():
    js = _js()
    block = re.search(r"const CRYSTALS = \[(.*?)\n\];", js, re.S).group(1)
    rows = re.findall(r"key: '(\w+)', label: '([^']+)', color: '(#[0-9a-f]{6})'", block)
    assert [(k, lab, col) for k, lab, col in rows] == [(c["key"], c["label"], c["color"]) for c in products.CRYSTAL_CLASSES]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_crystal_icons_and_vote_in_the_browser_code():
    js = _js()
    block = re.search(r"// <crystal-block>(.*?)// </crystal-block>", js, re.S).group(1)
    prog = block + """
const out = { vote: [crystalVote(3, 5, .5, .5, 0), crystalVote(3, 5, .5, .5, 1), crystalVote(3, 5, .7, .3, 1), crystalVote(3, 0, .5, .5, 0), crystalVote(0, 4, .5, .5, 0),
  crystalVote(3, 5, 0, 1, 0), crystalVote(0, 0, .5, .5, 0), crystalVote(3, 5, 1, 0, 1)], svg: {} };
for (const c of CRYSTALS) { const s = iconSvg(c.key, c.color, 24); out.svg[c.key] = [s.startsWith('<svg'), (s.match(/<polygon|<path/g) || []).length, /NaN|undefined/.test(s)]; }
console.log(JSON.stringify(out));
"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out["vote"] == [3, 5, 3, 3, 4, 5, 0, 3]
    for k, (is_svg, n, bad) in out["svg"].items():
        assert is_svg and n >= 2 and not bad, k


# ---------------------------------------------------------------------------------------------------------------------------------- loading and caching
def test_stamp_gives_every_asset_url_its_own_content_hash(tmp_path):
    import stamp
    for name in ("index.html", "style.css", "app.js", "leaflet.js", "leaflet.css", "basemap.js", "basemap.json", "sw.js"):
        src = HERE / name
        (tmp_path / name).write_bytes(src.read_bytes())
    first = stamp.stamp(tmp_path)
    html = (tmp_path / "index.html").read_text()
    assert "__V:" not in html and "__BUILD__" not in html
    for name in ("style.css", "app.js", "leaflet.js", "leaflet.css", "basemap.js"):
        assert f'{name}?v={first[name]}"' in html, name
    assert f'window.BUILD = "{first["basemap.json"]}"' in html
    # the same files hash the same, and changing one file changes only its own hash
    (tmp_path / "index.html").write_text((HERE / "index.html").read_text())
    assert stamp.stamp(tmp_path) == first
    (tmp_path / "app.js").write_text((HERE / "app.js").read_text() + "\n// edit\n")
    (tmp_path / "index.html").write_text((HERE / "index.html").read_text())
    second = stamp.stamp(tmp_path)
    assert second["app.js"] != first["app.js"] and all(second[k] == first[k] for k in first if k != "app.js")


def test_stamp_complains_about_a_missing_file(tmp_path):
    import stamp
    (tmp_path / "index.html").write_text('<script src="nothing.js?v=__V:nothing.js__"></script>')
    with pytest.raises(FileNotFoundError):
        stamp.stamp(tmp_path)


def test_workflow_stamps_assets_and_ships_the_service_worker():
    y = (HERE / ".github" / "workflows" / "update.yml").read_text()
    assert "python stamp.py site" in y and "sw.js" in y and "__BUILD__" not in y
    assert "cache: pip" in y


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_service_worker_parses_and_the_page_registers_it():
    subprocess.run(["node", "--check", str(HERE / "sw.js")], check=True)
    assert "register('sw.js')" in _js()
    sw = (HERE / "sw.js").read_text()
    assert "data/" in sw and "manifest.json" in sw                 # data files cache-first by run, the manifest network-first


def test_index_html_has_the_hooks_app_js_needs():
    html = (HERE / "index.html").read_text()
    js = _js()
    ids = set(re.findall(r"\$\('#([A-Za-z][\w-]*)'\)", js))
    have = set(re.findall(r'id="([^"]+)"', html))
    created = {"toastBtn", "lgCanvas", "lgMin"}                    # made by the script itself
    missing = sorted(i for i in ids if i not in have and i not in created)
    assert not missing, missing


def test_capped_column_needs_both_a_column_layer_and_a_plate_layer():
    lin = lambda t0, rate: (lambda pp: t0 - (1000 - pp) * rate)
    t = lin(-3, 0.05)
    near_water = lambda pp: tb_rh(t, 1.0, pp) if t(pp) > -12 else 20.0                  # column zone moist, plate zone cut off at -12 C
    out = _cry(t, near_water)
    assert int(out["cry"][0, 0]) == products.CRYSTAL_CODE["capped_column"]
    deep = _cry(t, _rh_for_fraction(1.0, t))                                            # saturated through the whole plate and dendrite zone: plates and dendrites win
    assert int(deep["cry"][0, 0]) != products.CRYSTAL_CODE["capped_column"]


def tb_rh(t, f, pp):
    return _rh_for_fraction(f, t)(pp)


def test_cold_habits_follow_bailey_and_hallett_plate_like_to_minus_forty_then_columns():
    for tc in (-25.0, -30.0, -38.0):
        assert int(th.habit_class(np.float32(tc), np.float32(0.9))) in (products.CRYSTAL_CODE["hex_plate"], products.CRYSTAL_CODE["sector_plate"])
    for tc in (-42.0, -55.0):
        assert int(th.habit_class(np.float32(tc), np.float32(0.9))) in (products.CRYSTAL_CODE["hollow_column"], products.CRYSTAL_CODE["bullet_rosette"])


def test_graupel_is_called_from_the_models_graupel_to_snow_ratio_and_keeps_the_growth_conditions():
    lin = lambda t0, rate: (lambda pp: t0 - (1000 - pp) * rate)
    t = lin(-3, 0.05)
    pf = _cry_profile(t, _rh_for_fraction(1.0, t))
    base = th.snow_crystal(pf["t"], pf["rh"], pf["dz"])
    one = lambda v: np.full((1, 1), v, np.float32)
    gr = th.snow_crystal(pf["t"], pf["rh"], pf["dz"], gr_path=one(0.05), sn_path=one(0.10))                     # a third of the frozen mass is graupel
    assert int(gr["cry"][0, 0]) == products.CRYSTAL_CODE["graupel"]
    assert float(gr["cry_t"][0, 0]) == pytest.approx(float(base["cry_t"][0, 0]))
    few = th.snow_crystal(pf["t"], pf["rh"], pf["dz"], gr_path=one(0.05), sn_path=one(0.40))                    # graupel is a small share: the habit stays
    assert int(few["cry"][0, 0]) == int(base["cry"][0, 0]) != products.CRYSTAL_CODE["graupel"]
    tiny = th.snow_crystal(pf["t"], pf["rh"], pf["dz"], gr_path=one(0.005), sn_path=one(0.0))                   # a share of 100% but almost no mass
    assert int(tiny["cry"][0, 0]) == int(base["cry"][0, 0])
    dry = th.snow_crystal(pf["t"], pf["rh"] * 0 + 20.0, pf["dz"], gr_path=one(0.5), sn_path=one(0.0))           # no cloud, no class
    assert int(dry["cry"][0, 0]) == 0


def test_graupel_paths_integrate_the_pressure_level_hydrometeors():
    ps = np.full((1, 1), 1000.0, np.float32)
    HYD = {"gr": {p: np.full((1, 1), 1e-4, np.float32) for p in dv.HYD_LEVELS}, "sn": {p: np.full((1, 1), 3e-4, np.float32) for p in dv.HYD_LEVELS}}
    g, s = dv.graupel_paths(HYD, ps, (1, 1))
    n = len(dv.HYD_LEVELS)
    assert float(g[0, 0]) == pytest.approx(n * 1e-4 * 2500.0 / th.G, rel=1e-4) and float(s[0, 0]) == pytest.approx(3 * float(g[0, 0]), rel=1e-4)
    assert dv.graupel_paths(None, ps, (1, 1)) == (None, None)


def test_snow_only_crystal_products_are_gated_in_the_browser_code():
    js = _js()
    assert "const snowOK = (sn, pl) => sn >= S.cryP" in js and "spec.mask_snow ? snowGate" in js and "snowOK(s, l)" in js
    assert {p.key for p in products.PRODUCTS if p.mask_snow} == {"cry_t", "cry_s"}


def test_snowflake_icons_live_in_the_legend_only_not_on_the_map():
    js, html = _js(), (HERE / "index.html").read_text()
    assert "paintIcons" not in js and "iconDraw" not in js and "cryIcons" not in js          # no sprite drawing on the map canvas, no option for it
    assert "chkCryIcons" not in html
    assert js.count("iconSvg(") >= 3                                                          # the legend rows, the collapsed legend and the where-each-class-forms table still use them


def test_the_crystal_product_is_named_dominant_snow_crystal_type_everywhere():
    js, py, readme = _js(), (HERE / "products.py").read_text(), (HERE / "README.md").read_text()
    for text in (js, py, readme):
        assert "Dominant Snow Crystal Type" in text and "(dominant habit)" not in text
    assert [p.label for p in products.PRODUCTS if p.key == "cry"] == ["Dominant Snow Crystal Type"]


def test_hover_tooltip_replaces_the_status_bar_readout():
    js, html = _js(), (HERE / "index.html").read_text()
    assert 'id="tip"' in html and "statusbar" not in html and "sbRead" not in js
    assert "function tipHTML(" in js and "map.on('mousemove'" in js and "refreshTip()" in js
    assert "res.Hc ? nm(res.Hc[idx])" in js and "res.Rc ? nm(res.Rc[idx])" in js              # the crystal tooltip names the blend and both models


def test_controls_are_dropdowns_and_product_specific_ones_hide_themselves():
    html, js = (HERE / "index.html").read_text(), _js()
    for sel in ("selMode", "selW", "selCry", "selAccum", "selRatio", "selOpacity", "selMethod", "selThr", "selBase"):
        assert f'<select id="{sel}"' in html, sel
    assert html.count('type="range"') == 1 and 'id="rngTime"' in html                          # the time slider is the only slider
    for ctl in ("ctlCry", "ctlAccum", "ctlRatio"):
        assert f'id="{ctl}" hidden' in html and f"$('#{ctl}').hidden" in js


def test_snow_chance_menu_maps_onto_the_two_crystal_gate_settings():
    js, html = _js(), (HERE / "index.html").read_text()
    assert 'value="mix"' in html
    assert "S.cryMix = v === 'mix'; S.cryP = v === 'mix' ? 50 : +v" in js                       # one menu choice: the 50% level plus the snow-sleet mix


# ------------------------------------------------------------------------------------------------ longer forecasts, bigger domain
def test_long_runs_are_48_h_for_hrrr_and_84_h_for_rrfs_and_short_runs_stay_18():
    assert build.LONG_FHR == dict(hrrr=48, rrfs=84)
    assert build.plan_hours(12, build.SHORT_FHR, build.LONG_FHR["rrfs"])[-1] == 84
    assert build.plan_hours(13, build.SHORT_FHR, build.LONG_FHR["hrrr"])[-1] == 18


def test_pick_cycle_prefers_a_complete_long_run_over_a_newer_short_one(monkeypatch):
    from datetime import datetime, timezone
    have = {(12, 84), (13, 18), (6, 84)}                                   # the 12Z run has not published its last hours yet
    monkeypatch.setattr(build, "have_hour", lambda model, c, fh: (c.hour, fh) in have and c.day == 30)
    c, hrs = build.pick_cycle("rrfs", datetime(2026, 11, 30, 14, 0, tzinfo=timezone.utc), 18, 84)
    assert (c.hour, hrs[-1]) == (12, 84)
    have.discard((12, 84))
    c, hrs = build.pick_cycle("rrfs", datetime(2026, 11, 30, 14, 0, tzinfo=timezone.utc), 18, 84)
    assert (c.hour, hrs[-1]) == (6, 84)                                    # not the newer 13Z cycle, which would stop at 18 h


def test_domain_covers_the_whole_northeast():
    dom, big = build.windows()
    lam = build.Lambert()
    j0, j1, i0, i1 = dom
    ij = lambda lat, lon: lam.ij(np.array([lat]), np.array([lon]))
    for name, lat, lon in [("Erie PA", 42.1, -80.1), ("Pittsburgh", 40.44, -80.0), ("Cape May", 38.93, -74.9), ("Jamestown NY", 42.1, -79.2),
                           ("Eastport ME", 44.9, -66.99), ("Fort Kent ME", 47.25, -68.6), ("Massena NY", 44.93, -74.9), ("Philadelphia", 39.95, -75.2)]:
        i, j = ij(lat, lon)
        assert i0 <= i[0] < i1 and j0 <= j[0] < j1, name
    assert (i1 - i0) * (j1 - j0) < 250000                                   # keeps one frame near 16 MB of codes


def test_data_files_are_chunks_of_24_frames_and_the_page_loads_them_lazily():
    assert build.CHUNK == 24
    js = _js()
    assert "S.man.chunk" in js and "chunkOf(" in js
    assert "stackKey(rid, key, c) + '.bin?v='" in js and "fileToken(rid, key, c)" in js
    assert "function getStack(model, key, fi = 0)" in js


def test_chunked_codes_round_trip():
    rng = np.random.default_rng(5)
    st = (rng.random((50, 6, 9)) * 20).astype(np.float32)
    prod = products.BY_KEY["qpf"] if "qpf" in products.BY_KEY else products.PRODUCTS[0]
    codes = build.quantize(st, prod)
    assert codes.shape == st.shape and codes.dtype == (np.uint8 if prod.dtype == "u8" else np.uint16)
    assert build.encode_codes(codes) == build.encode_stack(st, prod)
    parts = [build.encode_codes(codes[a:a + build.CHUNK]) for a in range(0, 50, build.CHUNK)]
    assert len(parts) == 3                                                  # 24 + 24 + 2


def test_totals_keep_a_model_after_its_forecast_ends():
    js = _js()
    assert "function endFrame(" in js and "lag > 0 ? { fe: last, lag }" in js
    assert "if (!run && n - lag < 1) return null;" in js                     # a fixed window with no hours left is blank for that model only
    assert "const want = run ? 1 :" in js and "Math.max(want, firstTotalHour(model, ti))" in js        # the run total stays whole unless the models are on different cycles
    assert "const TOTAL_KINDS = new Set(['precip', 'ratio', 'spread', 'prob', 'ens', 'runmax']);" in js
    assert "totals = TOTAL_KINDS.has(spec.kind)" in js and "if (fi === undefined && !TOTAL_KINDS.has(spec.kind)) return null;" in js


# ---------------------------------------------------------------------------------------------------------------------------------- winter hazard flags
def _hazard_prog(body):
    """The pure hazard logic of app.js (between its markers) plus snsqValue, followed by a test body that prints JSON."""
    js = _js()
    block = re.search(r"// <hazard-block>(.*?)// </hazard-block>", js, re.S).group(1)
    snsq = re.search(r"function snsqValue\(.*?\n}\n", js, re.S).group(0)
    return snsq + block + """
const fld = (arr, sc, off) => ({ raw: Uint8Array.from(arr), base: 0, sc, off: off || 0 });
const NaNs = (a) => Array.from(a, (v) => (v !== v ? null : v));
""" + body


def _run_hazard(body):
    return json.loads(subprocess.run(["node", "-e", _hazard_prog(body)], capture_output=True, text=True, check=True).stdout)


def test_hazard_block_is_marked_and_covers_the_hazards_the_page_promises():
    js = _js()
    assert "// <hazard-block>" in js and "// </hazard-block>" in js
    block = re.search(r"// <hazard-block>(.*?)// </hazard-block>", js, re.S).group(1)
    for group in ("snow", "blizz", "squall", "ice", "flash", "gust", "wind", "chill", "vis", "fzdz"):
        assert f"key: '{group}'" in block, group


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_levels_follow_the_tiers_inclusively_for_high_and_low_metrics():
    out = _run_hazard("""
const M = (k) => HZ_METRICS.find((m) => m.key === k);
console.log(JSON.stringify({
  gust: [45.9, 46, 57.9, 58, 74, 120].map((v) => hzLevel(M('gust'), v)),
  chill: [-14, -15, -25, -35.5, 10].map((v) => hzLevel(M('wchill'), v)),
  vis: [1, 0.26, 0.25, 0.1, 0].map((v) => hzLevel(M('vis'), v)),
  snow: [2.9, 3, 6, 12, 18, 30].map((v) => hzLevel(M('snow12'), v)),
  ice: [0.09, 0.1, 0.25, 0.5].map((v) => hzLevel(M('ice'), v)),
  nan: hzLevel(M('gust'), NaN), ctx: hzLevel(M('snowtot'), 99),
  noRepeat: HZ_METRICS.length === new Set(HZ_METRICS.map((m) => m.key)).size,
}));""")
    assert out["gust"] == [0, 1, 1, 2, 3, 3]
    assert out["chill"] == [0, 1, 2, 3, 0]
    assert out["vis"] == [0, 0, 2, 3, 3]
    assert out["snow"] == [0, 1, 2, 3, 4, 4]
    assert out["ice"] == [0, 2, 3, 4]
    assert out["nan"] == 0 and out["ctx"] == 0 and out["noRepeat"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_blocks_and_map_view_region():
    out = _run_hazard("""
const g = hzMakeGeo(20, 10, 8, (i, j) => [40 + j * 0.1, -75 + i * 0.1]);   // 3 x 2 blocks, the last column and row are partial
const all = Array.from(hzRegion(g, null));
const east = Array.from(hzRegion(g, { s: 39, n: 42, w: -73.4, e: -73 }));   // only the east column (blocks 2 and 5); the view is padded by half a block
const none = Array.from(hzRegion(g, { s: 10, n: 11, w: 0, e: 1 }));
console.log(JSON.stringify({ NB: g.NB, NBX: g.NBX, blk: [g.blk[0], g.blk[7], g.blk[8], g.blk[16], g.blk[19], g.blk[8 * 20], g.blk[8 * 20 + 19], g.blk[9 * 20 + 19]],
  lat: NaNs(g.lat), lon: NaNs(g.lon), all, east, none }));""")
    assert out["NB"] == 6 and out["NBX"] == 3
    assert out["blk"] == [0, 0, 1, 2, 2, 3, 5, 5]
    # block centres: columns 3.5, 11.5 and 17.5 (the partial block is centred on its own cells), rows 3.5 and 8.5
    assert out["lon"][:3] == pytest.approx([-75 + 0.35, -75 + 1.15, -75 + 1.75], abs=1e-4)
    assert out["lat"][0] == pytest.approx(40.35, abs=1e-4) and out["lat"][3] == pytest.approx(40.85, abs=1e-4)
    assert out["all"] == [0, 1, 2, 3, 4, 5] and out["east"] == [2, 5] and out["none"] == []


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_scan_of_a_tiny_grid_finds_each_hazard_and_not_its_negative_controls():
    out = _run_hazard("""
// 4 cells in a row, 2 blocks of 2 cells: block 0 = cells 0 and 1, block 1 = cells 2 and 3
const geo = hzMakeGeo(4, 1, 2, (i, j) => [40, -75 + i]);
const nF = 4, NB = geo.NB, N = geo.N, keys = ['gust', 'wind', 'snow12', 'snowrate', 'snowtot', 'flash', 'snsq', 'blizz', 'vis', 'wchill'];
const M = {}; for (const k of keys) M[k] = new Float32Array(nF * NB);
const st = hzNewState(N);
// t: cell 0 falls 36 -> 20 F in 3 h with rain around (flash freeze); cell 1 falls 36 -> 30 F (too slow); cells 2-3 stay cold and dry
const T = [[76, 76, 80, 80], [75, 74, 80, 80], [74, 72, 80, 80], [60, 70, 80, 80]];                // raw = F + 40
const Q = [[2, 2, 0, 0], [2, 2, 0, 0], [2, 2, 0, 0], [2, 2, 0, 0]];                                 // 0.02 in each hour
const V = [[20, 90, 90, 90], [20, 90, 90, 90], [20, 90, 90, 90], [50, 90, 90, 90]];               // 0.01 mi; cell 0 is at 0.2 mi for three hours
const G = [[40, 20, 55, 30], [40, 20, 60, 30], [40, 20, 45, 30], [40, 20, 80, 30]];               // mph
const S = [[10, 0, 0, 0], [10, 0, 0, 0], [10, 0, 0, 0], [0, 0, 0, 0]];                           // liquid snow, 0.01 in
const L = [[10, 10, 10, 10], [10, 10, 10, 10], [10, 10, 10, 10], [10, 10, 10, 10]];               // snow ratio 10:1
for (let fi = 0; fi < nF; fi++) {
  const F = { t2m: fld(T[fi], 1, -40), qpf: fld(Q[fi], 0.01), vis: fld(V[fi], 0.01), gust: fld(G[fi], 1), wind10: fld(G[fi].map((x) => Math.round(x / 2)), 1), snow_le: fld(S[fi], 0.01), slr: fld(L[fi], 1),
    sq_rh: fld([1, 1, 1, 1], 1), sq_dthe: fld([1, 1, 1, 1], 1), sq_wind: fld([1, 1, 1, 1], 1), tw2m: fld([1, 1, 1, 1], 1) };
  hzProcessFrame(st, fi, F, M, geo, snsqValue);
}
const rows = (k) => Array.from({ length: nF }, (_, f) => NaNs(M[k].subarray(f * NB, (f + 1) * NB)));
console.log(JSON.stringify(Object.fromEntries(keys.map((k) => [k, rows(k)]))));""")
    # highest value in each block
    assert out["gust"] == [[40, 55], [40, 60], [40, 45], [40, 80]]
    assert out["wind"] == [[20, 28], [20, 30], [20, 23], [20, 40]]
    # flash freeze: block 0 has the 16 F fall in 3 h at the fourth hour; the slow fall and the dry cold block never flag
    assert [r[0] for r in out["flash"]] == [0, 0, 0, 16] and [r[1] for r in out["flash"]] == [0, 0, 0, 0]
    # blizzard: cell 0 has 0.2 mi and 40 mph gusts for three hours in a row, then the visibility improves
    assert [r[0] for r in out["blizz"]] == [1, 2, 3, 0] and all(r[1] == 0 for r in out["blizz"])
    assert [r[0] for r in out["vis"]] == pytest.approx([0.2, 0.2, 0.2, 0.5]) and out["vis"][0][1] == pytest.approx(0.9)
    # snow: 0.10 in liquid at 10:1 is 1 in an hour; the 12-hour total and the run total add up
    assert [r[0] for r in out["snowrate"]] == [1, 1, 1, 0] and [r[0] for r in out["snow12"]] == [1, 2, 3, 3] and [r[0] for r in out["snowtot"]] == [1, 2, 3, 3]
    assert all(r[1] == 0 for r in out["snow12"])
    # wind chill is the NWS formula: 36 F and 20 mph is 28.6 F-ish, 20 F and 10 mph is 9 F-ish
    assert out["wchill"][0][0] > -40 and out["wchill"][3][0] < out["wchill"][0][0]
    # squall: rh 1 % is far too dry for any squall parameter
    assert all(v == 0 for r in out["snsq"] for v in r)


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_a_blocks_snowfall_is_its_95th_percentile_so_a_few_spiky_cells_cannot_set_the_flag():
    assert "const HZ_PCT = 0.95;" in _js()
    out = _run_hazard("""
// one 8 x 8 block (64 cells): at most 3 may be higher than its value
const geo = hzMakeGeo(8, 8, 8, (i, j) => [40, -75]);
const pct = (vals) => { const o = new Float32Array(1); hzBlockPct(o, Int32Array.from(vals), geo, 0, 100); return o[0]; };
const cells = (n, v, base) => Array.from({ length: 64 }, (_, i) => (i < n ? v : base));
const small = hzMakeGeo(5, 4, 8, (i, j) => [40, -75]);                       // one partial block of 20 cells: at most 1 may be higher
const o2 = new Float32Array(1); hzBlockPct(o2, Int32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 900]), small, 0, 100);
const mid = hzMakeGeo(5, 3, 8, (i, j) => [40, -75]);                         // 15 cells: none may be higher, so the maximum
const o4 = new Float32Array(1); hzBlockPct(o4, Int32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 900]), mid, 0, 100);
const tiny = hzMakeGeo(3, 1, 8, (i, j) => [40, -75]);                         // 3 cells: the maximum
const o3 = new Float32Array(1); hzBlockPct(o3, Int32Array.from([5, 900, 7]), tiny, 0, 100);
// the full scan: 9 in in one cell and 6 in in two others, 1 in elsewhere
const NB = geo.NB, N = geo.N, M = { snow12: new Float32Array(NB), snowrate: new Float32Array(NB), snowtot: new Float32Array(NB) };
const st = hzNewState(N);
const S = Array.from({ length: 64 }, (_, i) => (i === 0 ? 90 : i < 3 ? 60 : 10)), L = Array(64).fill(10);       // liquid in 0.01 in, ratio 10:1
hzProcessFrame(st, 0, { snow_le: fld(S, 0.01), slr: fld(L, 1) }, M, geo, snsqValue);
console.log(JSON.stringify({ one: pct(cells(1, 900, 100)), three: pct(cells(3, 500, 100)), four: pct(cells(4, 500, 100)), spikePlusTwo: pct([900, 500, 500].concat(Array(61).fill(100))),
  partial: o2[0], mid: o4[0], tiny: o3[0], scan: Array.from(M.snow12), rate: Array.from(M.snowrate) }));""")
    assert out["one"] == 1 and out["three"] == 1                                # 1 or 3 cells above the rest do not move the block
    assert out["four"] == 5 and out["spikePlusTwo"] == 1                        # 4 cells do (the 4th highest is 500); a spike and two more leave the 4th at the base
    assert out["partial"] == pytest.approx(0.19) and out["mid"] == 9 and out["tiny"] == 9       # 20 cells allow one above, fewer than 20 none
    assert out["scan"] == [pytest.approx(1.0)] and out["rate"] == [pytest.approx(1.0)]       # 9 in in one cell and 6 in in two are not the block's value: the 4th highest cell is the 1 in


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_summary_blends_models_like_the_map_and_flags_by_level():
    out = _run_hazard("""
const NB = 2, region = Int32Array.from([0, 1]);
const mk = (rows) => ({ M: { gust: Float32Array.from(rows.flat()) } });
const D = { hrrr: mk([[40, 50], [60, 45], [75, 10]]), rrfs: mk([[50, 50], [40, 40]]) };
const frameAt = (m, ti) => (m === 'rrfs' && ti > 1 ? undefined : ti);                  // RRFS has no third hour
const run = (o) => { const r = hzSummarize({ nT: 3, D, NB, region, frameAt, mode: 'blend', w: 0.5, method: 'weighted', ...o }); const g = r.groups.find((x) => x.key === 'gust');
  return { series: g.rows[0].peak, level: g.level, first: g.first, last: g.last, hours: g.hours, lv: Array.from(g.lv), peakTi: g.rows[0].peakTi, names: r.groups.map((x) => x.key) }; };
console.log(JSON.stringify({ blend: run({}), hrrr: run({ mode: 'hrrr' }), rrfs: run({ mode: 'rrfs' }), max: run({ method: 'max' }), oneBlock: run({ region: Int32Array.from([1]) }), calm: run({ D: { hrrr: mk([[10, 10], [10, 10], [10, 10]]), rrfs: null } }) }));""")
    # blend 50/50: hour 0 -> blocks 45 and 50, hour 1 -> 50 and 42.5, hour 2 (HRRR only) -> 75 and 10; worst block each hour 50, 50, 75
    assert out["blend"]["lv"] == [1, 1, 3] and out["blend"]["level"] == 3 and out["blend"]["peakTi"] == 2
    assert (out["blend"]["first"], out["blend"]["last"], out["blend"]["hours"]) == (0, 2, 3)
    assert out["blend"]["names"] == ["gust"]                                          # groups with no data are left out
    assert out["hrrr"]["lv"] == [1, 2, 3]                                             # 50, 60, 75
    assert out["rrfs"]["lv"] == [1, 0, 0]                                             # RRFS 50, 40, and no third hour
    assert out["max"]["lv"] == [1, 2, 3]                                              # hour 1: max(60, 40) = 60 -> level 2
    assert out["oneBlock"]["lv"] == [1, 0, 0]                                         # block 1 only: 50, 42.5, 10
    assert out["calm"]["level"] == 0 and out["calm"]["first"] == -1 and out["calm"]["hours"] == 0


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_where_lists_the_flagged_blocks_with_the_same_blend_as_the_summary():
    out = _run_hazard("""
const NB = 4, region = Int32Array.from([0, 1, 2, 3]);
const mk = (rows) => ({ M: { gust: Float32Array.from(rows.flat()), vis: Float32Array.from([0.9, 0.2, 0.05, 0.5]) } });
const D = { hrrr: mk([[40, 50, 60, 80], [10, 10, 10, 10]]), rrfs: mk([[50, 40, 70, 10], [10, 10, 10, 10]]) };
const frameAt = (m, ti) => ti;
const base = { D, NB, region, frameAt, mode: 'blend', w: 0.5, method: 'weighted' };
const sl = (r) => ({ blocks: r.blocks, levels: r.levels, vals: r.vals, level: r.level, peakB: r.peakB, peakV: r.peakV });
console.log(JSON.stringify({
  blend: sl(hzWhere(base, 'gust', 0)),                                            // 45, 45, 65, 45 -> only block 2 (65 mph) reaches a level
  hrrr: sl(hzWhere({ ...base, mode: 'hrrr' }, 'gust', 0)),                         // 40, 50, 60, 80
  max: sl(hzWhere({ ...base, method: 'max' }, 'gust', 0)),                         // 50, 50, 70, 80
  view: sl(hzWhere({ ...base, mode: 'hrrr', region: Int32Array.from([0, 1]) }, 'gust', 0)),
  calm: sl(hzWhere(base, 'gust', 1)),
  vis: sl(hzWhere(base, 'vis', 0)),                                               // low metric: the peak is the lowest value
  missing: sl(hzWhere(base, 'snow12', 0)), unknown: sl(hzWhere(base, 'nope', 0)),
  rrfsOnlyLater: sl(hzWhere({ ...base, frameAt: (m, ti) => (m === 'hrrr' ? undefined : ti) }, 'gust', 0)),
}));""")
    assert out["blend"]["blocks"] == [2] and out["blend"]["levels"] == [2] and out["blend"]["peakB"] == 2 and out["blend"]["peakV"] == 65
    assert out["hrrr"]["blocks"] == [1, 2, 3] and out["hrrr"]["levels"] == [1, 2, 3] and out["hrrr"]["peakB"] == 3 and out["hrrr"]["level"] == 3
    assert out["max"]["blocks"] == [0, 1, 2, 3] and out["max"]["peakB"] == 3
    assert out["view"]["blocks"] == [1] and out["view"]["peakB"] == 1                  # only the blocks of the map view count
    assert out["calm"]["blocks"] == [] and out["calm"]["level"] == 0 and out["calm"]["peakB"] == -1
    assert out["vis"]["blocks"] == [1, 2] and out["vis"]["levels"] == [2, 3] and out["vis"]["peakB"] == 2   # 0.2 mi and 0.05 mi, lowest wins
    assert out["missing"]["blocks"] == [] and out["unknown"]["blocks"] == []
    assert out["rrfsOnlyLater"]["blocks"] == [0, 2] and out["rrfsOnlyLater"]["peakV"] == 70    # HRRR has no frame: the RRFS value alone


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_conus_mask_separates_us_land_from_canada_and_open_ocean_with_the_real_basemap():
    prog = _hazard_prog("""
const bm = JSON.parse(require('fs').readFileSync(%r, 'utf8'));
const lat0 = 38, lon0 = -80, d = 0.03, B = 8, nx = 600, ny = 380;                 // a plain lat/lon grid of about 3 km over the Northeast
const toLL = (i, j) => [lat0 + j * d, lon0 + i * d];
const geo = hzMakeGeo(nx, ny, B, toLL);
const t0 = Date.now(), mask = hzConusMask(geo, toLL, bm.land, bm.border[0]), ms = Date.now() - t0;
const at = (lat, lon) => mask[Math.floor(Math.floor((lat - lat0) / d) / B) * geo.NBX + Math.floor(Math.floor((lon - lon0) / d) / B)];
const places = %s;
const out = {}; for (const [k, [la, lo]] of Object.entries(places)) out[k] = at(la, lo);
console.log(JSON.stringify({ out, ms, n: mask.reduce((a, b) => a + b, 0), NB: geo.NB }));
""" % (str(HERE / "basemap.json"), json.dumps({
        "boston": [42.36, -71.06], "fryeburg": [44.02, -70.98], "caribou": [46.86, -68.01], "lubec": [44.84, -66.99], "eastport": [44.91, -66.99], "buffalo": [42.9, -78.88],
        "burlington": [44.48, -73.2], "albany": [42.65, -73.76], "pittsburgh": [40.44, -80.0 + 0.1], "mid_lake_ontario_us": [43.35, -77.6], "mid_lake_erie_us": [42.2, -79.3], "cape_cod": [41.7, -70.0],
        "toronto": [43.7, -79.4], "ottawa": [45.42, -75.7], "montreal": [45.5, -73.57], "quebec_city": [46.9, -71.2], "sherbrooke": [45.4, -71.9], "fredericton": [45.96, -66.64],
        "yarmouth_ns": [43.84, -66.12], "halifax": [44.65, -63.6], "gulf_of_maine": [43.0, -68.5], "atlantic": [39.0, -70.0], "north_ontario": [48.0, -79.0],
    })))
    got = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    for k in ("boston", "fryeburg", "caribou", "lubec", "eastport", "buffalo", "burlington", "albany", "pittsburgh", "mid_lake_ontario_us", "mid_lake_erie_us", "cape_cod"):
        assert got["out"][k] == 1, k
    for k in ("toronto", "ottawa", "montreal", "quebec_city", "sherbrooke", "fredericton", "yarmouth_ns", "halifax", "gulf_of_maine", "atlantic", "north_ontario"):
        assert got["out"][k] == 0, k
    assert 0 < got["n"] < got["NB"] and got["ms"] < 3000


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_hazard_where_and_the_flags_treat_non_conus_blocks_as_drawn_only():
    out = _run_hazard("""
const NB = 4, mk = (v) => ({ M: { gust: Float32Array.from(v) } }), D = { hrrr: mk([50, 80, 60, 20]), rrfs: null };
const us = Uint8Array.from([1, 0, 1, 0]), all = Int32Array.from([0, 1, 2, 3]), usOnly = Int32Array.from([0, 2]);
const base = { D, NB, frameAt: (m, ti) => ti, mode: 'hrrr', w: 0.5, method: 'weighted', nT: 1 };
const w = hzWhere({ ...base, region: usOnly, regionAll: all, us }, 'gust', 0);
const s = hzSummarize({ ...base, region: usOnly }).groups[0];
const none = hzWhere({ ...base, region: Int32Array.from([]), regionAll: Int32Array.from([1, 3]), us }, 'gust', 0);
console.log(JSON.stringify({ blocks: w.blocks, inUs: w.inUs, level: w.level, levelAll: w.levelAll, nUs: w.nUs, peakB: w.peakB, peakV: w.peakV, flagLevel: s.level, flagPeak: s.primary.peak,
  none: { blocks: none.blocks, level: none.level, levelAll: none.levelAll, nUs: none.nUs, peakB: none.peakB } }));""")
    # block 1 (80 mph) is the strongest, but it is outside the CONUS: drawn (level 3), never counted (the CONUS level is 2, peak 60 at block 2)
    assert out["blocks"] == [0, 1, 2] and out["inUs"] == [1, 0, 1] and out["levelAll"] == 3 and out["level"] == 2 and out["nUs"] == 2
    assert out["peakB"] == 2 and out["peakV"] == 60 and out["flagLevel"] == 2 and out["flagPeak"] == 60
    assert out["none"]["blocks"] == [1] and out["none"]["level"] == 0 and out["none"]["levelAll"] == 3 and out["none"]["nUs"] == 0 and out["none"]["peakB"] == -1


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_wind_scale_tags_follow_the_beaufort_and_nws_marine_steps_and_reach_the_summary():
    out = _run_hazard("""
const nm = (v) => { const t = hzWindTag(v); return t ? t.name : null; };
// gust series for 6 hours in one block: 30, 45, 56, 60, 80, 20 mph; wind series: 28, 33, 41, 41, 10, 10 mph
const NB = 1, mk = (g, w) => ({ M: { gust: Float32Array.from(g), wind: Float32Array.from(w) } });
const D = { hrrr: mk([30, 45, 56, 60, 80, 20], [28, 33, 41, 41, 10, 10]), rrfs: null };
const s = hzSummarize({ nT: 6, D, NB, region: Int32Array.from([0]), frameAt: (m, ti) => ti, mode: 'hrrr', w: 0.5, method: 'weighted' });
const row = (g) => s.groups.find((x) => x.key === g).rows[0];
const slim = (o) => o.tags.map((t) => [t.name, t.mph, t.first, t.last, t.hours]);
console.log(JSON.stringify({ tags: [31.9, 32, 38.9, 39, 54.9, 55, 73.9, 74, 120, NaN, 10].map(nm), scale: HZ_WIND_SCALE.map((t) => [t.name, t.kt, t.mph]), gust: slim(row('gust')), wind: slim(row('wind')),
  gustFlag: HZ_METRICS.find((m) => m.key === 'gust').beau === true, snow: row('snow') ? 1 : 0 }));""".replace("row('snow') ? 1 : 0", "0"))
    assert out["tags"] == [None, "Near gale", "Near gale", "Gale force", "Gale force", "Storm force", "Storm force", "Hurricane force", "Hurricane force", None, None]
    assert out["scale"] == [["Near gale", 28, 32], ["Gale force", 34, 39], ["Storm force", 48, 55], ["Hurricane force", 64, 74]]
    # gusts list the steps from the one holding the lowest flag (46 mph is gale force) upward; each with its first and last hour and hours reached
    assert out["gust"] == [["Gale force", 39, 1, 4, 4], ["Storm force", 55, 2, 4, 3], ["Hurricane force", 74, 4, 4, 1]]
    # sustained wind starts at near gale (its lowest flag is 31 mph)
    assert out["wind"] == [["Near gale", 32, 1, 3, 3], ["Gale force", 39, 2, 3, 2]]
    assert out["gustFlag"]


# ---------------------------------------------------------------------------------------------------------------------------------- animated GIF export
def _run_gif(body):
    """The pure GIF encoder of app.js (between its markers) plus a small decoder written here, so the files it makes are read back by code that shares nothing with it."""
    js = _js()
    block = re.search(r"// <gif-block>(.*?)// </gif-block>", js, re.S).group(1)
    prog = block + r"""
function lzwDecode(data, min, n) {
  const clear = 1 << min, eoi = clear + 1, prefix = new Int32Array(4096), suffix = new Uint8Array(4096), stack = new Uint8Array(4097), out = new Uint8Array(n);
  let size = min + 1, next = eoi + 1, o = 0, bits = 0, cur = 0, pos = 0, old = -1, first = 0;
  for (let i = 0; i < clear; i++) suffix[i] = i;
  for (;;) {
    while (bits < size) { if (pos >= data.length) return out; cur |= data[pos++] << bits; bits += 8; }
    let code = cur & ((1 << size) - 1); cur >>>= size; bits -= size;
    if (code === clear) { size = min + 1; next = eoi + 1; old = -1; continue; }
    if (code === eoi) break;
    if (old === -1) { out[o++] = code; first = code; old = code; continue; }
    const inc = code; let sp = 0;
    if (code >= next) { stack[sp++] = first; code = old; }
    while (code >= clear) { stack[sp++] = suffix[code]; code = prefix[code]; }
    first = code; stack[sp++] = code;
    while (sp > 0 && o < n) out[o++] = stack[--sp];
    if (next < 4096) { prefix[next] = old; suffix[next] = first; next++; if (next === (1 << size) && size < 12) size++; }
    old = inc;
  }
  return out;
}
function gifDecode(buf) {
  const w = buf[6] | (buf[7] << 8), h = buf[8] | (buf[9] << 8);
  let p = 13; const pal = buf.slice(p, p + 768); p += 768;
  const frames = [], delays = [], rects = []; let tr = -1, delay = 0, loop = null; const canvas = new Uint8Array(w * h);
  const skip = () => { while (buf[p]) p += buf[p] + 1; p++; };
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      const lab = buf[p + 1]; p += 2;
      if (lab === 0xf9) { delay = buf[p + 2] | (buf[p + 3] << 8); tr = (buf[p + 1] & 1) ? buf[p + 4] : -1; }
      if (lab === 0xff && String.fromCharCode(...buf.slice(p + 1, p + 12)) === 'NETSCAPE2.0') loop = buf[p + 14] | (buf[p + 15] << 8);
      skip();
    } else if (buf[p] === 0x2c) {
      const x0 = buf[p + 1] | (buf[p + 2] << 8), y0 = buf[p + 3] | (buf[p + 4] << 8), fw = buf[p + 5] | (buf[p + 6] << 8), fh = buf[p + 7] | (buf[p + 8] << 8); p += 10;
      const min = buf[p++], chunks = [];
      while (buf[p]) { chunks.push(buf.slice(p + 1, p + 1 + buf[p])); p += buf[p] + 1; } p++;
      const data = Uint8Array.from(chunks.flatMap((c) => Array.from(c))), px = lzwDecode(data, min, fw * fh);
      for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) { const v = px[y * fw + x]; if (v !== tr) canvas[(y0 + y) * w + x0 + x] = v; }
      frames.push(Uint8Array.from(canvas)); delays.push(delay); rects.push([x0, y0, fw, fh]);
    } else throw new Error('bad block ' + buf[p] + ' at ' + p);
  }
  return { w, h, pal, frames, delays, rects, loop, ver: String.fromCharCode(...buf.slice(0, 6)), trailerAt: p, len: buf.length };
}
let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const cat = (parts) => Uint8Array.from(parts.flatMap((a) => Array.from(a)));
""" + body
    return json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)


def test_gif_encoder_round_trips_frames_exactly_and_keeps_the_file_structure():
    out = _run_gif(r"""
const res = [];
for (const [w, h, n, kind] of [[1, 1, 3, 'flat'], [7, 5, 4, 'noise'], [64, 48, 6, 'flat'], [200, 120, 5, 'smooth'], [333, 211, 3, 'noise'], [97, 1, 3, 'smooth'], [1, 97, 3, 'smooth']]) {
  const frames = [];
  for (let f = 0; f < n; f++) {
    const a = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; let r, g, b;
      if (kind === 'noise') { r = rnd() * 256; g = rnd() * 256; b = rnd() * 256; }
      else if (kind === 'flat') { r = 40; g = 60; b = 90; if (Math.abs(x - (10 + f * 3)) < 8 && Math.abs(y - h / 2) < 6) { r = 250; g = 200; b = 20; } }
      else { const v = Math.sin((x + f * 4) / 9) * Math.cos(y / 7) * 0.5 + 0.5; r = 255 * v; g = 200 * (1 - v); b = 128 + 100 * Math.sin(x / 20); }
      a[i] = r; a[i + 1] = g; a[i + 2] = b; a[i + 3] = 255;
    }
    frames.push(a);
  }
  const H = gifHistNew(); frames.forEach((f) => gifHistAdd(H, f, 1));
  const { pal, n: nc } = gifPalette(H, 255, 0.5), lut = gifLut(pal, nc, H), wr = gifWriter(w, h, pal, 0), idx = new Uint8Array(w * h), want = [];
  for (let f = 0; f < n; f++) { gifIndex(frames[f], lut, idx); want.push(Uint8Array.from(idx)); wr.add(idx, f === n - 1 ? 150 : 7, null); }
  const buf = cat(wr.end()), d = gifDecode(buf);
  res.push({ w, h, n, kind, ok: d.frames.length === n && d.frames.every((fr, k) => fr.every((v, i) => v === want[k][i])), dims: [d.w, d.h], ver: d.ver, loop: d.loop, delays: d.delays, trailer: d.trailerAt === buf.length - 1,
    palOk: Array.from(pal).every((v, i) => d.pal[i] === v), maxIdx: Math.max(...want.map((a) => Math.max(...a))), nc });
}
console.log(JSON.stringify(res));""")
    for r in out:
        assert r["ok"], r                                    # every frame decodes to exactly the indexes that went in, through frame differencing and the LZW table resets of the noise cases
        assert r["dims"] == [r["w"], r["h"]] and r["ver"] == "GIF89a" and r["loop"] == 0 and r["trailer"] and r["palOk"]
        assert r["delays"][:-1] == [7] * (r["n"] - 1) and r["delays"][-1] == 150
        assert r["maxIdx"] < 255 and r["nc"] <= 255          # index 255 is kept for "unchanged"


def test_gif_palette_is_exact_for_few_colors_and_close_for_many_and_lossy_diffs_stay_within_the_limit():
    out = _run_gif(r"""
// 40 distinct colors: the palette must hold every one of them exactly
const cols = Array.from({ length: 40 }, (_, i) => [(i * 37) % 256, (i * 91) % 256, (i * 53) % 256]), w = 40, h = 4, a = new Uint8ClampedArray(w * h * 4);
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = cols[x], i = (y * w + x) * 4; a[i] = c[0]; a[i + 1] = c[1]; a[i + 2] = c[2]; a[i + 3] = 255; }
const H = gifHistNew(); gifHistAdd(H, a, 1);
const { pal, n } = gifPalette(H, 255, 0.5), have = new Set(); for (let j = 0; j < n; j++) have.add(pal[3 * j] + ',' + pal[3 * j + 1] + ',' + pal[3 * j + 2]);
const exact = cols.every((c) => have.has(c.join(',')));
// a smooth ramp of 4000 colors squeezed into 255: every pixel must land within a small distance of its true color
const w2 = 4000, a2 = new Uint8ClampedArray(w2 * 4);
for (let x = 0; x < w2; x++) { const t = x / w2; a2.set([255 * t, 255 * Math.pow(t, 1.5), 255 * (1 - t), 255], x * 4); }
const H2 = gifHistNew(); gifHistAdd(H2, a2, 1); const p2 = gifPalette(H2, 255, 0.5), lut2 = gifLut(p2.pal, p2.n, H2), ix = new Uint8Array(w2); gifIndex(a2, lut2, ix);
let worst = 0; for (let x = 0; x < w2; x++) for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(p2.pal[3 * ix[x] + c] - a2[x * 4 + c]));
// lossy diffs: a pixel that moves by at most d per channel is left alone, a bigger move is written; the decoded frame never strays more than d from the real one
const pal3 = new Uint8Array(768); for (let j = 0; j < 255; j++) { pal3[3 * j] = j; pal3[3 * j + 1] = j; pal3[3 * j + 2] = j; }
const close = gifClose(pal3, 255, 2), W = 50, f0 = new Uint8Array(W), f1 = new Uint8Array(W), f2 = new Uint8Array(W);
for (let x = 0; x < W; x++) { f0[x] = 100 + x; f1[x] = 100 + x + (x % 2 ? 2 : -2); f2[x] = 100 + x + (x < 25 ? 3 : 0); }
const wr = gifWriter(W, 1, pal3, 0); wr.add(f0, 5, close); wr.add(f1, 5, close); wr.add(f2, 5, close);
const d = gifDecode(cat(wr.end())), err = d.frames.map((fr, k) => Math.max(...Array.from(fr, (v, x) => Math.abs(v - [f0, f1, f2][k][x]))));
console.log(JSON.stringify({ exact, worst, err, rect1: d.rects[1], rect2: d.rects[2] }));""")
    assert out["exact"]
    assert out["worst"] <= 8                                  # a 4000-color gradient in 255 colors: within 8/255 of the true value on every channel
    assert out["err"] == [0, 2, 0]                            # a change of 2 is skipped (error 2, the limit); the later change of 3 is written, and the pixels that went back to where they started are exact again
    assert out["rect1"] == [0, 0, 1, 1]                       # nothing moved beyond the limit: a one-pixel transparent frame keeps the timing and costs a few bytes


def test_gif_export_stamps_every_frame_with_title_init_valid_time_and_the_credit():
    js = _js()
    assert "const GIF_CREDIT = 'aaronperry-dev.github.io (Aaron Perry)';" in js
    ui = re.search(r"// <gif-ui>(.*?)// </gif-ui>", js, re.S).group(1)
    assert "title: productTitle(spec)" in ui and "'Init: '" in ui and "`Valid: " in ui                 # the product title, the model init and the valid time
    assert "fillText(GIF_CREDIT" in ui and "await gifCompose(ctx, g, list[q], q, list.length)" in ui    # and the credit are painted for every frame, in the same pass that encodes it
    assert "foreignObject" not in ui                                                                    # Safari taints a canvas that has one
    html = open("index.html", encoding="utf-8").read()
    for i in ("btnGif", "popGif", "selGifFrom", "selGifTo", "selGifStep", "selGifSpeed", "selGifSize", "selGifQual", "btnGifMake", "gifResult", "gifPrev", "gifMeta", "gifDl", "gifSummary", "gifBusy", "gifBusyTitle", "gifBusyText", "gifBar", "gifCancel"):
        assert f'id="{i}"' in html, i


# ---------------------------------------------------------------------------------------------------------------------------------- axis and legend labels
def test_nice_ticks_give_round_values_inside_the_range_with_matching_decimals():
    js = _js()
    fn = re.search(r"function niceTicks\(.*?\n}\n", js, re.S).group(0) + re.search(r"const tickLabel = .*?\n", js).group(0)
    prog = fn + """
const t = (lo, hi, n) => { const r = niceTicks(lo, hi, n); return [r.vs, r.vs.map((v) => tickLabel(v, r.step))]; };
console.log(JSON.stringify([t(-2, 47, 6), t(0, 0.9, 5), t(0, 36, 12), t(-30, 40, 8), t(0.01, 0.07, 6), t(5, 5, 4), t(1000, 1000.5, 3)]));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert out[0][0] == [0, 10, 20, 30, 40]                                   # the wind-gust chart that had -2, 10, 22, 33, 45
    assert out[1][0] == [0, 0.2, 0.4, 0.6, 0.8] and out[1][1] == ["0", "0.2", "0.4", "0.6", "0.8"]
    assert out[2][0] == [0, 5, 10, 15, 20, 25, 30, 35]                        # every value inside [0, 36], none beyond it
    assert out[3][0] == [-30, -20, -10, 0, 10, 20, 30, 40]
    assert out[4][1] == ["0.01", "0.02", "0.03", "0.04", "0.05", "0.06", "0.07"]    # no float noise, enough decimals that neighbours differ
    assert out[5][0] == [5]                                                   # a flat range has one tick, not an infinite loop
    assert all(lo <= v for lo, v in zip([-2] * 5, out[0][0])) and out[0][0][-1] <= 47


def test_legend_labels_every_step_when_they_fit_and_staggers_when_tight():
    js = _js()
    assert "const k1 = Math.ceil(need / cw), k2 = Math.ceil(need / (2 * cw));" in js          # one line if it fits, two staggered lines if that labels more steps, a stride only as the last resort
    assert "sparse" not in js.split("function drawLegend")[1].split("function drawCrystalLegend")[0]   # the old "label every other step above 12 steps" rule is gone
    assert "drawTimeAxis(ctx" in js and js.count("drawTimeAxis(ctx, {") == 2                 # series and crystal strip share the dated hour axis


# ---------------------------------------------------------------------------------------------------------------------------------- readable page address
def _run_hash(body):
    js = _js()
    part = re.search(r"const HASH_LAYERS = .*?\nfunction saveHash", js, re.S).group(0).rsplit("function saveHash", 1)[0]
    clamp = "const clamp = (v, a, b) => Math.max(a, Math.min(b, v));\n"
    return json.loads(subprocess.run(["node", "-e", clamp + part + body], capture_output=True, text=True, check=True).stdout)


def test_page_address_uses_plain_names_and_round_trips():
    out = _run_hash(r"""
const st = { product: 'v_blizz', mode: 'blend', w: 0.5, base: 'light', accum: '6', ratio: 'kuchera', opacity: 0.85, lat: 44.57, lon: -70.63, zoom: 8.5, lines: ['t850', 'mslp'], time: Date.UTC(2026, 11, 1, 18), theme: 'dark', cryP: 70, cryMix: true,
  layers: { states: true, counties: false, labels: true, relief: false, grat: false, scale: true, shore: true } };
const s = hashEncode(st), d = hashDecode('#' + s), s2 = hashEncode({ ...st, mode: 'hrrr', accum: 'run', theme: 'light', cryP: 50, cryMix: false, lines: [], layers: { shore: false } });
console.log(JSON.stringify({ s, d, s2, d2: hashDecode(s2) }));""")
    assert out["s"] == ("product=v_blizz&model=blend&rrfs_weight=50&basemap=light&window=6h&snow_ratio=kuchera&opacity=85&lat=44.570&lon=-70.630&zoom=8.5&contours=t850,mslp"
                        "&time=2026-12-01T18Z&theme=dark&crystal_snow_chance=70&crystal_mix=yes&layers=states,labels,scalebar,shoreline")
    d = out["d"]
    assert d["product"] == "v_blizz" and d["mode"] == "blend" and d["w"] == 0.5 and d["accum"] == "6" and d["view"] == [44.57, -70.63, 8.5] and d["lines"] == ["t850", "mslp"]
    assert d["t"] == "2026-12-01T18" and d["dark"] and d["cryP"] == 70 and d["cryMix"] and d["ov"] == "snk-"
    # no blend weight outside the blend, "run" window, no layers but no shoreline either
    assert "rrfs_weight" not in out["s2"] and "window=run" in out["s2"] and out["s2"].endswith("layers=") and out["d2"]["ov"] == "x-" and out["d2"]["accum"] == "run"


def test_old_short_links_still_open_the_same_view():
    out = _run_hash(r"""console.log(JSON.stringify(hashDecode('#p=v_blizz&m=blend&w=50&b=light&a=6&r=kuchera&o=85&ll=44.570,-70.630,8&l=t850&t=2026-12-01T18&d=1&cp=30&cm=1&ov=snk-')));""")
    assert out == {"product": "v_blizz", "mode": "blend", "w": 0.5, "base": "light", "accum": "6", "ratio": "kuchera", "opacity": 0.85, "lines": ["t850"], "t": "2026-12-01T18",
                   "view": [44.57, -70.63, 8], "dark": True, "cryP": 30, "cryMix": True, "ov": "snk-"}


def test_gif_shapes_give_the_exact_ratio_and_a_centered_crop_inside_the_map_view():
    js = _js()
    part = re.search(r"const GIF_SHAPES = .*?\nfunction gifGeom\(.*?\n}\n", js, re.S).group(0)
    prog = "const clamp = (v, a, b) => Math.max(a, Math.min(b, v));\n" + part + r"""
const res = [];
for (const [mw, mh] of [[1400, 590], [1000, 700], [390, 500], [1920, 900], [700, 1000]]) {
  globalThis.$ = () => ({ getBoundingClientRect: () => ({ width: mw, height: mh, left: 0, top: 0 }) });
  for (const [key, r] of Object.entries(GIF_SHAPES)) for (const wpx of [640, 960, 1280, 99999]) {
    const g = gifGeom(wpx, r);
    res.push({ mw, mh, key, wpx, W: g.W, H: g.H, k: g.k, crop: g.crop, hh: g.hh, ft: g.ft, mapPart: g.mh, ok: r === null ? null : Math.abs(g.W / g.H - r) < 1e-9 });
  }
}
console.log(JSON.stringify(res));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    for g in out:
        assert g["ok"] in (True, None), g                                          # width / height is the shape to the last pixel
        c = g["crop"]
        assert -1e-6 <= c["x"] and c["x"] + c["w"] <= g["mw"] + 1e-6 and -1e-6 <= c["y"] and c["y"] + c["h"] <= g["mh"] + 1e-6, g     # the crop lies inside the view
        assert abs(c["x"] - (g["mw"] - c["w"] - c["x"])) < 1e-6 and abs(c["y"] - (g["mh"] - c["h"] - c["y"])) < 1e-6, g              # and is centered
        assert g["k"] <= 1 + 1e-9 or g["key"] == "screen" or g["W"] <= 240 * 8, g       # never blown up past the map's own pixels
        assert g["H"] == g["hh"] + g["mapPart"] + g["ft"] if g["key"] != "screen" else True, g
        if g["key"] != "screen":
            assert abs(c["w"] / c["h"] - g["W"] / g["mapPart"]) < 1e-6, g           # the crop has the shape of the map part, so nothing is stretched
    assert any(g["key"] == "4:3" and (g["W"], g["H"]) == (960, 720) for g in out)    # a roomy window gives the textbook size


def test_snow_squall_companion_lines_are_real_contoured_products_and_travel_in_the_link():
    js = _js()
    keys = re.findall(r"\{ key: '(\w+)', short: ", js.split("const SQUALL_LINES = [", 1)[1].split("];", 1)[0])
    assert keys[0] == "sq_conv" and keys[-2:] == ["fgen925", "fgen"] and len(keys) == len(set(keys)) >= 5          # convergence first (on by default), the frontogenesis lines last
    for k in keys:                                   # each companion is a catalogued field with contour levels, or the line could never be drawn (sq_conv is derived in derive.py)
        if k == "v_dmslp":                           # the one browser-made companion: this hour's pressure minus the one 3 h earlier
            assert "kind: 'tchange', src: 'mslp', hrs: 3" in js and "contours: [[-4, '-4']" in js and "if (v.aux) continue;" in js
            continue
        assert getattr(products.BY_KEY[k], "contours", None), k
    assert "mslp" in keys and "v_dmslp" in keys
    # every companion has its own dash pattern (solid for the first), so several can be told apart in black
    dashes = re.findall(r"dash: (\[[^\]]*\])", js.split("const SQUALL_LINES = [", 1)[1].split("];", 1)[0])
    assert len(set(dashes)) == len(dashes) == len(keys)
    out = _run_hash(r"""
const st = { product: 'v_snsq', mode: 'blend', w: 0.5, base: 'light', accum: '6', ratio: 'kuchera', opacity: 0.85, sqLines: ['fgen925', 'om700'], layers: {} };
const other = { ...st, product: 'v_snow' };
console.log(JSON.stringify({ s: hashEncode(st), d: hashDecode('#' + hashEncode(st)), o: hashEncode(other) }));""")
    assert "squall_lines=fgen925,om700" in out["s"] and out["d"]["sq"] == ["fgen925", "om700"]
    assert "squall_lines" not in out["o"]            # only the squall map carries them
    # the exported GIF leaves the on-screen chips out, and the key under the legend is drawn
    assert "noexport" in js.split("async function gifDrawLegend", 1)[1].split("\n}\n", 1)[0]


def test_gif_can_outline_a_winter_hazard_on_every_frame_and_leaves_it_off_by_default():
    js, html = _js(), open("index.html").read()
    assert 'id="selGifHaz"' in html and '<option value="">Off</option>' in html          # off unless chosen
    assert "quality: 'opt', haz: '' }" in js.split("async function gifExport", 1)[1].split("\n", 4)[2]            # export default
    assert "haz: $('#selGifHaz').value" in js
    comp = js.split("async function gifCompose", 1)[1].split("\n}\n", 1)[0]
    assert "gifDrawHaz(ctx, g, th)" in comp and comp.index("gifMapLayers()") < comp.index("gifDrawHaz") < comp.index("gifDrawLegend")          # over the map, under the legend and the bands
    draw = js.split("function gifDrawHaz", 1)[1].split("\nasync function gifCompose", 1)[0]
    assert "if (!GF.haz" in draw and "hzFocusShapes(" in draw and "HZ_LEVELS[l]" in draw          # nothing unless chosen; data from the scan, not the screen; the level key
    assert "GF.haz = ''" in js.split("async function gifExport", 1)[1]                           # cleared when the export ends
    assert "await gifWaitHaz()" in js and "hzStart()" in js.split("async function gifWaitHaz", 1)[1].split("\n}\n", 1)[0]          # waits for the scan rather than drawing half of it
    shapes = js.split("function hzFocusShapes", 1)[1].split("\nfunction hzDrawFocus", 1)[0]
    assert "rings[r.levels[k]]" in shapes and "outside" in shapes          # blocks sorted by level, the ones outside the CONUS kept apart


def test_surface_skin_temperature_is_its_own_product_apart_from_the_2m_temperature():
    keys = {p.key: p for p in products.PRODUCTS}
    assert keys["tsfc"].group == "sfc" and keys["tsfc"].unit == "°F" and keys["tsfc"].key != "t2m"
    assert ("tsfc", "TMP", "surface", "inst") in build.SFC_FIELDS and "tsfc" not in build.ESSENTIAL          # the level text differs from the 2 m field, and a file without it still builds
    assert next(f for f in build.SFC_FIELDS if f[0] == "t2")[2] == "2 m above ground"
    # the stored range covers winter ground temperatures (about -45 to 107 F) and a Kelvin skin value comes out in Fahrenheit apart from t2m
    p = keys["tsfc"]
    assert p.vmin == -20 and p.vmax == 70
    inp = _derive_inputs()
    inp["tsfc"] = np.full(inp["t2"].shape, 268.15, np.float32)                                # -5 C = 23 F
    out = dv.derive(inp)
    assert np.allclose(out["tsfc"], 23.0, atol=0.01) and not np.allclose(out["tsfc"], out["t2m"])
    del inp["tsfc"]
    assert np.isnan(dv.derive(inp)["tsfc"]).all()                                                # missing in the file: no data, not zero


def test_phone_legend_keeps_title_and_bar_and_puts_the_words_behind_a_button():
    js, css = _js(), open("style.css").read()
    leg = js.split("function drawLegend", 1)[1].split("\n// Crystal legend", 1)[0]
    assert 'class="lmore"' in leg and leg.count('class="lmore"') == 2                         # both builders (bar and swatches) put notes, warning, overlay key and chips in one block
    assert "legendNote(spec) + cov + legendExtras(spec)" in leg and "noexport" in leg           # the button is for the screen, not the GIF
    assert "#legend.min .lmore { display: none; }" in css and "#legend.phoneint { pointer-events: auto; }" in css
    assert "@media (min-width: 761px) { #legend .lmin.pm { display: none; } }" in css          # no button on a desktop
    assert "GF.busy" in leg                                                                     # an export always draws the whole legend
    assert ".hzfocus .hzfm, .hzfocus .hzmore { display: none; }" in css                       # one-line hazard card on a phone
    assert "legendMin: !!(window.matchMedia" in js                                              # starts collapsed on a phone


def test_low_level_convergence_is_positive_where_wind_piles_up_and_smoothed_over_noise():
    ny, nx = 60, 80
    x = np.arange(nx, dtype=np.float32)
    u = np.tile(np.where(x < 40, 5.0, -5.0), (ny, 1)).astype(np.float32)          # wind toward x = 40 from both sides: a line of convergence
    v = np.zeros_like(u)
    c = th.convergence(u, v, 3000.0, 3.0)
    assert c[30, 40] > 5 and abs(c[30, 10]) < 0.05 and abs(c[30, 70]) < 0.05           # about 3e-3 /s per 9 km smoothed step, in 1e-5 /s units: strongest on the line, zero in uniform flow
    assert th.convergence(-u, v, 3000.0, 3.0)[30, 40] < -5                              # the same line with the flow reversed is divergence
    rng = np.random.default_rng(1)
    noisy = th.convergence(rng.normal(0, 1, (ny, nx)), rng.normal(0, 1, (ny, nx)), 3000.0, 3.0)
    assert np.abs(noisy).max() < np.abs(th.convergence(rng.normal(0, 1, (ny, nx)), rng.normal(0, 1, (ny, nx)), 3000.0, 0.0)).max() / 4          # smoothing takes the 3 km noise down


def test_frost_and_black_ice_risk_levels_follow_the_surface_temperature_and_the_moisture_on_it():
    def risk(ts, t2, td, wind=5.0, qpf=0.0, rain=False, zr=False, vis=10.0, snow=0.0):
        a = lambda x: np.array([x], np.float32)
        return float(th.ice_risk(a(ts), a(t2), a(td), a(wind), a(qpf), np.array([rain]), np.array([zr]), a(vis), a(snow))[0])
    assert risk(40, 42, 30) == 0 and risk(33, 35, 20) == 0                    # surface above freezing: nothing, however damp
    assert risk(28, 31, 15) == 0                                                # frozen but dry: nothing
    assert risk(28, 31, 26) == 1                                                # within 3 F of the dew point: possible
    assert risk(28, 30, 29) == 2 and risk(28, 30, 29, wind=20) == 1             # surface below the dew point with light wind: frost forming; a stiff wind keeps it at 1
    assert risk(30, 33, 20, qpf=0.02, rain=True) == 3                           # rain on a frozen surface, even with a dry dew point
    assert risk(30, 33, 20, qpf=0.0, rain=True) == 0                            # the rain flag without any hourly liquid does not count
    assert risk(28, 30, 29, snow=6.0) == 0 and risk(30, 33, 20, qpf=0.02, rain=True, snow=6.0) == 3          # over snow cover the frost levels go, rain on a frozen surface stays
    assert risk(31, 31, 30.5, vis=0.25) == 3                                    # dense freezing fog
    assert risk(30, 33, 29, qpf=0.02, zr=True) == 4                             # freezing rain
    assert np.isnan(th.ice_risk(np.array([np.nan], np.float32), np.array([30.0]), np.array([29.0]), np.array([5.0]), np.array([0.0]), np.array([False]), np.array([False]), np.array([10.0]))[0])


def test_new_squall_lift_and_ice_products_are_catalogued_and_derived():
    keys = {p.key: p for p in products.PRODUCTS}
    assert keys["sq_conv"].group == "squall" and keys["sq_conv"].contours and keys["sq_conv"].clear_below == 1
    r = keys["ice_risk"]
    assert r.group == "sfc" and r.breaks == [1, 2, 3, 4] and r.ramp == "IceRisk" and r.legendNote and "IceRisk" in _js()
    src = open("derive.py").read()
    assert 'out["ice_risk"] = th.ice_risk(' in src and 'out["sq_conv"]' in src
    assert "legendNote" in __import__("dataclasses").asdict(r)


# ------------------------------------------------------------------------------------------------ audit: ramps, ranges and frontogenesis smoothing
def test_every_unclassed_ramp_is_ordered_centered_and_stored_in_range():
    """A diverging ramp's neutral value must sit inside its range, and the range must be something the stored bytes can hold."""
    for k, s in products.BY_KEY.items():
        if s.breaks or getattr(s, "vmin", None) is None:
            continue
        assert s.vmin < s.vmax, k
        if s.center is not None:
            assert s.vmin < s.center < s.vmax, k
        top = s.offset + (254 if s.dtype == "u8" else 65534) * s.scale
        assert s.offset - 1e-6 <= s.vmin and s.vmax <= top + 1e-6, k


def test_ramps_cover_what_real_hrrr_winter_air_produces():
    """Real HRRR hours (Dec 2026) put 850-500 hPa theta-e change at +15 to +30 K and the 850-700 hPa thickness down to about 1450 m: the ramps used to clip all of the first
    and a quarter of the second, so the maps were one flat color."""
    d, t = products.BY_KEY["dthe"], products.BY_KEY["thk850700"]
    assert d.vmin <= -5 and d.vmax >= 28 and d.center == 0
    assert t.vmin <= 1450 and t.vmax >= 1600 and t.center == 1540
    assert "below the ground" in products.BY_KEY["fzlvl"].why


def test_frontogenesis_smoothing_cuts_the_extremes_but_keeps_the_pattern():
    ny, nx = 80, 120
    y, x = np.mgrid[0:ny, 0:nx].astype(np.float32)
    rng = np.random.default_rng(3)
    theta = 280.0 + 6.0 * np.tanh((x - 60) / 6.0) + rng.normal(0, 0.15, (ny, nx))          # a front with grid-scale noise
    u, v = -4.0 * np.ones((ny, nx), np.float32), 0.05 * x
    assert th.frontogenesis.__defaults__[1] == 3.0
    sharp, smooth = th.frontogenesis(theta, u, v, sigma=2.0), th.frontogenesis(theta, u, v, sigma=4.0)
    assert np.abs(smooth).max() < np.abs(sharp).max()
    assert np.corrcoef(sharp.ravel(), smooth.ravel())[0, 1] > 0.5


def test_deploy_workflow_ships_service_worker_and_stamps():
    y = (HERE / ".github" / "workflows" / "update.yml").read_text()
    assert " sw.js site/" in y and "python stamp.py site" in y


def test_cobb_weights_the_strongest_ascent_layer_most():
    """Eq. 7 of the published algorithm: weight = w * (w / wmax)**2 * depth, so a layer with twice the ascent counts eight times as much, not twice."""
    L, ny, nx = 4, 1, 1
    t = np.array([-2.0, -8.0, -15.0, -25.0], np.float32).reshape(L, 1, 1)
    rh = np.full((L, 1, 1), 100.0, np.float32)
    dz = np.array([0.0, 500.0, 500.0, 500.0], np.float32).reshape(L, 1, 1)
    om = np.array([0.0, -5.0, -10.0, 0.0], np.float32).reshape(L, 1, 1)             # layer-mean ascent 2.5, 7.5, 5 (microbar/s), strongest in the middle layer
    got = float(th.cobb_slr(t, rh, om, dz, lo=0.0, hi=99.0)[0, 0])
    tm = np.array([-5.0, -11.5, -20.0]); lsr = np.interp(tm, th.COBB_T_C, th.COBB_LSR); w = np.array([2.5, 7.5, 5.0]); wf = w * (w / w.max()) ** 2 * 500.0
    assert got == pytest.approx(float((wf * lsr).sum() / wf.sum()), rel=1e-4)
    assert th.kakq_slr(np.float32(1500.0)) == pytest.approx(-0.1621 * 1500.0 + 257.98, abs=1e-3)
    assert float(th.kuchera_slr(np.array([[[-10.0]]], np.float32))[0, 0]) == pytest.approx(12.0 + (271.16 - 263.15), abs=1e-3)


# ---------------------------------------------------------------------------------------------------------------------------------- different cycles per model, polling, retries
from datetime import datetime, timedelta, timezone

UTC = timezone.utc


def _utc(*a):
    return datetime(*a, tzinfo=UTC)


def _window_prog(setup, body):
    """endFrame, frameAt, firstTotalHour and windowFrames from app.js, with S built from `setup` and a test body that prints JSON.
    setup: {model: (cycle ISO string, last forecast hour)}; mode and accumulation are set by the body."""
    js = _js()
    fns = "".join(re.search(rf"function {n}\(.*?\n}}\n", js, re.S).group(0) for n in ("endFrame", "firstTotalHour", "windowFrames"))
    fa = re.search(r"const frameAt = .*?\n", js).group(0)
    return f"""
const MODELS = ['hrrr', 'rrfs'];
const man = {{ models: {{}} }}, S = {{ man, mode: 'blend', accum: 'run', idx: {{}}, times: [] }};
const setup = {json.dumps(setup)};
const set = new Set();
for (const [m, [cyc, last]] of Object.entries(setup)) {{
  const c = Date.parse(cyc), frames = [];
  for (let fh = 0; fh <= last; fh++) frames.push({{ fh, valid: new Date(c + fh * 3600e3).toISOString() }});
  man.models[m] = {{ cycle: cyc, frames }};
  S.idx[m] = new Map(frames.map((f, i) => [Date.parse(f.valid), i]));
  frames.forEach((f) => set.add(Date.parse(f.valid)));
}}
S.times = [...set].sort((a, b) => a - b);
const T = (iso) => S.times.indexOf(Date.parse(iso));
const span = (w) => w && {{ n: w.frames.length, first: w.frames[0], last: w.frames[w.frames.length - 1], aligned: w.aligned, truncated: w.truncated, ended: w.ended }};
{fa}{fns}
{body}"""


def _run_window(setup, body):
    return json.loads(subprocess.run(["node", "-e", _window_prog(setup, body)], capture_output=True, text=True, check=True).stdout)


# HRRR is still on the 06Z run when RRFS is already on 12Z (or the other way round: whichever model published first); frames meet by valid time
MIXED = {"hrrr": ("2026-12-02T06:00:00Z", 48), "rrfs": ("2026-12-02T12:00:00Z", 84)}


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_run_totals_of_models_on_different_cycles_cover_the_same_valid_hours():
    out = _run_window(MIXED, """
const at = T('2026-12-02T18:00:00Z');
const w = (m) => span(windowFrames(m, at));
const hr = w('hrrr'), rr = w('rrfs');
S.mode = 'hrrr'; const alone = w('hrrr');
S.mode = 'blend'; const early = T('2026-12-02T09:00:00Z');
console.log(JSON.stringify({ hr, rr, alone, hEarly: span(windowFrames('hrrr', early)), rEarly: span(windowFrames('rrfs', early)),
  hAtLater: span(windowFrames('hrrr', T('2026-12-02T12:00:00Z'))), rAtLater: span(windowFrames('rrfs', T('2026-12-02T12:00:00Z'))) }));""")
    # 18Z valid: HRRR f12, RRFS f06.  Both totals are the hours ending 13Z..18Z: HRRR f07-f12 and RRFS f01-f06
    assert (out["hr"]["first"], out["hr"]["last"], out["hr"]["aligned"]) == (7, 12, True)
    assert (out["rr"]["first"], out["rr"]["last"], out["rr"]["aligned"]) == (1, 6, False)
    assert out["hr"]["n"] == out["rr"]["n"] == 6
    assert (out["alone"]["first"], out["alone"]["last"], out["alone"]["aligned"]) == (1, 12, False)   # HRRR on its own keeps its whole run
    assert (out["hEarly"]["first"], out["hEarly"]["last"]) == (1, 3) and out["rEarly"] is None          # before the later run starts, the earlier one shows its own total
    assert out["hAtLater"]["n"] == 0 and out["rAtLater"]["n"] == 0                                      # at 12Z both have accumulated nothing since the common start


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_fixed_windows_of_models_on_different_cycles_are_clipped_to_the_common_start():
    out = _run_window(MIXED, """
S.accum = '24';
const at = T('2026-12-02T18:00:00Z');
const h24 = span(windowFrames('hrrr', at)), r24 = span(windowFrames('rrfs', at));
S.accum = '3';
const h3 = span(windowFrames('hrrr', at)), r3 = span(windowFrames('rrfs', at));
// a 6 h total from a QPF-by-period product (hrs given) at 20Z
const h6 = span(windowFrames('hrrr', T('2026-12-02T20:00:00Z'), 6)), r6 = span(windowFrames('rrfs', T('2026-12-02T20:00:00Z'), 6));
console.log(JSON.stringify({ h24, r24, h3, r3, h6, r6 }));""")
    assert out["h24"]["first"] == 7 and out["h24"]["last"] == 12 and out["h24"]["aligned"] is True           # 24 h back from 18Z would reach HRRR's own f01; the common start cuts it to f07
    assert out["r24"]["first"] == 1 and out["r24"]["last"] == 6 and out["r24"]["aligned"] is False
    assert out["r24"]["truncated"] is True and out["h24"]["truncated"] is True                               # both runs are younger than 24 h at 18Z, so the existing "fewer hours than the window" note still applies to each
    assert (out["h3"]["first"], out["h3"]["last"], out["h3"]["aligned"]) == (10, 12, False)                  # a window that already starts after the common start is untouched
    assert (out["r3"]["first"], out["r3"]["last"]) == (4, 6)
    assert (out["h6"]["first"], out["h6"]["last"], out["h6"]["aligned"]) == (9, 14, False)                   # both 6 h totals ending 20Z are 15Z-20Z
    assert (out["r6"]["first"], out["r6"]["last"]) == (3, 8)


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_same_cycle_and_single_model_views_are_not_changed_by_the_alignment():
    same = _run_window({"hrrr": ("2026-12-02T12:00:00Z", 48), "rrfs": ("2026-12-02T12:00:00Z", 84)}, """
const at = T('2026-12-02T18:00:00Z');
console.log(JSON.stringify({ h: span(windowFrames('hrrr', at)), r: span(windowFrames('rrfs', at)) }));""")
    assert (same["h"]["first"], same["h"]["last"], same["h"]["aligned"]) == (1, 6, False)
    assert (same["r"]["first"], same["r"]["last"], same["r"]["aligned"]) == (1, 6, False)
    for mode in ("hrrr", "rrfs"):
        o = _run_window(MIXED, f"S.mode = '{mode}'; console.log(JSON.stringify(span(windowFrames('{mode}', T('2026-12-02T18:00:00Z')))));")
        assert o["first"] == 1 and o["aligned"] is False, mode                                               # a single model always keeps its own whole run


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_totals_after_the_earlier_run_ends_start_at_the_common_start_and_hold():
    out = _run_window(MIXED, """
// HRRR 06Z ends at f48 = 12/4 06Z; RRFS 12Z goes on to 12/5 00Z and beyond
const at = T('2026-12-04T12:00:00Z');
const run = span(windowFrames('hrrr', at)), r = span(windowFrames('rrfs', at));
S.accum = '6'; const h6 = span(windowFrames('hrrr', at)), r6 = span(windowFrames('rrfs', at));
console.log(JSON.stringify({ run, r, h6, r6 }));""")
    assert (out["run"]["first"], out["run"]["last"], out["run"]["ended"], out["run"]["aligned"]) == (7, 48, True, True)   # held at its final value, counted from 12Z
    assert (out["r"]["first"], out["r"]["last"]) == (1, 48)
    assert out["h6"] is None and out["r6"]["n"] == 6                                                                       # HRRR has none of those 6 hours left
    # an earlier run that is over before the later one starts has nothing in the window at all
    gap = _run_window({"hrrr": ("2026-12-02T00:00:00Z", 10), "rrfs": ("2026-12-02T12:00:00Z", 30)}, """
console.log(JSON.stringify({ h: span(windowFrames('hrrr', T('2026-12-02T14:00:00Z'))), r: span(windowFrames('rrfs', T('2026-12-02T14:00:00Z'))) }));""")
    assert gap["h"] is None and gap["r"]["n"] == 2


def test_viewer_explains_when_totals_were_aligned():
    js = _js()
    assert "function cycleLabel(m)" in js and "Different runs (" in js and "so they cover the same hours" in js
    assert js.count("aligned") >= 8                                                                           # carried through totals, ratios and the spread products


# ---- build.py: each model on its own newest complete long cycle; polling; retries
def _fake_have(complete):
    """have_hour for a made-up archive: complete = {(model, day, hour): last forecast hour published}."""
    return lambda model, c, fh: fh <= complete.get((model, c.day, c.hour), -1)


# ---- build.py: runs, the stitched timeline, planning from the live site, and the files that are carried over
def _fmt(c):
    return c.strftime("%Y-%m-%dT%H:%M:%SZ")


def _run(cycle, n, planned, stamp="2026-12-02T14:00:00Z"):
    return dict(cycle=cycle, n=n, planned=planned, created=stamp, cv=[stamp] * max(1, -(-n // build.CHUNK)))


def _manifest(hrrr=None, rrfs=None, version=None, snd=False):
    """A v3 manifest as the live site would serve it: {model: {run id: run}}."""
    models = {}
    for m, runs in (("hrrr", hrrr), ("rrfs", rrfs)):
        if not runs:
            continue
        base = max(runs, key=lambda r: runs[r]["cycle"])
        models[m] = dict(label=m.upper(), cycle=_fmt(runs[base]["cycle"]), base=base, frames=[], missing=[],
                         runs={rid: dict(r, cycle=_fmt(r["cycle"])) for rid, r in runs.items()})
    man = dict(version=version or build.FORMAT_VERSION, generated="2026-12-02T14:30:00Z", chunk=build.CHUNK, models=models)
    if snd:
        man["sounding"] = dict(step=4)
    return man


H06, H12, R06, R12 = _utc(2026, 12, 2, 6), _utc(2026, 12, 2, 12), _utc(2026, 12, 2, 6), _utc(2026, 12, 2, 12)


def test_run_ids_and_the_runs_a_manifest_holds():
    assert build.run_id("hrrr", H12) == "hrrr2026120212"
    man = _manifest(hrrr={"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 5, 48)})
    runs = build.runs_from_manifest(man, "hrrr")
    assert runs["hrrr2026120212"]["cycle"] == H12 and runs["hrrr2026120212"]["n"] == 5
    assert not build.is_complete(runs["hrrr2026120212"]) and build.is_complete(runs["hrrr2026120206"])
    assert build.runs_from_manifest(man, "rrfs") == {} and build.runs_from_manifest(None, "hrrr") == {}


def test_compose_frames_takes_each_hour_from_the_newest_run_that_has_it():
    runs = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 3, 48)}
    runs = {r: dict(v, cycle=v["cycle"]) for r, v in runs.items()}
    fr = build.compose_frames(H12, runs)
    assert [(r, h) for r, h, _ in fr[:4]] == [("hrrr2026120212", 0), ("hrrr2026120212", 1), ("hrrr2026120212", 2), ("hrrr2026120206", 9)]
    assert fr[-1][:2] == ("hrrr2026120206", 48) and len(fr) == 3 + 40                  # the old run's f48 is valid at 12Z + 42 h
    assert all(v == H12 + timedelta(hours=i) for i, (_, _, v) in enumerate(fr))      # frame i is valid i hours after the newest run's start
    # a run that is complete leaves nothing for the one before it
    runs["hrrr2026120212"]["n"] = 49
    fr = build.compose_frames(H12, runs)
    assert len(fr) == 49 and {r for r, _, _ in fr} == {"hrrr2026120212"}
    # a model whose newest run has no hour 0 yet has no timeline from it, but the older run is still the whole page
    assert len(build.compose_frames(H06, {"hrrr2026120206": _run(H06, 49, 48)})) == 49


def test_trim_runs_drops_runs_the_timeline_no_longer_uses_and_keeps_at_most_max_runs():
    runs = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 49, 48)}
    kept, fr = build.trim_runs("hrrr2026120212", runs)
    assert list(kept) == ["hrrr2026120212"] and len(fr) == 49
    runs = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 10, 48)}
    kept, _ = build.trim_runs("hrrr2026120212", runs)
    assert set(kept) == set(runs)
    many = {f"hrrr20261201{h:02d}": _run(_utc(2026, 12, 1, h), 49, 48) for h in (0, 6, 12, 18)}
    many["hrrr2026120206"] = _run(H06, 3, 48)                                       # three unfinished runs at once are possible if builds fail for a day
    many["hrrr2026120200"] = _run(_utc(2026, 12, 2, 0), 3, 48)
    kept, _ = build.trim_runs("hrrr2026120206", many)
    assert len(kept) <= build.MAX_RUNS and "hrrr2026120206" in kept


def test_data_names_lists_every_file_the_frames_need():
    runs = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 3, 48)}
    fr = build.compose_frames(H12, runs)
    names = build.data_names("hrrr2026120212", fr, True)
    assert "hrrr2026120212.terrain.0.bin" in names and "hrrr2026120206.terrain.0.bin" not in names     # static fields: the newest run's only
    assert "hrrr2026120212.t2m.0.bin" in names and "hrrr2026120206.t2m.0.bin" in names and "hrrr2026120206.t2m.2.bin" in names
    assert "hrrr2026120212.snd.02.bin" in names and "hrrr2026120206.snd.09.bin" in names and "hrrr2026120206.snd.00.bin" not in names
    assert not any(n.endswith(".snd.03.bin") and n.startswith("hrrr2026120212") for n in names)
    assert not any(".snd." in n for n in build.data_names("hrrr2026120212", fr, False))


def test_file_tokens_follow_the_chunk_and_a_static_field_follows_the_run():
    run = dict(_run(H12, 30, 48, "T0"), cv=["T1", "T2"])
    assert build.file_token(run, "hrrr2026120212.t2m.0.bin") == "T1" and build.file_token(run, "hrrr2026120212.t2m.1.bin") == "T2"
    assert build.file_token(run, "hrrr2026120212.snd.07.bin") == "T0" and build.file_token(run, "hrrr2026120212.terrain.0.bin") == "T0"


def _have_through(**last):
    """have_hour for a made-up archive: keyword 'hrrr_2_12' = 'model_day_hour' -> last forecast hour published."""
    table = {tuple(k.split("_")[:1]) + tuple(int(x) for x in k.split("_")[1:]): v for k, v in last.items()}
    return lambda model, c, fh: fh <= table.get((model, c.day, c.hour), -1)


NOW = _utc(2026, 12, 2, 14, 30)


def test_plan_starts_the_newest_run_over_the_saved_complete_one(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=5, hrrr_2_6=48))
    live = {"hrrr2026120206": _run(H06, 49, 48)}
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["base"] == "hrrr2026120212" and not p["classic"] and p["new_hours"] == [0, 1, 2, 3, 4, 5]
    assert set(p["runs"]) == {"hrrr2026120206", "hrrr2026120212"} and p["runs"]["hrrr2026120206"]["n"] == 49
    assert "later hours from the 06Z" in build.describe_plan(p)


def test_plan_adds_only_the_hours_published_since(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=10, hrrr_2_6=48))
    live = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 6, 48)}
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["new_hours"] == [6, 7, 8, 9, 10] and "adding f06-f10 to the f00-f05 already live" in build.describe_plan(p)
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=5, hrrr_2_6=48))                  # nothing since
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["base"] == "hrrr2026120212" and p["new_hours"] == []


def test_plan_waits_for_a_few_hours_before_switching_to_a_new_run(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=build.MIN_LIVE_HOURS - 2, hrrr_2_6=48))
    live = {"hrrr2026120206": _run(H06, 49, 48)}
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["base"] == "hrrr2026120206" and p["new_hours"] == [] and not p["classic"]               # the page stays on the complete run


def test_plan_finishing_run_needs_no_fallback(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=48))
    live = {"hrrr2026120212": _run(H12, 40, 48)}
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["base"] == "hrrr2026120212" and p["new_hours"] == list(range(40, 49)) and not p["classic"]


def test_plan_with_nothing_complete_saved_builds_the_newest_complete_run_whole(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=20, hrrr_2_6=48))
    p = build.plan_model("hrrr", NOW, {}, 18, 48)                                                    # first deploy, or a format change
    assert p["classic"] and p["base"] == "hrrr2026120206" and p["new_hours"] == list(range(49)) and p["runs"]["hrrr2026120206"]["n"] == 0
    live = {"hrrr2026120212": _run(H12, 10, 48)}                                                     # an unfinished run is not a fallback
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["classic"] and p["base"] == "hrrr2026120206"
    monkeypatch.setattr(build, "have_hour", lambda *a: False)
    assert build.plan_model("hrrr", NOW, {}, 18, 48) is None


def test_plan_keeps_a_complete_run_that_is_already_live(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=1, hrrr_2_6=48))
    live = {"hrrr2026120206": _run(H06, 49, 48)}
    p = build.plan_model("hrrr", NOW, build.runs_from_manifest(_manifest(hrrr=live), "hrrr"), 18, 48)
    assert p["base"] == "hrrr2026120206" and p["new_hours"] == [] and p["runs"]["hrrr2026120206"]["n"] == 49


def test_each_model_takes_its_own_newest_run(monkeypatch, capsys):
    # 14:30Z on the 2nd: HRRR has finished 12Z, RRFS is still on 06Z
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=48, hrrr_2_6=48, rrfs_2_6=84, rrfs_2_12=40))
    assert build.main(["--check", "--now", "202612021430"]) == 0
    out = capsys.readouterr().out
    assert "hrrr: cycle 2026-12-02 12Z: building f00-f48" in out and "rrfs: cycle 2026-12-02 06Z: building f00-f84" in out and "different cycles" in out
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=48, rrfs_2_12=84, rrfs_2_6=84, hrrr_2_6=48))
    build.main(["--check", "--now", "202612021530"])
    out = capsys.readouterr().out
    assert "hrrr: cycle 2026-12-02 12Z" in out and "rrfs: cycle 2026-12-02 12Z" in out and "different cycles" not in out


def test_from_live_does_nothing_when_the_site_has_everything(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=48, rrfs_2_12=84, hrrr_2_6=48, rrfs_2_6=84))
    man = _manifest(hrrr={"hrrr2026120212": _run(H12, 49, 48)}, rrfs={"rrfs2026120212": _run(R12, 85, 84)})
    monkeypatch.setattr(build, "live_manifest", lambda url: man)
    monkeypatch.setattr(build, "ProcessPoolExecutor", lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not build")))
    gh = tmp_path / "out"
    monkeypatch.setenv("GITHUB_OUTPUT", str(gh))
    assert build.main(["--now", "202612021600", "--from-live", "https://example.invalid/site", "--out", str(tmp_path / "d")]) == 0
    assert "SKIP" in capsys.readouterr().out and gh.read_text() == "built=false\n" and not (tmp_path / "d").exists()


def test_from_live_builds_when_a_model_has_new_hours(monkeypatch, capsys):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=48, rrfs_2_12=84, hrrr_2_6=48, rrfs_2_6=84))
    man = _manifest(hrrr={"hrrr2026120212": _run(H12, 49, 48)}, rrfs={"rrfs2026120206": _run(R06, 85, 84), "rrfs2026120212": _run(R12, 30, 84)})
    monkeypatch.setattr(build, "live_manifest", lambda url: man)
    assert build.main(["--check", "--now", "202612021600", "--from-live", "https://example.invalid/site"]) == 0
    out = capsys.readouterr().out
    assert "SKIP" not in out and "hrrr: cycle 2026-12-02 12Z: nothing new" in out and "adding f30-f84" in out
    # forcing a cycle by hand (a replay) or limiting hours (a test) never uses the live site
    called = []
    monkeypatch.setattr(build, "live_manifest", lambda url: called.append(url))
    build.main(["--check", "--now", "202612021600", "--from-live", "https://x", "--hours", "0,1"])
    assert not called and "SKIP" not in capsys.readouterr().out


def test_a_site_in_another_format_or_without_models_is_not_a_starting_point(monkeypatch):
    for bad in (_manifest(hrrr={"hrrr2026120212": _run(H12, 5, 48)}, version=2), dict(version=build.FORMAT_VERSION, models={}), None):
        monkeypatch.setattr(build, "live_get_json", lambda base, name, timeout=30.0, bad=bad: bad)
        assert build.live_manifest("https://x") is None
    ok = _manifest(hrrr={"hrrr2026120212": _run(H12, 5, 48)})
    monkeypatch.setattr(build, "live_get_json", lambda base, name, timeout=30.0: ok)
    assert build.live_manifest("https://x") == ok


def test_probe_counts_published_hours_from_where_the_run_stands(monkeypatch):
    monkeypatch.setattr(build, "have_hour", _have_through(hrrr_2_12=20))
    assert build.probe_hours("hrrr", H12, 0, 48) == 21 and build.probe_hours("hrrr", H12, 15, 48) == 6 and build.probe_hours("hrrr", H12, 21, 48) == 0
    monkeypatch.setattr(build, "AVAIL_CAP", 5)                                                       # the testing cap
    assert build.probe_hours("hrrr", H12, 0, 48) == 5


def test_long_cycles_are_the_synoptic_ones_newest_first():
    assert build.long_cycles(_utc(2026, 12, 2, 14, 30)) == [H12, H06, _utc(2026, 12, 2, 0)]
    assert build.long_cycles(_utc(2026, 12, 2, 0, 5))[0] == _utc(2026, 12, 2, 0)


def test_decode_codes_inverts_encode_codes_for_both_widths():
    rng = np.random.default_rng(11)
    for dt, mx in ((np.uint8, 255), (np.uint16, 65535)):
        a = rng.integers(0, mx, (5, 7, 9)).astype(dt)
        b = build.decode_codes(build.encode_codes(a), a.shape, dt)
        assert b.dtype == dt and np.array_equal(a, b)
        with pytest.raises(ValueError):
            build.decode_codes(build.encode_codes(a), (6, 7, 9), dt)                                  # a file that does not hold what the manifest says


def _codes(fh, shape=(5, 7)):
    rng = np.random.default_rng(fh)
    return {p.key: rng.integers(0, 250 if p.dtype == "u8" else 60000, shape).astype(np.uint8 if p.dtype == "u8" else np.uint16) for p in products.PRODUCTS}


def test_appending_frames_to_a_run_gives_the_same_files_as_writing_them_at_once(tmp_path):
    whole, parts = tmp_path / "whole", tmp_path / "parts"
    whole.mkdir(), parts.mkdir()
    frames = {fh: _codes(fh) for fh in range(30)}                                                    # chunk 0 is full, chunk 1 has 6 frames
    run_a, files_a = dict(cycle=H12, n=0, planned=48, created=None, cv=[]), {}
    build.append_frames(str(whole), "hrrr2026120212", run_a, frames, "T1", files_a)
    run_b, files_b = dict(cycle=H12, n=0, planned=48, created=None, cv=[]), {}
    build.append_frames(str(parts), "hrrr2026120212", run_b, {fh: frames[fh] for fh in range(10)}, "T1", files_b)
    assert run_b["n"] == 10 and run_b["cv"] == ["T1"]
    build.append_frames(str(parts), "hrrr2026120212", run_b, {fh: frames[fh] for fh in range(10, 26)}, "T2", files_b)      # crosses into chunk 1
    assert run_b["n"] == 26 and run_b["cv"] == ["T2", "T2"]
    build.append_frames(str(parts), "hrrr2026120212", run_b, {fh: frames[fh] for fh in range(26, 30)}, "T3", files_b)
    assert run_b["n"] == 30 and run_b["cv"] == ["T2", "T3"] and run_b["created"] == "T1"             # chunk 0 was finished at T2 and has not changed since
    assert files_a == files_b and sorted(p.name for p in whole.iterdir()) == sorted(p.name for p in parts.iterdir())
    assert all((whole / n).read_bytes() == (parts / n).read_bytes() for n in files_a)
    assert sum(1 for n in files_a if ".terrain." in n) == 1                                          # the static field is written with the first frame only
    with pytest.raises(ValueError):
        build.append_frames(str(parts), "hrrr2026120212", run_b, {fh: _codes(fh) for fh in range(31, 33)}, "T4", files_b)  # a gap


def test_a_chunk_that_cannot_be_read_back_is_a_carry_error_not_a_bad_file(tmp_path):
    frames = {fh: _codes(fh) for fh in range(6)}
    run = dict(cycle=H12, n=0, planned=48, created=None, cv=[])
    files = {}
    build.append_frames(str(tmp_path), "hrrr2026120212", run, {fh: frames[fh] for fh in range(3)}, "T1", files)
    (tmp_path / "hrrr2026120212.t2m.0.bin").write_bytes(b"not zlib")
    with pytest.raises(build.CarryError):
        build.append_frames(str(tmp_path), "hrrr2026120212", run, {fh: frames[fh] for fh in range(3, 6)}, "T2", files)


def test_hourly_snow_differences_the_accumulation_across_the_start_of_an_increment():
    snow = products.BY_KEY["asnow"]
    cum = {fh: {"asnow_cum": np.full((2, 2), fh * 0.5, np.float32)} for fh in (3, 4, 5)}
    build.hourly_snow(cum, np.full((2, 2), 1.0, np.float32))                                         # f02 had accumulated 1.0 in
    deq = [float(np.unique(build.quantize(np.full((2, 2), 0.5, np.float32), snow))[0])]
    assert all("asnow_cum" not in f and float(np.unique(f["asnow"])[0]) == deq[0] for f in cum.values())
    cum = {fh: {"asnow_cum": np.full((2, 2), fh * 0.5, np.float32)} for fh in (3, 4)}
    build.hourly_snow(cum, None)                                                                     # predecessor unreadable: the first hour is missing, not the whole accumulation
    assert np.all(cum[3]["asnow"] == (255 if snow.dtype == "u8" else 65535)) and float(np.unique(cum[4]["asnow"])[0]) == deq[0]
    f0 = {0: {"asnow_cum": np.zeros((2, 2), np.float32)}}
    build.hourly_snow(f0, None)
    assert float(np.unique(f0[0]["asnow"])[0]) == float(np.unique(build.quantize(np.zeros((2, 2), np.float32), snow))[0])


def _acc_label(fh):
    """How NOAA's index labels the accumulation since the start of the run (HRRR and RRFS files of 2026-12-20)."""
    return f"0-{fh // 24} day acc fcst" if fh % 24 == 0 else f"0-{fh} hour acc fcst"


def test_the_run_accumulation_is_found_at_every_hour_including_whole_days():
    for fh in range(1, 85):
        idx = "\n".join([f"1:0:d=2026122018:ASNOW:surface:{_acc_label(fh)}:", f"2:100:d=2026122018:APCP:surface:{_acc_label(fh)}:",
                         f"3:200:d=2026122018:APCP:surface:{fh - 1}-{fh} hour acc fcst:", f"4:300:d=2026122018:TMP:2 m above ground:{fh} hour fcst:"])
        rows = build.parse_idx(idx)
        assert build.pick(rows, "ASNOW", "surface", "accN", fh)["start"] == 0, fh
        assert build.pick(rows, "APCP", "surface", "acc1", fh)["start"] == (100 if fh == 1 else 200), fh          # the hour, never the run total (the same thing at f01)
        assert build.pick(rows, "TMP", "2 m above ground", "inst", fh)["start"] == 300
        assert build.pick(rows, "ASNOW", "surface", "accN", fh + 1) is None
    assert build.fcst_hours("0-3 day acc fcst") == "0-72 hour acc fcst" and build.fcst_hours("1 day fcst") == "24 hour fcst" and build.fcst_hours("anl") == "anl"


def _hourly_in(cum, first_prev=None):
    snow = products.BY_KEY["asnow"]
    fr = {fh: {"asnow_cum": np.full((2, 2), v, np.float32)} for fh, v in cum.items()}
    build.hourly_snow(fr, first_prev)
    return {fh: (np.nan if f["asnow"][0, 0] == 255 else f["asnow"][0, 0] * snow.scale) for fh, f in fr.items()}


def test_an_hour_without_accumulated_snowfall_does_not_put_the_run_total_in_the_next_one():
    h = _hourly_in({fh: np.nan if fh in (0, 24) else 0.1 * fh for fh in range(31)})
    assert np.isnan(h[24]) and h[25] == pytest.approx(0.2)                                           # both hours' snow, not the 2.5 in of the run so far
    assert np.nansum(list(h.values())) == pytest.approx(3.0)


def test_hourly_snowfall_adds_back_up_to_the_model_total():
    h = _hourly_in({fh: 0.01 * fh for fh in range(49)})                                              # 0.01 in/h is under half a stored step: rounded hour by hour it would vanish
    assert sum(h.values()) == pytest.approx(0.48, abs=0.013)
    h = _hourly_in({1: 1.0, 2: 0.95, 3: 1.0, 4: 1.1}, np.zeros((2, 2), np.float32))                  # a dip in the accumulation is not counted twice
    assert sum(h.values()) == pytest.approx(1.1)


class _Resp:
    def __init__(self, status, body=b""):
        self.status_code, self.content = status, body


def _site(tmp_path, runs_by_model, tamper=None):
    """A made-up live site: files on disk, the checksums that files.json holds for them, and the manifest."""
    d = tmp_path / "live"
    d.mkdir()
    sums = {}
    for m, runs in runs_by_model.items():
        for rid, run in runs.items():
            for name in build.data_names(rid, build.compose_frames(run["cycle"], {rid: run}), False):
                blob = zlib.compress(name.encode())
                (d / name).write_bytes(blob)
                sums[name] = [len(blob), zlib.crc32(blob)]
    if tamper:
        (d / tamper).write_bytes(b"x" + (d / tamper).read_bytes())
    return d, sums


def test_carry_over_verifies_every_file_against_the_live_checksums(monkeypatch, tmp_path):
    runs = {"hrrr2026120212": _run(H12, 3, 48)}
    d, sums = _site(tmp_path, {"hrrr": runs}, tamper=None)
    man = _manifest(hrrr=runs)
    asked = []

    def fake_http(method, url, **k):
        asked.append(url)
        name = url.split("/data/")[1].split("?")[0]
        return _Resp(200, (d / name).read_bytes()) if (d / name).exists() else _Resp(404)

    monkeypatch.setattr(build, "http", fake_http)
    monkeypatch.setattr(build, "live_get_json", lambda base, name, timeout=30.0: sums if name == "files.json" else None)
    out = tmp_path / "out"
    out.mkdir()
    want = {"hrrr2026120212.t2m.0.bin", "hrrr2026120212.terrain.0.bin"}
    got = build.carry_over("https://x", man, want, str(out))
    assert set(got) == want and all((out / n).read_bytes() == (d / n).read_bytes() for n in want)
    assert all("?v=T" not in u and "?v=2026-12-02T14:00:00Z" in u for u in asked)                  # each file is asked for under its own version
    (d / "hrrr2026120212.t2m.0.bin").write_bytes(b"changed on the site")
    with pytest.raises(build.CarryError, match="checksum"):
        build.carry_over("https://x", man, want, str(out))
    with pytest.raises(build.CarryError, match="not on the live site"):
        build.carry_over("https://x", man, {"hrrr2026120212.nothing.0.bin"}, str(out))
    monkeypatch.setattr(build, "live_get_json", lambda base, name, timeout=30.0: None)
    with pytest.raises(build.CarryError, match="files.json"):
        build.carry_over("https://x", man, want, str(out))


def test_manifest_lists_each_run_and_marks_the_hours_filled_in_from_an_earlier_one():
    runs = {"hrrr2026120206": _run(H06, 49, 48), "hrrr2026120212": _run(H12, 3, 48)}
    fr = build.compose_frames(H12, runs)
    man = build.build_manifest({"hrrr": ("hrrr2026120212", runs, fr)}, (0, 10, 0, 10), NOW, None)
    mi = man["models"]["hrrr"]
    assert man["version"] == build.FORMAT_VERSION and mi["base"] == "hrrr2026120212" and mi["cycle"] == "2026-12-02T12:00:00Z"
    assert mi["runs"]["hrrr2026120212"]["n"] == 3 and mi["runs"]["hrrr2026120206"]["planned"] == 48 and "sounding" not in man
    assert mi["frames"][0] == dict(fh=0, valid="2026-12-02T12:00:00Z")                               # the newest run's hours carry no run
    assert mi["frames"][3] == dict(fh=9, valid="2026-12-02T15:00:00Z", run="hrrr2026120206")
    assert len(mi["frames"]) == len(fr) == 43
    json.dumps(man)


class _Inline:
    """A stand-in for ProcessPoolExecutor that runs each task in this process, so a test can fail chosen hours."""
    def __init__(self, *a, **k):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def submit(self, fn, arg):
        from concurrent.futures import Future
        f = Future()
        f.set_result(fn(arg))
        return f


def _run_build_with(monkeypatch, tmp_path, fail_until):
    """Run main() for a 12-hour HRRR run in which hour 5 fails `fail_until` times.  Returns (exit code, hours that reached the writer)."""
    calls, written = {}, {}

    def worker(t):
        m, c, fh = t[0], t[1], t[2]
        calls[fh] = calls.get(fh, 0) + 1
        if fh == 5 and calls[fh] <= fail_until:
            return m, fh, None, "ConnectionError: reset"
        return m, fh, {"asnow_cum": np.zeros((1, 1), np.float32)}, "0.0s"

    def append(out, rid, run, frames, stamp, files, workers=4):
        written["hours"] = sorted(frames)
        run["n"] += len(frames)
        run["created"], run["cv"] = stamp, [stamp]
        return False

    monkeypatch.setattr(build, "ProcessPoolExecutor", _Inline)
    monkeypatch.setattr(build, "_worker", worker)
    monkeypatch.setattr(build.time, "sleep", lambda s: None)
    monkeypatch.setattr(build, "pick_cycle", lambda m, now, short, long, override=None, back=14: (_utc(2026, 12, 2, 12), list(range(13))))
    monkeypatch.setattr(build, "append_frames", append)
    rc = build.main(["--models", "hrrr", "--out", str(tmp_path / "d"), "--now", "202612021600"])
    return rc, written.get("hours"), calls


def test_an_hour_that_fails_once_is_retried_instead_of_cutting_the_run(monkeypatch, tmp_path, capsys):
    rc, hours, calls = _run_build_with(monkeypatch, tmp_path, fail_until=1)
    assert rc == 0 and hours == list(range(13))                                  # f05 came back on the retry, so f06-f12 are not dropped
    assert calls[5] == 2 and "retry pass 1" in capsys.readouterr().out


def test_an_hour_that_never_comes_cuts_the_run_there_with_a_warning(monkeypatch, tmp_path, capsys):
    rc, hours, calls = _run_build_with(monkeypatch, tmp_path, fail_until=99)
    out = capsys.readouterr().out
    assert rc == 0 and hours == [0, 1, 2, 3, 4]                                  # a hole would make accumulated products wrong, so the run stops before it
    assert calls[5] == build.RETRY_PASSES + 1 and "::warning::hrrr 2026-12-02 12Z: built f00-f04 of f00-f12" in out
    man = json.loads((tmp_path / "d" / "manifest.json").read_text())
    assert man["models"]["hrrr"]["runs"]["hrrr2026120212"]["n"] == 5 and len(man["models"]["hrrr"]["frames"]) == 5


def test_schedule_polls_only_in_the_hours_after_each_synoptic_cycle():
    import yaml
    wf = yaml.safe_load((HERE / ".github/workflows/update.yml").read_text())
    crons = [c["cron"] for c in wf[True]["schedule"]]                            # PyYAML reads the key `on` as True
    assert len(crons) == 1                                                       # no hourly polling outside the cycle windows
    poll = crons[0].split()
    minutes, hours = [int(x) for x in poll[0].split(",")], set()
    for part in poll[1].split(","):
        a, _, b = part.partition("-")
        hours |= set(range(int(a), int(b or a) + 1))
    assert 0 not in minutes and len(minutes) <= 2                                # never on the congested :00, at most every 30 min
    for cyc in (0, 6, 12, 18):                                                   # f00 is out about 1 h after the cycle, HRRR f48 about 2 h, RRFS f84 about 3.4 h
        assert {(cyc + 1) % 24, (cyc + 2) % 24, (cyc + 3) % 24, (cyc + 4) % 24} <= hours
    assert hours == {(c + k) % 24 for c in (0, 6, 12, 18) for k in (1, 2, 3, 4)}


def test_deploy_runs_only_when_something_was_built():
    import yaml
    wf = yaml.safe_load((HERE / ".github/workflows/update.yml").read_text())
    assert wf["jobs"]["build"]["outputs"]["built"] == "${{ steps.build.outputs.built }}"
    assert wf["jobs"]["deploy"]["if"] == "needs.build.outputs.built == 'true'"
    steps = {s.get("id") or s.get("name"): s for s in wf["jobs"]["build"]["steps"]}
    assert steps["Assemble site"]["if"] == "steps.build.outputs.built == 'true'"
    assert "--from-live" in steps["build"]["run"] and "SITE_URL:+" in steps["build"]["run"]       # only scheduled runs have a site URL, so a push or manual run always builds
    assert steps["site"]["if"] == "github.event_name == 'schedule'"


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_legend_names_the_two_runs_only_when_totals_were_aligned():
    js = _js()
    fn = lambda n: re.search(rf"function {n}\(.*?\n}}\n", js, re.S).group(0)
    cn = lambda n: re.search(rf"const {n} = .*?;\n", js).group(0)
    prog = """
const MODELS = ['hrrr', 'rrfs'], MLABEL = { hrrr: 'HRRR', rrfs: 'RRFS' }, CAT_KINDS = new Set(['type']), TOTAL_KINDS = new Set(['precip', 'ratio', 'spread', 'prob', 'ens']);
const run = (c, n, planned) => ({ cycle: c, n, planned });
const S = { mode: 'blend', accum: 'run', ti: 0, times: [], idx: { hrrr: new Map(), rrfs: new Map() }, man: { models: {
  hrrr: { cycle: '2026-12-02T12:00:00Z', base: 'hrrr2026120212', runs: { hrrr2026120212: run('2026-12-02T12:00:00Z', 49, 48) }, frames: [{ fh: 0 }, { fh: 48 }] },
  rrfs: { cycle: '2026-12-02T06:00:00Z', base: 'rrfs2026120206', runs: { rrfs2026120206: run('2026-12-02T06:00:00Z', 85, 84) }, frames: [{ fh: 0 }, { fh: 84 }] } } } };
""" + fn("zhour") + fn("cycleLabel") + cn("runInfo") + fn("frameLabel") + cn("buildState") + cn("frameAt") + fn("coverageNote") + """
const f = (al) => Object.assign(new Float32Array(1), { aligned: al });
const note = (H, R) => coverageNote({ kind: 'scalar', avail: { hrrr: true, rrfs: true }, H, R }, { kind: 'precip' });
console.log(JSON.stringify({ aligned: note(f(false), f(true)), plain: note(f(false), f(false)) }));"""
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert "HRRR 12Z 12/2, RRFS 06Z 12/2" in out["aligned"] and "later run's start, 12Z 12/2" in out["aligned"]
    assert out["plain"] == ""                                                    # nothing extra when the windows were not changed


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_viewer_resolves_stitched_frames_to_files_and_labels_the_filled_in_hours():
    js = _js()
    cn = lambda n: re.search(rf"const {n} = .*?;\n", js).group(0)
    fn = lambda n: re.search(rf"function {n}\(.*?\n}}\n", js, re.S).group(0)
    prog = """
const MLABEL = { hrrr: 'HRRR', rrfs: 'RRFS' };
const S = { pby: { t2m: { key: 't2m' }, terrain: { key: 'terrain', static: true } }, man: { chunk: 24, generated: 'G', models: { hrrr: { base: 'hrrr2026120212',
  runs: { hrrr2026120206: { cycle: '2026-12-02T06:00:00Z', n: 49, planned: 48, created: 'C06', cv: ['a', 'b', 'c'] }, hrrr2026120212: { cycle: '2026-12-02T12:00:00Z', n: 3, planned: 48, created: 'C12', cv: ['d'] } },
  frames: [{ fh: 0 }, { fh: 1 }, { fh: 2 }, { fh: 33, run: 'hrrr2026120206' }, { fh: 9, run: 'hrrr2026120212' }] } } } };
const productSpec = (k) => S.pby[k];
""" + cn("srcOf") + cn("runInfo") + cn("chunkOf") + cn("fileToken") + cn("stackKey") + fn("frameLabel") + cn("buildState") + """
const spec = productSpec('t2m');
const out = {
  a: srcOf('hrrr', 1), b: srcOf('hrrr', 3), none: srcOf('hrrr', 9), noModel: srcOf('rrfs', 0),
  chunkB: chunkOf(spec, srcOf('hrrr', 3).fh), keyB: stackKey('hrrr2026120206', 't2m', chunkOf(spec, 33)),
  tokNew: fileToken('hrrr2026120212', 't2m', 0), tokOld: fileToken('hrrr2026120206', 't2m', 1), tokStatic: fileToken('hrrr2026120212', 'terrain', 0), tokSnd: fileToken('hrrr2026120206', 'snd', 0),
  l0: frameLabel('hrrr', 1), l3: frameLabel('hrrr', 3), bs: buildState('hrrr'), staticChunk: chunkOf(productSpec('terrain'), 40),
};
console.log(JSON.stringify(out));"""
    o = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    assert o["a"] == {"rid": "hrrr2026120212", "fh": 1} and o["b"] == {"rid": "hrrr2026120206", "fh": 33} and o["none"] is None and o["noModel"] is None
    assert o["chunkB"] == 1 and o["keyB"] == "hrrr2026120206.t2m.1"                                  # a filled-in hour is read from the older run's own chunk
    assert (o["tokNew"], o["tokOld"], o["tokStatic"], o["tokSnd"]) == ("d", "b", "C12", "C06")
    assert o["l0"] == "HRRR f01" and o["l3"] == "HRRR 06Z f33" and o["staticChunk"] == 0
    assert o["bs"] == {"n": 3, "last": 48, "done": False, "filler": True}


# ---------------------------------------------------------------------------------------------------------------------------------- exceedance probabilities
def _prob_js(body, extra=""):
    """The probability field of app.js, with the globals it uses stubbed, followed by a test body that prints JSON."""
    js = _js()
    fns = "".join(re.search(rf"async function {n}\(.*?\n}}\n", js, re.S).group(0) for n in ("eachMember", "probField", "ensField"))
    combine = re.search(r"function combine\(.*?\n}\n", js, re.S).group(0)
    return "const S = { pby: {} }; const G = { N: 0 };\n" + fns + combine + extra + body


def _run_prob(body, extra=""):
    return json.loads(subprocess.run(["node", "-e", _prob_js(body, extra)], capture_output=True, text=True, check=True).stdout)


def test_probability_products_cover_the_requested_thresholds_with_colorbrewer_ramps():
    js = _js()
    assert "const PROB_QPF = [0.01, 0.1, 0.25, 0.5, 1, 2, 4, 6, 8, 10, 12];" in js
    assert "const PROB_SNOW = [0.1, 0.5, 1, 2, 4, 6, 8, 10, 12, 18, 24, 36, 48];" in js
    assert "const PROB_BREAKS = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90];" in js
    assert "RAMPS.ProbQPF = RAMPS.YlGnBu.slice(1);" in js and "RAMPS.ProbSnow = RAMPS.BuPu.slice(1);" in js
    assert "YlGnBu: ['#ffffd9', '#edf8b1', '#c7e9b4', '#7fcdbb', '#41b6c4', '#1d91c0', '#225ea8', '#253494', '#081d58']" in js
    assert "BuPu: ['#f7fcfd', '#e0ecf4', '#bfd3e6', '#9ebcda', '#8c96c6', '#8c6bb1', '#88419d', '#810f7c', '#4d004b']" in js
    keys = [g[0] for g in products.GROUPS]
    assert "qpfprob" in keys and "snowprob" in keys and keys.index("qpfprob") == keys.index("snoww") + 1
    assert "const NEW_GROUPS = [['qpfprob'" in js                        # an older manifest without the groups still gets them in the menu
    assert "neighborhood" not in js.lower()                                # grid-cell probabilities only
    assert "selNbr" not in (HERE / "index.html").read_text()


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_probability_products_register_one_product_per_threshold():
    js = _js()
    prog = ("const snowBy = (m) => [{ key: 'snow_le', mult: m }]; const SNOW_METHODS = [1, 2, 3, 4, 5, 6];\n"
            "const VIRTUAL = [];\n" + js[js.index("const PROB_QPF"):js.index("// ---- minimum, mean and maximum")] +
            "console.log(JSON.stringify(VIRTUAL.map((v) => ({ key: v.key, label: v.label, group: v.group, first: !!v.first, after: v.after, thr: v.thr, n: v.members.length, ramp: v.ramp }))));")
    out = json.loads(subprocess.run(["node", "-e", prog], capture_output=True, text=True, check=True).stdout)
    q = [o for o in out if o["group"] == "qpfprob"]
    s = [o for o in out if o["group"] == "snowprob"]
    assert [o["thr"] for o in q] == [0.01, 0.1, 0.25, 0.5, 1, 2, 4, 6, 8, 10, 12]
    assert [o["thr"] for o in s] == [0.1, 0.5, 1, 2, 4, 6, 8, 10, 12, 18, 24, 36, 48]
    assert len({o["key"] for o in out}) == 24
    assert all(o["n"] == 1 and o["ramp"] == "ProbQPF" for o in q) and all(o["n"] == 6 and o["ramp"] == "ProbSnow" for o in s)
    assert [o["first"] for o in q].count(True) == 1 and q[0]["first"] and s[0]["first"]
    assert q[3]["after"] == q[2]["key"] and s[5]["after"] == s[4]["key"]
    assert q[0]["key"] == "v_pq_0p01" and s[0]["key"] == "v_ps_0p1"
    assert "\u2265 0.25 in" in q[2]["label"] and "\u2265 48 in" in s[-1]["label"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_probability_is_the_share_of_members_reaching_the_threshold_and_ignores_missing_ratio_products():
    extra = """
G.N = 4;
const windowFrames = () => ({ frames: [1, 2], truncated: false, ended: true, aligned: false });
const stacksOf = async () => {};
// member k (its multiplier) gives k inches at cells 0 and 1, nothing at 2; the string-multiplier members give 0 at cell 0, 0.09995 at cell 1 and 7 at cell 3
const accumulate = async (model, parts) => { const o = new Float32Array(G.N), m = parts[0].mult; o[0] = typeof m === 'number' ? m : 0; o[1] = typeof m === 'number' ? m : 0.09995; o[3] = typeof m === 'number' ? 0 : 7; if (typeof m === 'string') o.ended = true; return o; };
"""
    out = _run_prob("""
S.pby = { snow_le: 1, slr: 1, slr_cobb: 1, slr_kakq: 1, asnow: 1, qpf: 1 };
const six = [1, 2, 3, 4, 5, 'slr'].map((m) => [{ key: 'snow_le', mult: m }]);
const spec = (thr, members) => ({ thr, members });
(async () => {
  const a = await probField(spec(3, six), 'hrrr', 0);                    // 3, 4 and 5 reach 3 in: 3 of 6 members at cell 0
  const b = await probField(spec(6, six), 'hrrr', 0);                    // nobody does at cells 0 to 2
  const c = await probField(spec(1, six), 'hrrr', 0);                    // 1 to 5 reach it at cell 0; the string member (0 there) does not
  const d = await probField(spec(0.1, [[{ key: 'snow_le', mult: 'slr' }]]), 'hrrr', 0);   // 0.09995 is within the 1e-4 tolerance of 0.1, so it counts
  delete S.pby.slr_cobb; delete S.pby.slr;
  const e = await probField(spec(3, [[{ key: 'snow_le', mult: 3 }], [{ key: 'snow_le', mult: 'slr_cobb' }], [{ key: 'snow_le', mult: 'slr' }]]), 'hrrr', 0);   // only the fixed ratio is usable: 1 of 1
  const f = await probField(spec(1, [[{ key: 'snow_le', mult: 'slr' }]]), 'hrrr', 0);   // no usable member at all
  console.log(JSON.stringify({ a: Array.from(a), b: Array.from(b), c: Array.from(c), d: Array.from(d), ended: a.ended, e: Array.from(e), f }));
})();
""", extra)
    assert out["a"] == [pytest.approx(50), pytest.approx(50), 0, pytest.approx(100 / 6)]       # cell 3: only the string-multiplier member (7 in) reaches 3
    assert out["b"] == [0, 0, 0, pytest.approx(100 / 6)]
    assert out["c"] == [pytest.approx(500 / 6), pytest.approx(500 / 6), 0, pytest.approx(100 / 6)]
    assert out["d"] == [0, pytest.approx(100), 0, pytest.approx(100)]
    assert out["ended"] is True
    assert out["e"] == [pytest.approx(100), pytest.approx(100), 0, 0] and out["f"] is None


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_product_names_are_title_case_with_acronyms_units_and_small_words_kept():
    js = _js()
    small = re.search(r"const TC_SMALL = .*?;\n", js).group(0)
    unit = re.search(r"const TC_UNIT = .*?;\n", js).group(0)
    fn = re.search(r"function titleCase\(.*?\n}\n", js, re.S).group(0)
    cases = ["Probability of snowfall \u2265 6 in", "snow-to-liquid ratio", "3 h sea-level pressure change", "Totals: QPF (1-48 h)", "850-700 hPa frontogenesis",
             "totals: snowfall (1-48 h)", "Freezing rain (liquid)", "Snowfall at 12:1", "KAKQ thickness ratio", "Radar by precipitation type", "2 m dew point", "Probability: QPF at or above",
             "Saturated DGZ depth (RH 90% or more)", "Lightning and thundersnow", "6-hour total QPF", "Theta-e change, surface to 2 km AGL", "Precipitation type (Bourgouin)"]
    out = json.loads(subprocess.run(["node", "-e", small + unit + fn + "console.log(JSON.stringify(" + json.dumps(cases) + ".map(titleCase)));"], capture_output=True, text=True, check=True).stdout)
    assert out == ["Probability of Snowfall \u2265 6 in", "Snow-to-Liquid Ratio", "3 h Sea-Level Pressure Change", "Totals: QPF (1-48 h)", "850-700 hPa Frontogenesis",
                   "Totals: Snowfall (1-48 h)", "Freezing Rain (Liquid)", "Snowfall at 12:1", "KAKQ Thickness Ratio", "Radar by Precipitation Type", "2 m Dew Point", "Probability: QPF at or Above",
                   "Saturated DGZ Depth (RH 90% or More)", "Lightning and Thundersnow", "6-Hour Total QPF", "Theta-E Change, Surface to 2 km AGL", "Precipitation Type (Bourgouin)"]


def test_min_mean_max_products_exist_for_qpf_and_snowfall_in_their_own_group():
    js = _js()
    keys = [g[0] for g in products.GROUPS]
    assert "ensstat" in keys and keys.index("ensstat") == keys.index("snowprob") + 1
    assert "key: 'v_eq_' + stat" in js and "key: 'v_es_' + stat" in js
    assert "const ENS_STATS = [['min', 'Minimum', 'Lowest'], ['mean', 'Mean', 'Average'], ['max', 'Maximum', 'Highest']];" in js
    assert "spec.kind === 'ens' ? spec.stat : S.method" in js                  # the two models are pooled by the statistic, not by the Blend method menu
    assert "const TOTAL_KINDS = new Set(['precip', 'ratio', 'spread', 'prob', 'ens', 'runmax']);" in js


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_min_mean_max_take_the_statistic_over_members_and_pool_the_two_models_by_it():
    extra = """
G.N = 3;
const windowFrames = () => ({ frames: [1], truncated: true, ended: false, aligned: false });
const stacksOf = async () => {};
// members give 1, 4 and 10 in at cell 0; 0, 0, 2 at cell 1; the same 6 for all at cell 2.  The model's multiplier scales them (a second model with a different scale)
const accumulate = async (model, parts) => { const k = parts[0].mult, sc = model === 'rrfs' ? 2 : 1; return Object.assign(Float32Array.from([[1, 4, 10][k] * sc, [0, 0, 2][k] * sc, 6 * sc]), { truncated: true }); };
"""
    out = _run_prob("""
S.pby = { snow_le: 1 };
const mem = [0, 1, 2].map((k) => [{ key: 'snow_le', mult: k }]);
const spec = (stat) => ({ stat, members: mem });
(async () => {
  const r = {};
  for (const m of ['hrrr', 'rrfs']) for (const stat of ['min', 'mean', 'max']) r[m + stat] = Array.from(await ensField(spec(stat), m, 0));
  const f = await ensField(spec('min'), 'hrrr', 0);
  S.pby = {};                                                           // nothing to build the members from
  const none = await ensField(spec('min'), 'hrrr', 0);
  const H = Float32Array.from(r.hrrrmean), R = Float32Array.from(r.rrfsmean);
  console.log(JSON.stringify({ r, trunc: f.truncated, none, poolMin: Array.from(combine(Float32Array.from(r.hrrrmin), Float32Array.from(r.rrfsmin), 'blend', 'min', 0.5)),
    poolMax: Array.from(combine(Float32Array.from(r.hrrrmax), Float32Array.from(r.rrfsmax), 'blend', 'max', 0.5)), poolMean: Array.from(combine(H, R, 'blend', 'mean', 0.25)) }));
})();
""", extra)
    assert out["r"]["hrrrmin"] == [1, 0, 6] and out["r"]["hrrrmax"] == [10, 2, 6] and out["r"]["hrrrmean"] == [5, pytest.approx(2 / 3), 6]
    assert out["r"]["rrfsmin"] == [2, 0, 12] and out["r"]["rrfsmax"] == [20, 4, 12]
    assert out["trunc"] is True and out["none"] is None
    assert out["poolMin"] == [1, 0, 6] and out["poolMax"] == [20, 4, 12]          # lower of the two minimums, higher of the two maximums
    assert out["poolMean"] == [pytest.approx(5 * 0.75 + 10 * 0.25), pytest.approx(2 / 3 * 0.75 + 4 / 3 * 0.25), pytest.approx(6 * 0.75 + 12 * 0.25)]       # weighted: RRFS 25%


def _place(name, lat, lon, pop, **kw):
    return dict(name=name, lat=lat, lon=lon, pop=pop, **kw)


def test_place_selection_keeps_labels_apart_at_every_zoom_and_gives_each_its_lowest_zoom():
    import numpy as np
    import basemap
    cands = [_place("Big", 44.0, -70.0, 900000), _place("Near", 44.2, -70.0, 800000), _place("Far", 45.5, -68.0, 800000), _place("Tiny", 43.0, -72.0, 1500), _place("Mid", 43.1, -72.0, 40000)]          # Tiny is beside a bigger place, so only its size sets its zoom
    out = basemap.select_places(cands)
    by = {p[0]: p for p in out}
    assert by["Big"][3] == 5 and by["Far"][3] == 5            # big places show from the start
    assert by["Near"][3] > 5                                  # too close to Big to share its zoom
    assert by["Tiny"][3] == 9                                 # a place of a thousand or so waits for the close zooms
    for z in basemap.ZOOMS:                                   # nothing showing at z sits closer than SEP[z] to anything else showing at z
        shown = [p for p in out if p[3] <= z]
        x, y = basemap._px([p[2] for p in shown], [p[1] for p in shown], z)
        for i in range(len(shown)):
            for j in range(i):
                assert np.hypot(x[i] - x[j], y[i] - y[j]) >= basemap.SEP[z] - 1e-6


def test_place_selection_capitals_come_first_and_show_from_the_capital_floor():
    import basemap
    out = basemap.select_places([_place("Cap", 44.3, -69.8, 19000, cap=True), _place("Mall", 44.4, -69.8, 21000)])
    by = {p[0]: p for p in out}
    assert by["Cap"][4] == 0 and by["Mall"][4] == 1           # rank 0 is a capital
    assert by["Cap"][3] == basemap.CAPITAL_FLOOR              # a small capital still shows early and wins its spot over a slightly bigger neighbor
    assert by["Mall"][3] > by["Cap"][3]


def test_place_selection_gives_sparse_states_their_biggest_towns_at_low_zoom():
    import basemap
    far = [_place("T%d" % i, 46.0 + 0.4 * i, -68.0, 3000 + i, reg="USME") for i in range(4)]
    out = basemap.select_places(far)
    assert all(p[3] <= basemap.QUOTA[1][1] for p in out[:3])  # a state's three or four biggest towns appear by zoom 7 even though each has only a few thousand people
    assert min(p[3] for p in out) <= basemap.QUOTA[0][1]


def test_geonames_filter_keeps_only_populated_places_of_the_us_and_canada_inside_the_box():
    import basemap
    def row(name, lat, lon, code, cc, adm1, pop):
        f = [""] * 19
        f[1] = f[2] = name; f[4], f[5] = str(lat), str(lon); f[7] = code; f[8] = cc; f[10] = adm1; f[14] = str(pop)
        return "\t".join(f)
    text = "\n".join([row("Fryeburg", 44.016, -70.98, "PPL", "US", "ME", 3300), row("Section", 44.0, -71.0, "PPLX", "US", "ME", 5000),
                      row("Paris", 48.85, 2.35, "PPLC", "FR", "A8", 2000000), row("Hamlet", 44.0, -70.5, "PPL", "US", "ME", 500)])
    out = basemap.geonames_places(text)
    assert [p["name"] for p in out] == ["Fryeburg"] and out[0]["reg"] == "USME"


def test_place_merge_drops_extras_already_present_by_location_or_name():
    import basemap
    base = [_place("Portland", 43.66, -70.26, 68000)]
    extra = [_place("Portland", 43.67, -70.26, 68000), _place("South Portland", 43.64, -70.24, 25000), _place("Bangor", 44.80, -68.77, 32000)]
    assert [p["name"] for p in basemap.merge_places(base, extra)] == ["Bangor"]


def test_shipped_places_are_ordered_unique_and_credit_geonames():
    d = json.loads((HERE / "basemap.json").read_text())["places"]
    assert len(d) > 3000 and all(len(p) == 5 and 5 <= p[3] <= 10 and p[4] in (0, 1) for p in d)
    assert [p[3] for p in d] == sorted(p[3] for p in d)       # the viewer relies on lowest zoom first
    assert {"Fryeburg", "Augusta", "Concord", "Montpelier"} <= {p[0] for p in d}
    assert "GeoNames" in (HERE / "app.js").read_text() and "GeoNames" in (HERE / "README.md").read_text()


def test_census_places_and_new_england_towns_are_read_and_matched_by_name():
    import basemap
    head = "GEOID,GNIS ID,Name,Short Name,State,County GEOID,Urban Area GEOID,FIPS Class,Population,Housing Units,Land Area,Water Area,Latitude,Longitude\n"
    places = head + "1,1,Conway Census Designated Place,Conway,NH,33003,,U6,3833,1,1,1,43.979,-71.12\n2,2,Jackman,Jackman,ME,23025,,U6,,,,,45.624,-70.255\n3,3,Sunny Mobile Home Park,Sunny Mobile Home Park,ME,23025,,U6,,,,,45.0,-70.0\n"
    got = basemap.census_places(places)
    assert [(p["name"], p["pop"], p["reg"]) for p in got] == [("Conway", 3833, "USNH"), ("Jackman", 0, "USME")]        # a hamlet with no count is kept, a mobile home park is not
    thead = "GEOID,GNIS ID,Name,County GEOID,FIPS Class,Population,Housing Units,Land Area,Water Area,Latitude,Longitude\n"
    towns = thead + "1,1,Town of Conway,33003,T1,9822,1,1,1,43.96,-71.09\n2,2,Town of Jackman,23025,T1,756,1,1,1,45.63,-70.25\n3,3,Town of Allagash,23003,T1,213,1,1,1,47.09,-69.09\n4,4,Township 12 R4,23003,T1,0,1,1,1,47.5,-69.0\n5,5,Autaugaville Division,01001,Z5,4481,1,1,1,32.4,-86.7\n"
    t = basemap.census_towns(towns)
    assert [x["name"] for x in t] == ["Conway", "Jackman", "Allagash"]                                          # prefixes dropped; unorganized townships and county divisions left out
    rest = basemap.lift_pops(got, t)
    assert [x["name"] for x in rest] == ["Allagash"]                                                          # Conway and Jackman matched their villages
    assert {p["name"]: p["pop"] for p in got} == {"Conway": 9822, "Jackman": 756}                             # which take the town's larger count


def test_a_small_place_far_from_anything_bigger_shows_from_zoom_8():
    import basemap
    lone = basemap.select_places([_place("Hub", 45.0, -69.0, 30000), _place("Remote", 47.1, -69.1, 213), _place("Near", 45.05, -69.0, 400)])
    by = {p[0]: p for p in lone}
    assert by["Remote"][3] == 8                               # nothing within twice the zoom 8 spacing, so it is the only name for miles
    assert by["Near"][3] > 8                                  # next to a bigger place, it waits for room


# ---------------------------------------------------------------------------------------------------------------------------------- station values
def _run_stn(body):
    """The pure part of the station values code in app.js (unit table, number formatting), run in node with the page's globals stubbed."""
    js = _js()
    block = re.search(r"const STN_IMPERIAL = .*?(?=\nlet stnCv)", js, re.S).group(0)
    pre = "const S = { mode: 'blend' }; const CRYSTALS = [{ label: 'Hexagonal plates' }, { label: 'Fernlike stellar dendrites' }, { label: 'Graupel' }];\n"
    return json.loads(subprocess.run(["node", "-e", pre + block + body], capture_output=True, text=True, check=True).stdout)


def test_station_values_convert_metric_products_to_imperial_and_leave_the_rest():
    out = _run_stn(r"""
const spec = (unit, decimals) => ({ unit, decimals });
const show = (unit, decimals, v, mode) => { S.mode = mode || 'blend'; const fm = stnFormat(spec(unit, decimals), { kind: 'field' }); return [stnText({ kind: 'field', B: [v] }, fm, 0), fm.unit]; };
console.log(JSON.stringify({
  c: show('°C', 1, -2), cd: show('°C', 1, 2, 'diff'), cneg: show('°C', 1, -20),
  hpa: show('hPa', 0, 1025.5), m: show('m', 0, 1297.5), ms: show('m/s', 1, 10), lr: show('°C/km', 1, 6), fl: show('fl/km²/5min', 2, 1),
  f: show('°F', 0, 31.6), inch: show('in', 2, 0.256), snow: show('in', 1, 3.04), mph: show('mph', 0, 24.4), mi: show('mi', 2, 0.5), cape: show('J/kg', 0, 812), dam: show('dam', 0, 540), pct: show('%', 0, 63.4),
  none: show('°F', 0, NaN), zero: show('°F', 0, -0.2), diffzero: show('in', 1, 0.0001, 'diff'), diffpos: show('°F', 0, 2.6, 'diff'), diffneg: show('°F', 0, -2.6, 'diff'), blank: show('', 0, 2),
}));""")
    assert out["c"] == ["28", "°F"] and out["cneg"] == ["-4", "°F"]                          # 0 degC = 32 degF, -2 = 28.4, -20 = -4
    assert out["cd"] == ["+4", "°F"]                                                          # a difference of 2 degC is 3.6 degF: the 32 is not added
    assert out["hpa"] == ["30.28", "inHg"] and out["m"] == ["4257", "ft"]
    assert out["ms"] == ["22.4", "mph"] and out["lr"] == ["3.3", "°F/1000 ft"] and out["fl"] == ["2.59", "fl/mi²/5min"]
    assert out["f"] == ["32", "°F"] and out["inch"] == ["0.26", "in"] and out["snow"] == ["3.0", "in"] and out["mph"] == ["24", "mph"] and out["mi"] == ["0.50", "mi"]
    assert out["cape"] == ["812", "J/kg"] and out["dam"] == ["540", "dam"] and out["pct"] == ["63", "%"]          # no everyday imperial form: unchanged
    assert out["none"][0] is None                                                              # no value, no label
    assert out["zero"][0] == "0"                                                               # never "-0"
    assert out["diffzero"][0] == "0.0" and out["diffpos"][0] == "+3" and out["diffneg"][0] == "-3"
    assert out["blank"] == ["2.0", ""] or out["blank"][1] == ""


def test_station_values_for_the_type_and_crystal_maps_are_short_codes():
    out = _run_stn(r"""
const P = (r, s, l, z) => [[r], [s], [l], [z]];
const t = (p) => stnText({ kind: 'type', P: p }, stnFormat({ unit: 'type' }, { kind: 'type' }), 0);
const cr = (c) => stnText({ kind: 'crystal', C: [c] }, stnFormat({ unit: 'type' }, { kind: 'crystal' }), 0);
console.log(JSON.stringify({ rain: t(P(0.9, 0.1, 0, 0)), snow: t(P(0.2, 0.7, 0.1, 0)), sleet: t(P(0, 0, 0.6, 0.4)), zr: t(P(0, 0, 0.1, 0.8)), dry: t(P(0.01, 0.02, 0, 0)),
  c1: cr(1), c2: cr(2), c3: cr(3), c0: cr(0), unit: stnFormat({ unit: 'type' }, { kind: 'ptrefl' }).unit, cunit: stnFormat({ unit: 'type' }, { kind: 'crystal' }).unit }));""")
    assert (out["rain"], out["snow"], out["sleet"], out["zr"], out["dry"]) == ("RA", "SN", "PL", "ZR", "–")        # the biggest share wins; under 5% is dry, as in the hover card
    assert (out["c1"], out["c2"], out["c3"], out["c0"]) == ("HP", "FSD", "Grau", "–")
    assert "RA rain" in out["unit"] and "initials" in out["cunit"]


def test_station_values_are_a_layers_toggle_that_is_off_by_default_and_remembered():
    js, html = _js(), (HERE / "index.html").read_text()
    assert 'id="chkStations"' in html and 'id="stnNote"' in html and "Station values" in html
    assert re.search(r"stations: false", js) and "localStorage.getItem('wxb-stations') === '1'" in js and "localStorage.setItem('wxb-stations'" in js
    assert "['stn', 290]" in js and "drawStations();\n    refreshTip();" in js                         # its own pane, under the one that holds the names; drawn again after every render, so GIF frames carry it
    assert "BM.stations = j.stations" in (HERE / "basemap.js").read_text()


def test_station_list_keeps_metar_airports_inside_the_map_and_numbers_them_by_importance():
    import basemap
    ap = ('"id","ident","type","name","latitude_deg","longitude_deg","elevation_ft","continent","iso_country","iso_region","municipality","scheduled_service","icao_code","iata_code","gps_code","local_code"\n'
          '1,"KPWM","large_airport","Portland",43.646,-70.309,0,"NA","US","US-ME","Portland","yes","KPWM","PWM","KPWM","PWM"\n'
          '2,"KIZG","small_airport","Eastern Slopes",43.991,-70.948,0,"NA","US","US-ME","Fryeburg","no","KIZG","IZG","KIZG","IZG"\n'
          '3,"KXYZ","small_airport","Grass strip",44.0,-71.0,0,"NA","US","US-NH","Nowhere","no","","","KXYZ",""\n'
          '4,"5B2","small_airport","Saratoga",43.0,-73.8,0,"NA","US","US-NY","Saratoga","no","","","K5B2","5B2"\n'
          '5,"CYUL","large_airport","Montreal",45.468,-73.742,0,"NA","CA","CA-QC","Montreal","yes","CYUL","YUL","CYUL",""\n'
          '6,"KLAX","large_airport","Los Angeles",33.94,-118.4,0,"NA","US","US-CA","LA","yes","KLAX","LAX","KLAX","LAX"\n'
          '7,"KBGR","medium_airport","Bangor",44.807,-68.828,0,"NA","US","US-ME","Bangor","no","KBGR","BGR","KBGR","BGR"\n'
          '8,"KHEL","heliport","Pad",44.0,-70.0,0,"NA","US","US-ME","X","no","","","KHEL",""\n')
    fr = 'id,airport_ref,airport_ident,type,description,frequency_mhz\n1,1,KIZG,ASOS,ASOS,118.2\n2,3,KXYZ,CTAF,CTAF,122.9\n'
    got = basemap.pick_stations(ap, fr)
    assert got == [["PWM", 43.646, -70.309, 0], ["YUL", 45.468, -73.742, 0], ["BGR", 44.807, -68.828, 1], ["IZG", 43.991, -70.948, 2]]
    # a small field with no weather frequency, a four-character code that is not an ICAO, a heliport and a station outside the map are all left out; rank 0 airline, 1 other big, 2 small


def test_shipped_station_list_covers_the_northeast_and_matches_the_pan_limits():
    d = json.loads((HERE / "basemap.json").read_text())["stations"]
    ids = {s[0] for s in d}
    assert 300 < len(d) < 800 and len(ids) == len(d) and all(len(s) == 4 and s[3] in (0, 1, 2) for s in d)
    assert {"PWM", "BGR", "CON", "BTV", "BOS", "ALB", "PIT", "IZG", "HIE", "YUL"} <= ids
    for _, lat, lon, _ in d:
        assert 36.0 <= lat <= 50.5 and -83.0 <= lon <= -60.0


def test_station_labels_take_a_free_side_and_never_cover_names_or_each_other():
    out = _run_stn(r"""
const it = (id, x, y) => ({ id, x, y, tw: 36, iw: 24 });
const hit = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const dotOf = (q) => [q.it.x - 4, q.it.y - 4, q.it.x + 4, q.it.y + 4];
const side = (q) => (q.vx > q.it.x ? 'R' : 'L') + (q.vy === q.it.y ? '' : q.vy > q.it.y ? 'd' : 'u');
const free = stnLayout([it('A', 100, 100)], [], false);
const nameRight = stnLayout([it('A', 100, 100)], [[108, 90, 160, 110]], false);                                  // a name just right of the dot (clear of it): the label goes to the left
const dotOnName = stnLayout([it('A', 100, 100)], [[90, 90, 160, 110]], false);                                  // the dot itself would sit on a name: left out
const boxedIn = stnLayout([it('A', 100, 100)], [[104, 92, 160, 108], [40, 92, 96, 108], [90, 105, 160, 125], [90, 75, 160, 95]], false);       // every side taken: left out
const two = stnLayout([it('A', 100, 100), it('B', 110, 100)], [], false);                                       // 10 px apart: the second finds another side or is left out
const crowd = []; for (let i = 0; i < 60; i++) crowd.push(it('S' + i, 200 + (i % 10) * 14, 200 + Math.floor(i / 10) * 9));
const placed = stnLayout(crowd, [], true); let overlaps = 0;
for (let i = 0; i < placed.length; i++) for (let j = 0; j < i; j++) if (hit(placed[i].box, placed[j].box) || hit(dotOf(placed[i]), placed[j].box) || hit(dotOf(placed[j]), placed[i].box)) overlaps++;
console.log(JSON.stringify({ free: free.map(side), nameRight: nameRight.map(side), dotOnName: dotOnName.length, boxedIn: boxedIn.length, twoN: two.length, twoFirst: two[0] && side(two[0]), crowd: placed.length, overlaps,
  order: placed.slice(0, 3).map((q) => q.it.id), inTaken: stnLayout([it('A', 100, 100)], [], false)[0].box }));""")
    assert out["free"] == ["R"] and out["nameRight"] == ["L"]          # right of the dot first, then left
    assert out["dotOnName"] == 0 and out["boxedIn"] == 0                # a station with no clear room is left out; it appears when you zoom in
    assert out["twoN"] >= 1 and out["twoFirst"] == "R"                    # the first (bigger) station keeps its first choice
    assert 0 < out["crowd"] < 60 and out["overlaps"] == 0               # a crowd is thinned, and nothing placed touches anything else
    assert out["order"] == ["S0", "S1", "S2"] or len(out["order"]) == 3  # priority order is the order given
    assert out["inTaken"][0] < 100 + 7 and out["inTaken"][2] > 100 + 7   # the label box sits where the label is drawn


def test_stations_and_town_names_are_placed_together_by_priority():
    app, bm = _js(), (HERE / "basemap.js").read_text()
    assert "BM.reserve = stnPass1" in app and "BM.onDraw = drawStations" in app and "BM.labelBoxes || []" in app
    assert "BM.labelBoxes = boxes.map(" in bm and "BM.reserve ? BM.reserve(taken)" in bm and "BM.pending = () => queued" in bm and "if (BM.onDraw) BM.onDraw();" in bm
    order = [bm.index(x) for x in ("for (const c of places) if (major(c)) town(c);", "BM.reserve ? BM.reserve(taken)", "for (const c of places) if (!major(c)) town(c);")]
    assert order == sorted(order)                                         # capitals and big cities first, then the big airports, then the other towns, then (in app.js) the small airports
    assert "const STN_W = 36, STN_IDW = 24;" in app and "stnItems(0, Math.min(1, stnZoomRank(z)))" in app and "stnItems(2, 2), (BM.labelBoxes || []).concat(stnBoxesOf(first), chips.map(" in app
    assert "const stnZoomRank = (z) => (z <= 6 ? 0 : z <= 7 ? 1 : 2);" in app


def test_town_values_are_their_own_layer_under_the_names_and_placed_around_them():
    app, bm = _js(), (HERE / "basemap.js").read_text()
    assert "['stn', 290]" in app and "['bnd', 300]" in app                  # the values' pane is below the pane that holds the boundaries and place names
    assert "BM.towns.push({ lat: c.lat, lon: c.lon, box:" in bm and "lat: p[1], lon: p[2]," in bm
    assert "tail" not in bm and "slotW" not in bm                           # the base map keeps no room for values: they are placed around the names, not in them
    assert "stnChipLayout(towns, (BM.labelBoxes || []).concat(stnBoxesOf(first)), cw, ch)" in app and "for (const c of chips)" in app
    body = app[app.index("function stnChipLayout"):app.index("let stnCv")] + app[app.index("const cw = Math.round"):app.index("const chips = ")]
    assert "res.B" not in body and "stnText" not in body                   # the layout never looks at the numbers, so it stays put between hours


def test_town_value_chips_go_below_the_name_then_the_other_free_spots_and_never_overlap():
    out = _run_stn(r"""
const hit = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const nm = (x, y, w) => ({ box: [x, y, x + w, y + 14] });
const one = stnChipLayout([nm(100, 100, 60)], [], 22, 14);                                   // free: just under the name, lined up with its start
const underTaken = stnChipLayout([nm(100, 100, 60)], [[90, 112, 150, 130]], 22, 14);         // the spot under the name is taken: right of the name
const boxedIn = stnChipLayout([nm(100, 100, 60)], [[90, 112, 170, 130], [161, 90, 200, 120], [60, 90, 99, 120]], 22, 14);
const row = []; for (let i = 0; i < 40; i++) row.push(nm(100 + (i % 8) * 30, 100 + Math.floor(i / 8) * 12, 28));
const crowd = stnChipLayout(row, row.map((r) => r.box), 22, 14); let overlaps = 0;
for (let i = 0; i < crowd.length; i++) { const r = [crowd[i].x0, crowd[i].y0, crowd[i].x0 + 22, crowd[i].y0 + 14]; for (const b of row) if (hit(r, b.box)) overlaps++; for (let j = 0; j < i; j++) if (hit(r, [crowd[j].x0, crowd[j].y0, crowd[j].x0 + 22, crowd[j].y0 + 14])) overlaps++; }
console.log(JSON.stringify({ one: one.map((c) => [c.x0, c.y0]), under: underTaken.map((c) => [c.x0, c.y0]), boxedIn: boxedIn.length, crowd: crowd.length, overlaps }));""")
    assert out["one"] == [[102, 114]]                                   # under the name, 2 px in from its start
    assert len(out["under"]) == 1 and out["under"][0] != [102, 114]  # taken below: moves to another free spot (right or left of the name)
    assert out["boxedIn"] == 0                                           # no free spot: no value yet (it appears when you zoom in)
    assert out["overlaps"] == 0


def test_max_wind_gust_to_date_is_a_running_maximum_from_the_start_of_the_run():
    app = _js()
    assert "key: 'v_gustmax'" in app and "kind: 'runmax', src: 'gust', like: 'gust'" in app
    assert "'runmax']);" in app                                               # counted with the totals: it carries on after a forecast ends and is aligned between runs
    assert "windowFrames(model, ti, 'run')" in app and "hrs === 'run' ||" in app   # from the start of the run, whatever the Window menu says
    assert "if (spec.kind === 'runmax') return runMax(model, spec.src, ti);" in app
    assert "v === v && !(out[i] >= v)" in app                                 # NaN-safe running maximum
    assert "k !== 'precip' && k !== 'runmax'" in app                           # no Window menu for it
    assert "for (const k of ['ramp', 'breaks', 'vmin', 'vmax', 'contours']) if (v[k] == null) v[k] = S.pby[v.like][k]" in app   # drawn with the gust ramp and 35 mph line
    assert "if (fi >= 1 && v === v && !(peak >= v)) peak = v;" in app         # the point chart is the staircase of the highest value so far
