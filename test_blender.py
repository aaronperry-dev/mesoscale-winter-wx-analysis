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
