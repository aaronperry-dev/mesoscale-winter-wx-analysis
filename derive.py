"""Turn decoded model fields into the map products.  Pure numpy: no network, no GRIB, so it can be tested with synthetic arrays.

Input arrays are 2-D (ny, nx) float32 on the model grid, with these keys (units as delivered by the GRIB files):

  surface:  mucape J/kg, ltng flashes/km2/5min, maxuvv m/s, refd263 dBZ (all optional), t2 K, d2 K (or rh2 %), ps Pa, zs m, u10 v10 gust m/s, mslp Pa, vis m, refc dBZ, pwat mm, snod m, fz m (0 degC isotherm),
            crain csnow cicep cfrzr (0/1 flags), apcp1 mm (last hour), asnow m (accumulated since the start of the run)
  levels:   T[p] K, RH[p] %, OM[p] microbar/s  for p in LEVELS;  Z[p] m for p in Z_LEVELS;  U[p], V[p] m/s (grid-relative) for p in UV_LEVELS
  lat:      latitude (deg) of every cell, needed for moist PV (optional: without it the MPV products are NaN)

Anything missing is treated as unavailable (NaN) rather than an error, except the temperature/humidity profile, which every diagnostic needs.
"""
from __future__ import annotations

import numpy as np

import thermo as th

LEVELS = list(range(1000, 499, -25))        # hPa, 1000 ... 500
Z_LEVELS = (1000, 850, 700, 500)
UV_LEVELS = (925, 850, 700, 500)
M_TO_FT = 3.28084
M_TO_IN = 39.3701
MM_TO_IN = 1.0 / 25.4
MS_TO_MPH = 2.23694


def _nan(like):
    return np.full(like.shape, np.nan, np.float32)


def _get(d, key, like):
    v = d.get(key)
    return _nan(like) if v is None else np.asarray(v, np.float32)


def derive(inp: dict, dx: float = 3000.0) -> dict:
    """Compute every product in products.PRODUCTS (except hourly asnow, which needs the previous frame) on the full input window."""
    t2 = np.asarray(inp["t2"], np.float32)
    ps = np.asarray(inp["ps"], np.float32) / 100.0
    zs = np.asarray(inp["zs"], np.float32)
    t2c = t2 - th.T0
    if inp.get("rh2") is not None:
        rh2 = np.asarray(inp["rh2"], np.float32)
    else:
        d2c = np.asarray(inp["d2"], np.float32) - th.T0
        rh2 = np.clip(100.0 * th.es_water(d2c) / th.es_water(t2c), 1.0, 100.0)
    d2c = (np.asarray(inp["d2"], np.float32) - th.T0) if inp.get("d2") is not None else t2c - (100 - rh2) / 5.0

    T = np.stack([np.asarray(inp["T"][p], np.float32) - th.T0 for p in LEVELS])
    RH = np.stack([np.asarray(inp["RH"][p], np.float32) for p in LEVELS])
    OM = np.stack([np.asarray(inp["OM"][p], np.float32) for p in LEVELS]) if inp.get("OM") else np.zeros_like(T)
    prof = th.build_profile(np.array(LEVELS, np.float32), T, RH, OM, ps, zs, t2c, rh2)

    out: dict[str, np.ndarray] = {}
    li = {p: i for i, p in enumerate(LEVELS)}
    above = lambda p: ps > (p + 1.0)                       # True where the pressure level is above ground

    f = lambda c: (c * 1.8 + 32.0).astype(np.float32)
    out["t2m"] = f(t2c)
    out["td2m"] = f(d2c)
    out["tw2m"] = f(prof["tw"][0])
    out["mslp"] = _get(inp, "mslp", t2) / 100.0
    out["terrain"] = (zs * M_TO_FT).astype(np.float32)

    for p, key in ((925, "t925"), (850, "t850"), (700, "t700")):
        out[key] = np.where(above(p), T[li[p]], np.nan).astype(np.float32)

    Z = inp.get("Z") or {}
    if all(k in Z for k in (1000, 850, 700, 500)):
        z1000, z850, z700, z500 = (np.asarray(Z[k], np.float32) for k in (1000, 850, 700, 500))
        out["thk1000500"] = (z500 - z1000) / 10.0
        out["thk1000850"] = z850 - z1000
        out["thk850700"] = np.where(above(850), z700 - z850, np.nan).astype(np.float32)
        out["lr_s7"] = th.lapse_rate(t2c, T[li[700]], zs, z700)
        out["lr_87"] = np.where(above(850), th.lapse_rate(T[li[850]], T[li[700]], z850, z700), np.nan).astype(np.float32)
        out["lr_75"] = th.lapse_rate(T[li[700]], T[li[500]], z700, z500)
    else:
        for k in ("thk1000500", "thk1000850", "thk850700", "lr_s7", "lr_87", "lr_75"):
            out[k] = _nan(t2)

    the850 = th.theta_e(T[li[850]], RH[li[850]], 850.0)
    the500 = th.theta_e(T[li[500]], RH[li[500]], 500.0)
    out["dthe"] = np.where(above(850), the500 - the850, np.nan).astype(np.float32)

    # melting layer and precipitation type
    out["fzlvl"] = _get(inp, "fz", t2) * M_TO_FT
    out["wbz"] = th.wetbulb_zero_agl(prof["tw"], prof["z"], zs) * M_TO_FT
    wn_t, wn_d = th.warm_nose(prof["t"], prof["dz"])
    out["wn_t"], out["wn_d"] = wn_t, wn_d * M_TO_FT
    b = th.bourgouin(prof)
    for k in ("rb_sn", "rb_pl", "rb_zr", "rb_ra", "metw", "retw"):
        out[k] = b[k]

    # snow growth
    pw_in = _get(inp, "pwat", t2) * MM_TO_IN
    d = th.dgz_stats(prof["t"], prof["rh"], prof["om"], prof["dz"], pw_in)
    out["dgz_depth"] = d["dgz_depth"] * M_TO_FT
    out["dgz_sat"] = d["dgz_sat"] * M_TO_FT
    out["dgz_rh"] = d["dgz_rh"]
    out["dgz_om"] = d["dgz_omega"]
    out["dgz_oprh"] = d["dgz_oprh"]
    out["pwat"] = pw_in

    # dynamics
    out["om700"] = np.where(above(700), OM[li[700]], np.nan).astype(np.float32)
    out["rh700"] = np.where(above(700), RH[li[700]], np.nan).astype(np.float32)
    U, V = inp.get("U") or {}, inp.get("V") or {}
    out["fgen"] = _nan(t2)
    out["ws850"] = _nan(t2)
    out["mpv87"] = _nan(t2)
    out["mpv75"] = _nan(t2)
    if all(p in U and p in V for p in (850, 700)):
        u = {p: np.asarray(U[p], np.float32) for p in UV_LEVELS if p in U and p in V}
        v = {p: np.asarray(V[p], np.float32) for p in UV_LEVELS if p in U and p in V}
        th_l = {p: th.theta(T[li[p]], float(p)) for p in (850, 700)}
        fg = th.frontogenesis(0.5 * (th_l[850] + th_l[700]), 0.5 * (u[850] + u[700]), 0.5 * (v[850] + v[700]), dx)
        out["fgen"] = np.where(above(850), fg, np.nan).astype(np.float32)
        out["ws850"] = np.where(above(850), np.hypot(u[850], v[850]) * MS_TO_MPH, np.nan).astype(np.float32)
        if inp.get("lat") is not None:
            lat = np.asarray(inp["lat"], np.float32)
            the = {p: th.theta_e(T[li[p]], RH[li[p]], float(p)) for p in (850, 700, 500)}
            out["mpv87"] = np.where(above(850), th.moist_pv(the[850], the[700], u[850], u[700], v[850], v[700], 850.0, 700.0, lat, dx), np.nan)
            if 500 in u:
                out["mpv75"] = np.where(above(700), th.moist_pv(the[700], the[500], u[700], u[500], v[700], v[500], 700.0, 500.0, lat, dx), np.nan)

    # horizontal temperature advection in the lowest 1 km or so: the cold-air-damming and warm-nose driver for freezing rain
    for k in ("tadv925", "tadv850", "tadv_925_850"):
        out[k] = _nan(t2)
    if all(p in U and p in V for p in (925, 850)):
        adv = {p: th.temp_advection(T[li[p]], U[p], V[p], dx) for p in (925, 850)}
        out["tadv925"] = np.where(above(925), adv[925], np.nan).astype(np.float32)
        out["tadv850"] = np.where(above(850), adv[850], np.nan).astype(np.float32)
        out["tadv_925_850"] = np.where(above(925), 0.5 * (adv[925] + adv[850]), np.nan).astype(np.float32)

    # model sounding for the clicked-point Skew-T: pressure-level temperature and dew point, plus winds (earth-relative) at the levels that have them
    out["snd_ps"] = ps.astype(np.float32)
    out["snd_t2"], out["snd_d2"] = t2c.astype(np.float32), d2c.astype(np.float32)
    td_lev = th.dewpoint_from_rh(T, RH)
    for k, p in enumerate(LEVELS):
        under = ~above(p)
        out[f"snd_t{p}"] = np.where(under, np.nan, T[k]).astype(np.float32)
        out[f"snd_d{p}"] = np.where(under, np.nan, np.minimum(td_lev[k], T[k])).astype(np.float32)
    rot = inp.get("rot")
    u10s, v10s = _get(inp, "u10", t2), _get(inp, "v10", t2)
    for tag, uu, vv in [("s", u10s, v10s)] + [(str(p), U.get(p), V.get(p)) for p in UV_LEVELS]:
        if uu is None or vv is None or rot is None:
            ue = ve = _nan(t2)
        else:
            ue, ve = th.grid_to_earth(np.asarray(uu, np.float32), np.asarray(vv, np.float32), rot)
            if tag != "s":
                ok = above(int(tag))
                ue, ve = np.where(ok, ue, np.nan), np.where(ok, ve, np.nan)
        out[f"snd_u{tag}"], out[f"snd_v{tag}"] = np.asarray(ue, np.float32), np.asarray(ve, np.float32)

    # wind, visibility, radar, snow depth
    u10, v10 = _get(inp, "u10", t2), _get(inp, "v10", t2)
    out["wind10"] = np.hypot(u10, v10) * MS_TO_MPH
    out["gust"] = _get(inp, "gust", t2) * MS_TO_MPH
    out["vis"] = np.minimum(_get(inp, "vis", t2) / 1609.344, 10.0)
    out["refc"] = _get(inp, "refc", t2)
    out["snod"] = _get(inp, "snod", t2) * M_TO_IN

    # precipitation
    flags = [np.nan_to_num(_get(inp, k, t2)) > 0.5 for k in ("crain", "csnow", "cicep", "cfrzr")]
    out["ptype"] = (flags[0] * 1 + flags[1] * 2 + flags[2] * 4 + flags[3] * 8).astype(np.uint8).astype(np.float32)
    qpf = np.nan_to_num(_get(inp, "apcp1", t2)) * MM_TO_IN
    nb = np.maximum(sum(f_.astype(np.float32) for f_ in flags), 1.0)
    out["qpf"] = qpf
    out["snow_le"] = np.where(flags[1], qpf / nb, 0.0).astype(np.float32)
    out["sleet_le"] = np.where(flags[2], qpf / nb, 0.0).astype(np.float32)
    out["zr_le"] = np.where(flags[3], qpf / nb, 0.0).astype(np.float32)
    for k in ("ra", "sn", "pl", "zr"):
        out[f"snd_rb_{k}"] = out[f"rb_{k}"]
    out["snd_qpf"] = qpf
    out["mucape"] = _get(inp, "mucape", t2)
    out["ltng"] = _get(inp, "ltng", t2)
    out["maxuvv"] = _get(inp, "maxuvv", t2)
    out["refd263"] = np.maximum(_get(inp, "refd263", t2), -20.0)
    out["zr_ice"] = th.ice_flat(t2c, d2c, out["wind10"] / MS_TO_MPH, ps, out["zr_le"])
    out["slr"] = th.kuchera_slr(prof["t"])
    out["slr_cobb"] = th.cobb_slr(prof["t"], prof["rh"], prof["om"], prof["dz"])
    out["slr_kakq"] = th.kakq_slr(out["thk850700"])
    out["bb_ht"] = th.melting_level(prof["t"], prof["z"]) * M_TO_FT
    out["wchill"] = th.wind_chill_f(out["t2m"], out["wind10"])
    ctt = th.cloud_top_temp(prof["t"], prof["rh"], prof["dz"])
    out["ctt"] = f(ctt)
    # freezing drizzle / non-classical freezing rain rule of thumb (WPC-HMT Winter Weather Experiment 2025 discusses the cloud-top ice-nucleation threshold):
    # cold, saturated surface, no warm layer aloft, and a cloud top too warm for ice.  2 = warmer than -6 C (ice unlikely), 1 = -6 to -10 C (marginal)
    with np.errstate(invalid="ignore"):
        base = (prof["t"][0] <= 0.0) & np.isnan(out["bb_ht"]) & (prof["rh"][0] >= 90.0) & ~np.isnan(ctt)
        out["fzdz"] = np.where(base & (ctt > -6.0), 2, np.where(base & (ctt > -10.0), 1, 0)).astype(np.float32)
    # rule-of-thumb banding checklist: how many of four ingredients are present (each is a rough threshold, not a calibrated probability)
    with np.errstate(invalid="ignore"):
        out["band_n"] = ((out["fgen"] >= 5.0).astype(np.float32) + (out["dgz_sat"] >= 3000.0) + (out["dgz_om"] <= -10.0) + (out["mpv75"] <= 0.25))
    out["asnow_cum"] = np.nan_to_num(_get(inp, "asnow", t2)) * M_TO_IN
    return {k: np.asarray(v, np.float32) for k, v in out.items()}
