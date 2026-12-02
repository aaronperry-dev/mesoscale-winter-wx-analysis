"""Winter-weather thermodynamics for gridded model data (numpy/scipy only, no I/O).

Everything here works on whole grids at once.  A *profile* is a stack of arrays with shape (L, ny, nx): index 0 is the
surface, then the pressure levels upward.  Pressure levels that lie below ground are collapsed onto the surface (zero-
thickness layers), so every column has the same number of layers and no per-column loops are needed.

Units: pressure hPa, temperature degC, height m, energy J/kg, omega microbar/s (negative = rising air).
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage

from products import CRYSTAL_CODE as CC

G = 9.80665
RD = 287.04
T0 = 273.15
ENERGY = G / T0          # J/kg per (degC * m)


# ----------------------------------------------------------------------------------------------- humidity
def es_water(tc):
    """Saturation vapor pressure over water (hPa), Bolton (1980)."""
    return 6.112 * np.exp(17.67 * tc / (tc + 243.5))


def es_ice(tc):
    """Saturation vapor pressure over ice (hPa)."""
    return 6.112 * np.exp(22.46 * tc / (tc + 272.62))


def rh_ice(tc, rh):
    """Relative humidity (%) with respect to ice, from RH w.r.t. water.  Equal to RH at or above 0 degC."""
    ratio = np.where(tc < 0, es_water(tc) / es_ice(np.minimum(tc, 0.0)), 1.0)
    return rh * ratio


def wetbulb(tc, rh, p):
    """Wet-bulb temperature (degC).  Stull (2011) first guess refined by Newton steps on the psychrometer equation."""
    rh = np.clip(rh, 0.5, 100.0)
    e = rh / 100.0 * es_water(tc)
    tw = (tc * np.arctan(0.151977 * np.sqrt(rh + 8.313659)) + np.arctan(tc + rh) - np.arctan(rh - 1.676331)
          + 0.00391838 * rh ** 1.5 * np.arctan(0.023101 * rh) - 4.686035)
    for _ in range(3):
        a = 6.6e-4 * (1.0 + 1.15e-3 * tw)
        f = es_water(tw) - a * p * (tc - tw) - e
        fp = es_water(tw) * 17.67 * 243.5 / (tw + 243.5) ** 2 + a * p
        tw = tw - f / fp
    return np.minimum(tw, tc).astype(np.float32)


def theta_e(tc, rh, p):
    """Equivalent potential temperature (K), Bolton (1980) eq. 43."""
    tk = tc + T0
    e = np.clip(rh, 0.5, 100.0) / 100.0 * es_water(tc)
    r = 0.622 * e / (p - e)
    tl = 1.0 / (1.0 / (tk - 55.0) - np.log(np.clip(rh, 0.5, 100.0) / 100.0) / 2840.0) + 55.0
    return (tk * (1000.0 / (p - e)) ** (0.2854 * (1.0 - 0.28 * r)) * np.exp(r * (1.0 + 0.81 * r) * (3376.0 / tl - 2.54))).astype(np.float32)


# ----------------------------------------------------------------------------------------------- profile
def build_profile(p_lev, t_lev, rh_lev, om_lev, psfc, zsfc, t2, rh2):
    """Assemble the (L, ny, nx) profile described in the module docstring.

    p_lev: 1-D pressure levels (hPa, any order); t_lev, rh_lev, om_lev: (nl, ny, nx); psfc (hPa), zsfc (m), t2 (degC), rh2 (%): (ny, nx).
    Returns a dict with p, t, rh, om, z (m MSL), dz (m, layer below each level; dz[0] = 0), tw.
    """
    order = np.argsort(-np.asarray(p_lev, dtype=np.float64))
    p_lev = np.asarray(p_lev, dtype=np.float32)[order]
    t_lev, rh_lev, om_lev = t_lev[order], rh_lev[order], om_lev[order]
    nl = len(p_lev)
    ny, nx = psfc.shape
    valid = p_lev[:, None, None] < (psfc[None] - 1.0)
    p = np.empty((nl + 1, ny, nx), np.float32)
    t = np.empty_like(p)
    rh = np.empty_like(p)
    om = np.zeros_like(p)
    p[0], t[0], rh[0] = psfc, t2, rh2
    p[1:] = np.where(valid, p_lev[:, None, None], psfc[None])
    t[1:] = np.where(valid, t_lev, t2[None])
    rh[1:] = np.where(valid, rh_lev, rh2[None])
    om[1:] = np.where(valid, om_lev, 0.0)
    e = np.clip(rh, 0.5, 100.0) / 100.0 * es_water(t)
    q = 0.622 * e / (p - 0.378 * e)
    tv = (t + T0) * (1.0 + 0.61 * q)
    dz = np.zeros_like(p)
    dz[1:] = RD / G * 0.5 * (tv[:-1] + tv[1:]) * np.log(p[:-1] / p[1:])
    z = zsfc[None] + np.cumsum(dz, axis=0)
    tw = wetbulb(t, rh, p)
    return dict(p=p, t=t, rh=rh, om=om, z=z.astype(np.float32), dz=dz, tw=tw, valid=valid, order=order)


def _segments(a, b, dz):
    """Split each linear layer a->b (thickness dz) at its zero crossing.

    Returns ((sign_lo, area_lo), (sign_hi, area_hi)); areas are in degC*m, sign is +1/-1/0.  Non-crossing layers put everything in the lo segment.
    """
    cross = (a * b) < 0
    denom = np.where(cross, a - b, 1.0)
    f = np.where(cross, a / denom, 1.0)
    s_mid = np.sign(a + b)
    area_mid = 0.5 * (np.abs(a) + np.abs(b)) * dz
    sign_lo = np.where(cross, np.sign(a), s_mid)
    area_lo = np.where(cross, 0.5 * np.abs(a) * f * dz, area_mid)
    sign_hi = np.where(cross, np.sign(b), 0.0)
    area_hi = np.where(cross, 0.5 * np.abs(b) * (1.0 - f) * dz, 0.0)
    return (sign_lo, area_lo), (sign_hi, area_hi)


def melt_refreeze(tw, dz):
    """Wet-bulb melting and refreezing energies for Bourgouin-type precipitation-type diagnosis.

    Returns dict(surfw, pe, ne_hw) in degC*m: surface-based warm layer, elevated warm area (summed over layers above the surface warm layer), and the
    sub-freezing area between the surface (or the top of the surface warm layer) and the top of the highest warm layer.
    """
    L = tw.shape[0]
    shape = tw.shape[1:]
    in_run = tw[0] > 0
    surfw = np.zeros(shape, np.float32)
    pe = np.zeros(shape, np.float32)
    ne = np.zeros(shape, np.float32)
    ne_hw = np.zeros(shape, np.float32)
    for i in range(1, L):
        for sgn, area in _segments(tw[i - 1], tw[i], dz[i]):
            pos = (sgn > 0) & (area > 0)
            neg = (sgn < 0) & (area > 0)
            surfw += np.where(in_run & pos, area, 0.0)
            warm_aloft = (~in_run) & pos
            pe += np.where(warm_aloft, area, 0.0)
            ne_hw = np.where(warm_aloft, ne, ne_hw)
            in_run = in_run & ~neg
            ne += np.where(neg, area, 0.0)
    return dict(surfw=surfw, pe=pe, ne_hw=ne_hw)


def prob_ice(t, rh, dz, rh_min=75.0, min_depth=1000.0, max_gap=1500.0):
    """Probability (0-100) that ice nuclei are active, after Birk et al. (2021).

    A saturated layer (RH w.r.t. ice > 75 %) at least 1 km deep can produce precipitation; the coldest temperature in it sets the probability.  A dry
    gap deeper than 1.5 km cuts the column off, so cloud above it is ignored.
    """
    L = t.shape[0]
    shape = t.shape[1:]
    rhi = rh_ice(t, rh)
    run_depth = np.zeros(shape, np.float32)
    run_min = np.full(shape, np.inf, np.float32)
    gap = np.zeros(shape, np.float32)
    seen = np.zeros(shape, bool)
    connected = np.ones(shape, bool)
    best = np.full(shape, np.inf, np.float32)
    for i in range(L):
        sat = rhi[i] >= rh_min
        d = dz[i]
        ending = (~sat) & (run_depth > 0)
        good = ending & (run_depth >= min_depth) & connected
        best = np.where(good, np.minimum(best, run_min), best)
        seen |= ending
        run_depth = np.where(sat, run_depth + d, 0.0)
        run_min = np.where(sat, np.minimum(run_min, t[i]), np.inf)
        gap = np.where(sat, 0.0, np.where(seen, gap + d, 0.0))
        connected &= ~(gap > max_gap)
    good = (run_depth >= min_depth) & connected
    best = np.where(good, np.minimum(best, run_min), best)
    tc = np.where(np.isfinite(best), best, 0.0)
    mid = -0.065 * tc ** 4 - 3.1544 * tc ** 3 - 56.414 * tc ** 2 - 449.6 * tc - 1308.0
    pi = np.where(tc <= -15.0, 100.0, np.where(tc >= -7.0, 0.0, mid))
    pi = np.where(np.isfinite(best), pi, 0.0)
    return np.clip(pi, 0.0, 100.0).astype(np.float32)


def bourgouin(prof):
    """Revised Bourgouin (Birk et al. 2021) wet-bulb precipitation-type probabilities (%) plus the melting/refreezing energies (J/kg)."""
    tw, dz = prof["tw"], prof["dz"]
    en = melt_refreeze(tw, dz)
    metw = (en["surfw"] + en["pe"]) * ENERGY
    retw = en["ne_hw"] * ENERGY
    ice = prob_ice(prof["t"], prof["rh"], dz)
    fz_i = np.clip(-2.21 * retw + 0.2 * metw + 458.0, 0.0, 100.0)
    fz_i = np.where(metw < 5.0, fz_i * 0.2 * metw, fz_i)
    pl_i = np.where(metw > 0, np.clip(2.3 * retw - 42.0 * np.log(metw + 1.0) + 3.0, 0.0, 100.0), 0.0)
    sn_i = np.clip(1540.0 * np.exp(-0.29 * metw), 0.0, 100.0)
    fz = np.clip((100.0 - ice) + ice / 100.0 * fz_i, 0.0, 100.0)
    sfc_cold = tw[0] <= 0.0
    out = dict(
        rb_sn=ice / 100.0 * sn_i,
        rb_pl=ice / 100.0 * pl_i,
        rb_zr=np.where(sfc_cold, fz, 0.0),
        rb_ra=np.where(sfc_cold, 0.0, fz),
        metw=metw, retw=retw, ice=ice,
    )
    return {k: v.astype(np.float32) for k, v in out.items()}


def warm_nose(t, dz):
    """Elevated warm layer (dry-bulb > 0 degC above a sub-freezing level).  Returns (max temperature degC, depth m); NaN where there is none."""
    L = t.shape[0]
    shape = t.shape[1:]
    cold_below = t[0] <= 0
    tmax = np.full(shape, -np.inf, np.float32)
    depth = np.zeros(shape, np.float32)
    for i in range(1, L):
        a, b = t[i - 1], t[i]
        cold_below = cold_below | (a <= 0)
        warm = (b > 0) & cold_below
        tmax = np.where(warm, np.maximum(tmax, b), tmax)
        both_pos = (a > 0) & (b > 0)
        cross = (a * b) < 0
        frac_pos = np.where(both_pos, 1.0, np.where(cross, np.where(b > 0, b / np.where(cross, b - a, 1.0), a / np.where(cross, a - b, 1.0)), 0.0))
        depth += np.where(cold_below, frac_pos * dz[i], 0.0)
    has = np.isfinite(tmax) & (depth > 0)
    return np.where(has, tmax, np.nan).astype(np.float32), np.where(has, depth, np.nan).astype(np.float32)


def wetbulb_zero_agl(tw, z, zsfc):
    """Height (m AGL) of the lowest wet-bulb 0 degC crossing above a warm surface; 0 where the surface wet-bulb is already <= 0; capped at the profile top."""
    L = tw.shape[0]
    found = tw[0] <= 0
    h = np.zeros(tw.shape[1:], np.float32)
    for i in range(1, L):
        a, b = tw[i - 1], tw[i]
        cross = (~found) & (a > 0) & (b <= 0)
        zc = z[i - 1] + (z[i] - z[i - 1]) * a / np.where(cross, a - b, 1.0)
        h = np.where(cross, zc - zsfc, h)
        found |= cross
    top = z[-1] - zsfc
    return np.where(found, h, top).astype(np.float32)


def dgz_stats(t, rh, om, dz, pw_in, lo=-18.0, hi=-12.0, sat_rh=90.0):
    """Dendritic growth zone (-18 to -12 degC) diagnostics.

    Returns depth (m), saturated depth (m, RH >= 90 %), mean RH (%), depth-weighted mean omega (microbar/s) and OPRH = omega * PW(in) * RH(0-1),
    the omega-precipitable-water-RH product some WFOs map (more negative = better snow growth).  NaN where the layer is absent.
    """
    shape = t.shape[1:]
    depth = np.zeros(shape, np.float32)
    sat = np.zeros(shape, np.float32)
    rh_w = np.zeros(shape, np.float32)
    om_w = np.zeros(shape, np.float32)
    for i in range(1, t.shape[0]):
        a, b = t[i - 1], t[i]
        span = np.abs(b - a)
        inside = np.abs(np.clip(b, lo, hi) - np.clip(a, lo, hi))
        same = span < 1e-6
        frac = np.where(same, ((a >= lo) & (a <= hi)).astype(np.float32), inside / np.where(same, 1.0, span))
        d = frac * dz[i]
        rm = 0.5 * (rh[i - 1] + rh[i])
        omm = 0.5 * (om[i - 1] + om[i])
        depth += d
        sat += np.where(rm >= sat_rh, d, 0.0)
        rh_w += d * rm
        om_w += d * omm
    has = depth > 1.0
    safe = np.where(has, depth, 1.0)
    rh_m = np.where(has, rh_w / safe, np.nan)
    om_m = np.where(has, om_w / safe, np.nan)
    oprh = om_m * pw_in * rh_m / 100.0
    return dict(dgz_depth=np.where(has, depth, 0.0), dgz_sat=sat, dgz_rh=rh_m, dgz_omega=om_m, dgz_oprh=oprh)


def kuchera_slr(t, lo=3.0, hi=35.0):
    """Kuchera snow-to-liquid ratio from the warmest temperature (degC) between the surface and 500 hPa.

    12 + 2*(271.16 - Tmax) when Tmax > 271.16 K, otherwise 12 + (271.16 - Tmax) (Kuchera 2004; written out as Eq. 5 of Filipiak et al., submitted to JGR Atmospheres,
    which matches these coefficients).  Tmax is the warmest temperature in the lowest 500 hPa; the clamp to [3, 35] is this tool's choice.
    """
    tmax = np.max(t, axis=0) + T0
    slr = np.where(tmax > 271.16, 12.0 + 2.0 * (271.16 - tmax), 12.0 + (271.16 - tmax))
    return np.clip(slr, lo, hi).astype(np.float32)


# ----------------------------------------------------------------------------------------------- dynamics
def omega_from_w(w_ms, t_c, p_hpa):
    """Pressure velocity (microbar/s) from geometric vertical velocity w (m/s, up positive): omega = -rho g w."""
    rho = p_hpa * 100.0 / (RD * (t_c + T0))
    return (-rho * G * w_ms * 10.0).astype(np.float32)          # Pa/s -> microbar/s is x10


def theta(tc, p):
    return ((tc + T0) * (1000.0 / p) ** 0.2854).astype(np.float32)


def frontogenesis(th, u, v, dx=3000.0, sigma=3.0):
    """Petterssen 2-D frontogenesis (K / 100 km / 3 h) of potential temperature th for the horizontal wind (u, v), on a grid with spacing dx (m).

    Inputs are Gaussian-smoothed (sigma in grid cells) first.  u, v must be in the same (grid) coordinates as the derivatives.  The grid is y-up.

    Frontogenesis is a gradient of a gradient, so it is very sensitive to the smoothing.  On a real HRRR 925 hPa hour the extreme values fall by about 30 percent going from
    sigma 2 to 3 cells, 50 percent at 4 and 75 percent at 6, with the pattern itself staying put (correlation 0.96-0.99 between neighbouring settings).  3 cells (9 km on the
    3 km grids) keeps real fronts and bands and removes most of the terrain-scale noise that sigma 2 leaves in the 925 hPa field.
    """
    th, u, v = (ndimage.gaussian_filter(x.astype(np.float64), sigma, mode="nearest") for x in (th, u, v))
    dthy, dthx = np.gradient(th, dx)
    duy, dux = np.gradient(u, dx)
    dvy, dvx = np.gradient(v, dx)
    mag = np.sqrt(dthx ** 2 + dthy ** 2)
    mag = np.where(mag < 1e-9, np.nan, mag)
    f = -(dthx ** 2 * dux + dthx * dthy * (dvx + duy) + dthy ** 2 * dvy) / mag
    return (np.nan_to_num(f) * 1e5 * 10800.0).astype(np.float32)


def convergence(u, v, dx=3000.0, sigma=3.0):
    """Horizontal convergence (-div V, 1e-5 per second; positive = air piling together, which is lift) of the wind (u, v) on a grid with spacing dx (m).

    The wind is Gaussian-smoothed first (sigma in grid cells; 3 cells is about 9 km on the 3 km grids), because a squall line is a line of convergence some
    10 to 30 km wide and a raw 3 km field is mostly terrain and noise.  The grid is y-up.
    """
    u, v = (ndimage.gaussian_filter(np.nan_to_num(np.asarray(x, np.float64)), sigma, mode="nearest") for x in (u, v))
    return (-(np.gradient(u, dx, axis=1) + np.gradient(v, dx, axis=0)) * 1e5).astype(np.float32)


def rh_from_t_td(t_f, td_f):
    """Relative humidity (percent) from temperature and dew point, both in degF (Magnus formula over water)."""
    tc, tdc = (np.asarray(t_f, np.float64) - 32.0) / 1.8, (np.asarray(td_f, np.float64) - 32.0) / 1.8
    es = lambda x: np.exp(17.625 * x / (243.04 + x))
    return np.clip(100.0 * es(tdc) / es(tc), 0.0, 100.0).astype(np.float32)


def ice_risk(tsfc_f, t2_f, td_f, wind_mph, qpf_in, rain, zr, vis_mi, snow_in=None):
    """Frost and black ice risk level, 0-4, for one forecast hour (all temperatures degF).  NaN where the surface temperature is missing.

      1 low        surface at or below 32 F and within 3 F of the 2 m dew point: damp enough that frost or a thin film of ice is possible
      2 moderate   surface at or below 32 F and at or below the dew point (+0.5 F), wind 12 mph or less: moisture is condensing or depositing on a frozen surface
      3 high       surface at or below 32 F and rain or drizzle is falling (at least 0.004 in in the hour), or dense freezing fog (visibility 1/2 mile or less, RH 95 percent or more)
      4 extreme    surface at or below 32 F and the model's freezing-rain flag is on with precipitation: glaze
    Levels 1 and 2 are left out where the model has 2 inches of snow or more on the ground (snow_in): there its surface is the snowpack, not pavement.
    The model's skin temperature stands in for the road surface; the rules know nothing of road treatment, traffic, sun on pavement, bridges, or how wet the road already was
    from earlier hours.
    """
    ts, td = np.asarray(tsfc_f, np.float32), np.asarray(td_f, np.float32)
    frozen = ts <= 32.0
    wet = np.nan_to_num(qpf_in) >= 0.004
    fog = (np.nan_to_num(np.asarray(vis_mi, np.float32), nan=10.0) <= 0.5) & (rh_from_t_td(t2_f, td_f) >= 95.0)
    lvl = np.zeros(ts.shape, np.float32)
    bare = np.ones(ts.shape, bool) if snow_in is None else np.nan_to_num(np.asarray(snow_in, np.float32)) < 2.0
    lvl = np.where(frozen & bare & (ts <= td + 3.0), 1.0, lvl)
    lvl = np.where(frozen & bare & (ts <= td + 0.5) & (np.nan_to_num(wind_mph) <= 12.0), 2.0, lvl)
    lvl = np.where(frozen & ((np.asarray(rain, bool) & wet) | fog), 3.0, lvl)
    lvl = np.where(frozen & np.asarray(zr, bool) & wet, 4.0, lvl)
    return np.where(np.isnan(ts) | np.isnan(td), np.nan, lvl).astype(np.float32)


def lapse_rate(t_lo, t_hi, z_lo, z_hi):
    """Environmental lapse rate (degC/km) between two levels; positive = temperature falls with height."""
    dzk = (z_hi - z_lo) / 1000.0
    return np.where(dzk > 0.05, (t_lo - t_hi) / np.where(dzk > 0.05, dzk, 1.0), np.nan).astype(np.float32)


# ----------------------------------------------------------------------------------------------- snow-to-liquid ratio, melting level, moist PV
# Layer snow ratio by temperature (degC): the Cobb and Waldstreicher 2011 table as documented in the NWS MDL SLR write-up (copied from an earlier
# project of yours; re-check the numbers against the paper before relying on them).
COBB_T_C = np.array([-300, -30, -28, -26, -24, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0, 1, 300], np.float32)
COBB_LSR = np.array([7.2, 7.2, 6.8, 7, 8.8, 12, 18, 23, 26, 22.5, 17.5, 12, 9.5, 9, 8.5, 7, 3, 0, 0], np.float32)
# NWS Wakefield (KAKQ) local study: a linear fit of snow-to-water ratio to the 850-700 hPa thickness (m), SLR = -0.1621 * dz + 257.98 (Eq. 4 of Filipiak et al.,
# submitted to JGR Atmospheres, which says it is the version in NBM 4.1): confirmed.
KAKQ_A, KAKQ_B = -0.1621, 257.98


def cobb_slr(t, rh, om, dz, lo=3.0, hi=30.0, rhi_min=90.0):
    """Cobb and Waldstreicher style snow-to-liquid ratio from a padded profile (L, ny, nx), surface at index 0.

    Each layer gets a ratio from its mean temperature (COBB_LSR).  Only layers saturated with respect to ice (RHi >= 90 %) count.  They are weighted as in the published
    algorithm (Cobb and Waldstreicher 2005; written out as Eqs. 7 and 8 of Filipiak et al., submitted to JGR Atmospheres, for the NBM 4.1 version):

        WF  = w * (w / wmax)**2 * depth        w = layer-mean upward motion, wmax = the strongest ascent among the saturated layers of the column
        SLR = sum(SLR(T) * WF) / sum(WF)

    so the layer with the strongest ascent dominates (the weight grows as the cube of the ascent).  Where nothing is rising the saturated layers are averaged by depth,
    and where nothing is saturated the surface temperature sets the ratio.  Approximation: 25 hPa levels and the model's omega, not the operational algorithm's own
    sounding processing.  Clamped to [lo, hi].
    """
    shape = t.shape[1:]
    lsr_l, w_l, d_l = [], [], []
    wmax = np.zeros(shape, np.float32)
    for i in range(1, t.shape[0]):
        d = dz[i]
        tm = 0.5 * (t[i - 1] + t[i])
        rm = 0.5 * (rh[i - 1] + rh[i])
        rhi = np.where(tm < 0, rm * es_water(tm) / es_ice(np.minimum(tm, 0.0)), rm)
        sat = (rhi >= rhi_min) & (d > 1.0)
        w = np.maximum(-0.5 * (om[i - 1] + om[i]), 0.0) * sat
        wmax = np.maximum(wmax, w)
        lsr_l.append(np.interp(tm, COBB_T_C, COBB_LSR).astype(np.float32))
        w_l.append(w.astype(np.float32))
        d_l.append(np.where(sat, d, 0.0).astype(np.float32))
    num = np.zeros(shape, np.float32)
    den = np.zeros(shape, np.float32)
    num_s = np.zeros(shape, np.float32)
    den_s = np.zeros(shape, np.float32)
    inv = np.where(wmax > 0, 1.0 / np.where(wmax > 0, wmax, 1.0), 0.0)
    for lsr, w, d in zip(lsr_l, w_l, d_l):
        wf = w * (w * inv) ** 2 * d
        num += wf * lsr
        den += wf
        num_s += d * lsr
        den_s += d
    surf = np.interp(t[0], COBB_T_C, COBB_LSR)
    slr = np.where(den > 0, num / np.where(den > 0, den, 1.0), np.where(den_s > 0, num_s / np.where(den_s > 0, den_s, 1.0), surf))
    return np.clip(slr, lo, hi).astype(np.float32)


def kakq_slr(thk_850_700, lo=3.0, hi=40.0):
    """Snow-to-liquid ratio from the 850-700 hPa thickness (m), the linear relation of the NWS Wakefield local study; NaN where 850 hPa is underground."""
    return np.clip(KAKQ_A * thk_850_700 + KAKQ_B, lo, hi).astype(np.float32)


def melting_level(t, z):
    """Height (m MSL) of the highest level where the temperature falls through 0 degC with height: the radar bright band sits at or a little below it.

    NaN where there is no warm layer under cold air (snow all the way down, or above freezing through 500 hPa).
    """
    h = np.full(t.shape[1:], np.nan, np.float32)
    for i in range(1, t.shape[0]):
        a, b = t[i - 1], t[i]
        cross = (a > 0) & (b <= 0)
        zc = z[i - 1] + (z[i] - z[i - 1]) * a / np.where(cross, a - b, 1.0)
        h = np.where(cross, zc, h)
    return h


def moist_pv(the_lo, the_hi, u_lo, u_hi, v_lo, v_hi, p_lo, p_hi, lat, dx=3000.0, sigma=2.0):
    """Moist potential vorticity (PVU) of the layer between two pressure levels (p_lo > p_hi, hPa), from the layer-mean wind and equivalent potential temperature.

    MPV = -g [ (f + zeta) dthe/dp - dv/dp dthe/dx + du/dp dthe/dy ],  1 PVU = 1e-6 K m2 kg-1 s-1.  Negative values mean the layer is unstable to
    slantwise motion (conditional symmetric instability), which is what makes bands narrower and stronger.  Winds are grid-relative like the derivatives.
    Layer estimate only: with levels 150-200 hPa apart it smooths out thin unstable sheets.
    """
    g = lambda x: ndimage.gaussian_filter(np.asarray(x, np.float64), sigma, mode="nearest")
    the = g(0.5 * (the_lo + the_hi))
    um, vm = g(0.5 * (u_lo + u_hi)), g(0.5 * (v_lo + v_hi))
    dp = (p_hi - p_lo) * 100.0                                   # Pa, negative
    dthe_dp = g(the_hi - the_lo) / dp
    du_dp, dv_dp = g(u_hi - u_lo) / dp, g(v_hi - v_lo) / dp
    dthe_dy, dthe_dx = np.gradient(the, dx)
    dum_dy, _ = np.gradient(um, dx)
    _, dvm_dx = np.gradient(vm, dx)
    zeta = dvm_dx - dum_dy
    f = 2.0 * 7.292e-5 * np.sin(np.radians(lat.astype(np.float64)))
    mpv = -G * ((f + zeta) * dthe_dp - dv_dp * dthe_dx + du_dp * dthe_dy)
    return (mpv * 1e6).astype(np.float32)


def wind_chill_f(t_f, wind_mph):
    """NWS wind chill (degF) for air at or below 50 degF and wind of 3 mph or more; otherwise the air temperature."""
    v = np.maximum(wind_mph, 0.0) ** 0.16
    wc = 35.74 + 0.6215 * t_f - 35.75 * v + 0.4275 * t_f * v
    return np.where((t_f <= 50.0) & (wind_mph >= 3.0), wc, t_f).astype(np.float32)


def cloud_top_temp(t, rh, dz, rh_min=90.0):
    """Temperature (degC) at the highest saturated level (RH >= 90 %) of a padded profile, surface at index 0; NaN where no level is saturated.

    Only the column up to the top level supplied (500 hPa) is searched, so a deep cloud reports the temperature at 500 hPa, which is colder than any
    ice-nucleation threshold anyway.  Cloud top this warm or warmer than about -10 degC is where ice is scarce and freezing drizzle becomes possible.
    """
    top = np.full(t.shape[1:], np.nan, np.float32)
    for i in range(t.shape[0]):
        sat = (rh[i] >= rh_min) & ((dz[i] > 1.0) if i else True)
        top = np.where(sat, t[i], top)
    return top.astype(np.float32)


# ----------------------------------------------------------------------------------------------- ice accretion and advection
RHO_ICE_RATIO = 1.0 / 0.917          # depth of ice per depth of liquid water frozen


def ice_flat(t_c, td_c, wind_ms, p_hpa, zr_in):
    """Flat-surface ice accretion (inches per hour) from one hour of freezing rain.  AN APPROXIMATION, not the operational FRAM.

    A wet surface held at 0 degC loses heat to the air by convection and evaporation.  The fraction of the falling water that
    freezes is that heat loss divided by the latent heat the water has to give up, capped at 1:

        convective   Qh = hc * (0 - T)                  hc = 5.7 + 3.8 * wind10   (W/m2/K, wind in m/s; flat-plate value)
        evaporative  Qe = hc * (Lv * 0.622 / (cp * p)) * (es(0 degC) - e_air)      Lewis relation, e_air from the dew point
        latent need  Qf = rho_w * Lf * rate             (92.8 W/m2 for each mm/h)

    Ignored: long-wave and solar exchange, the sensible heat the drops carry (they arrive near the wet-bulb temperature), runoff,
    tree and wire geometry (elevated objects collect more ice than a flat surface), and sub-hourly changes of rate.  Zero at or above
    0 degC.  Winds are the model 10 m wind, which is stronger than at the surface and than in a sheltered spot.
    """
    t_c = np.asarray(t_c, np.float64)
    rate = np.maximum(np.asarray(zr_in, np.float64), 0.0) * 25.4                       # mm/h of liquid
    hc = 5.7 + 3.8 * np.maximum(np.nan_to_num(np.asarray(wind_ms, np.float64)), 0.0)
    td = np.minimum(np.asarray(td_c, np.float64), t_c)
    de = np.maximum(es_water(0.0) - es_water(td), 0.0)
    q_loss = hc * (np.maximum(-t_c, 0.0) + (2.5e6 * 0.622 / (1005.0 * np.asarray(p_hpa, np.float64))) * de)
    q_need = 1000.0 * 3.34e5 * rate / 1000.0 / 3600.0
    frac = np.where(q_need > 0, np.clip(q_loss / np.where(q_need > 0, q_need, 1.0), 0.0, 1.0), 0.0)
    frac = np.where(t_c < 0.0, frac, 0.0)
    return (frac * np.maximum(np.asarray(zr_in, np.float64), 0.0) * RHO_ICE_RATIO).astype(np.float32)


def temp_advection(t_c, u, v, dx=3000.0, sigma=10.0):
    """Horizontal temperature advection, -V.grad(T), in degF per 3 h (negative = cold advection).  Advection is a regional (synoptic and mesoalpha) quantity, so the temperature and wind are smoothed over sigma = 10 cells (30 km, features of about 100 km survive): at 3 km the low-level gradients are terrain noise and give advections several times too large.  u, v are grid-relative m/s on a y-up grid."""
    t, u, v = (ndimage.gaussian_filter(np.asarray(x, np.float64), sigma, mode="nearest") for x in (t_c, u, v))
    dty, dtx = np.gradient(t, dx)
    return (-(u * dtx + v * dty) * 1.8 * 10800.0).astype(np.float32)


def grid_to_earth(u, v, theta):
    """Rotate grid-relative winds to east/north components.  theta (radians) is the convergence angle of the Lambert grid, n * (lon - lov), positive east of the central meridian."""
    return u * np.cos(theta) + v * np.sin(theta), v * np.cos(theta) - u * np.sin(theta)


def dewpoint_from_rh(tc, rh):
    """Dew point (degC) from temperature and relative humidity with respect to water (Bolton inverse)."""
    e = np.maximum(np.asarray(rh, np.float64), 0.5) / 100.0 * es_water(np.asarray(tc, np.float64))
    x = np.log(e / 6.112)
    return (243.5 * x / (17.67 - x)).astype(np.float32)


# ----------------------------------------------------------------------------------------------- snow crystal habit
# The habit of an ice crystal growing from vapor depends mainly on the temperature it grows at, and on how supersaturated the air is: temperature picks plate-like or columnar
# growth, supersaturation adds structure (Nakaya 1954; Kobayashi 1961; Magono and Lee 1966; Libbrecht 2005).  The zones below follow the cloud-tunnel results of Takahashi et al.
# (1991, at water saturation): plates warmer than -4.0 degC, columns -4.0 to -8.1, plates -8.1 to about -22, with the most developed branching at -14.2 (Takahashi 2014).
# Colder than -22 degC the laboratory papers disagree.  Takahashi (1991) and Libbrecht (2005) report columns, but Bailey and Hallett (2004, 2009), working in air at atmospheric pressure
# and checking against aircraft and ground observations, find plate-like crystals, plates and plate-like polycrystals from -20 to about -40 degC with columns only a small
# fraction, and a shift to columns and bullet rosettes just colder than -40; Hueholt et al. (2022) adopt that.  I follow Bailey and Hallett: plate-like to -40, columnar beyond.
# Their polycrystals are not a class here, so the plate-like polycrystals of -22 to -40 show up as plates (low supersaturation) and sector plates (higher), the closest classes.
#
# The vertical axis here is s, the fraction of the way from ice saturation (0) to water saturation (1) at the layer's temperature.  The laboratory diagrams run on past water
# saturation, and the real dendrites and fernlike crystals need that (Hueholt et al.: roughly 101.5 % relative to water, or the tunnel's ventilated crystals at about 0.15 g/m3 over ice),
# but air that holds cloud droplets sits at about water saturation, so s = 1 is as far as a model column goes and the high-s thresholds are a proxy for "at or near water saturation".
# The boundaries in s are my reading of the published diagrams, not a fit to observations.
HABIT_T = (-4.0, -6.0, -8.1, -22.4, -40.0)      # zone edges, degC: warm plates | needles and columns | hollow columns | plates | plate-like polycrystals | cold columns
DENDRITE_T = (-18.0, -12.0)                    # branched growth, side-branched in Hueholt et al.: -12 to -18 (Takahashi: sectors outside -12.5 to -16.3 at water saturation)
FERN_T = (-15.0, -13.5)                        # fernlike, dense side-branches: -13.8 to -14.5 at water saturation, best developed at -14.2 (Takahashi 2014)
# relative mass growth rate at a fixed supersaturation (two peaks, near -6 for needles and columns and near -15 for plates and dendrites, a dip near -10, slow when very cold).
# Shaped after the mass-growth-versus-temperature curves of Takahashi et al. (1991); the numbers are my approximation.
GROWTH_T = np.array([-60, -40, -30, -26, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0], np.float32)
GROWTH_R = np.array([0.15, 0.3, 0.5, 0.7, 1.0, 1.3, 1.9, 2.8, 2.8, 1.8, 0.9, 1.2, 1.6, 1.2, 0.7, 0.2], np.float32)
RV = 461.5                                     # J/kg/K, water vapor


def ice_supersaturation(tc, rh):
    """(s, excess): s is the fraction of the way from ice saturation (0) to water saturation (1) for air at tc (degC) with relative humidity rh (% with respect to water),
    clipped to 0..1; excess is the vapor density above ice saturation in g/m3 (0 where the air is not supersaturated).  Only meaningful below 0 degC."""
    tc = np.asarray(tc, np.float64)
    esw = es_water(tc)
    esi = es_ice(np.minimum(tc, 0.0))
    de = np.clip(np.asarray(rh, np.float64), 0.0, 100.0) / 100.0 * esw - esi         # hPa
    s = np.clip(de / np.maximum(esw - esi, 1e-3), 0.0, 1.0)
    excess = np.maximum(de, 0.0) * 100.0 / (RV * (tc + T0)) * 1000.0
    return s.astype(np.float32), excess.astype(np.float32)


def habit_class(tc, s):
    """Crystal habit class code (products.CRYSTAL_CODE, 1-12) for growth at temperature tc (degC) and ice supersaturation fraction s (0 = ice saturated, 1 = water saturated).

    Capped columns are not here: they are a growth-history class (see snow_crystal)."""
    tc, s = np.broadcast_arrays(np.asarray(tc, np.float32), np.asarray(s, np.float32))
    pick = lambda edges, codes: np.select([s < e for e in edges], [CC[k] for k in codes[:-1]], CC[codes[-1]])
    e0, e1, e2, e3, e4 = HABIT_T
    in_d = (tc >= DENDRITE_T[0]) & (tc <= DENDRITE_T[1])
    in_f = (tc >= FERN_T[0]) & (tc <= FERN_T[1])
    plate_hi = np.where(in_f & (s >= 0.93), CC["fern_dendrite"], np.where(in_d, CC["stellar_dendrite"], CC["stellar_plate"]))
    plate = np.where(s >= 0.80, plate_hi, pick((0.40, 0.60, 0.80), ("hex_plate", "sector_plate", "stellar_plate", "stellar_plate")))
    out = np.where(tc > e0, pick((0.35, 0.75), ("hex_plate", "simple_star", "stellar_dendrite")),
          np.where(tc > e1, pick((0.30, 0.55), ("simple_prism", "solid_column", "needle")),
          np.where(tc > e2, pick((0.30, 0.65), ("simple_prism", "solid_column", "hollow_column")),
          np.where(tc > e3, plate,
          np.where(tc > e4, pick((0.50,), ("hex_plate", "sector_plate")),                                       # plate-like polycrystals, Bailey and Hallett
                   pick((0.30, 0.65, 0.90), ("simple_prism", "solid_column", "hollow_column", "bullet_rosette")))))))
    return out.astype(np.uint8)


def snow_crystal(t, rh, dz, rhi_min=90.0, share_min=0.45, gr_path=None, sn_path=None, gr_share=0.30, gr_min=0.02, cap_classes=("hollow_column", "needle")):
    """Dominant snow crystal habit of each column of a padded profile (L, ny, nx), surface at index 0 (see build_profile).

    Every layer below 0 degC is given a habit from its mean temperature and ice supersaturation (habit_class).  Layers are weighted by the vapor they have to give: the excess
    vapor density over ice saturation, times the layer depth, times a relative growth rate that peaks in the two classic growth zones (GROWTH_R), so a saturated dendritic
    growth zone outweighs a deeper but slower layer.  The class with the largest total weight wins.  Where no layer is supersaturated, layers that are nearly saturated with
    respect to ice (RHi at or above rhi_min) are weighted by depth alone, so a cloud at ice saturation still reports plates or prisms.  The weight is spread over the layers of
    the whole column up to the top of the profile (500 hPa).

    Capped columns record a growth history, a column that grows in one layer and gets plates on its ends in another (Magono and Lee 1966; Libbrecht 2005).  They replace the
    winner when columnar growth in the -4 to -8 degC column zone (hollow columns or needles, the forms that need real supersaturation) and growth in the -8 to -22 degC plate zone each hold at
    least share_min (45%) of the total weight, i.e. when the two histories are about even.  It is a heuristic: a column profile carries no parcel trajectory.  On HRRR and RRFS profiles
    from the November 12-13, 2026 nor'easter a 35% share with solid columns included called 13% of the snow cells capped columns, which is far more than their real frequency;
    this setting gives about 2%.

    Graupel is a rimed class, not a place on the diagram (Magono and Lee 1966, class R, graupel-like snow): a crystal that collects enough supercooled droplets stops looking like
    its habit.  Habit diagrams cannot say that, but the model's own hydrometeors can: when gr_path (the column graupel, kg/m2) is at least gr_min and at least gr_share of
    gr_path + sn_path (graupel plus snow), the column is called graupel and keeps the growth temperature and supersaturation of the habit it would otherwise have had.  Without
    those two fields (older data, or a model run without graupel output) no cell is called graupel.  Lightly rimed crystals keep their habit.

    Returns dict(cry, cry_t, cry_s): the class code (0 where the column has no layer to grow crystals), the weighted mean temperature (degC) and the weighted mean ice
    supersaturation fraction (0-1, returned as percent of the way to water saturation) of the layers that grew the winning habit.
    """
    L = t.shape[0]
    shape = t.shape[1:]
    nc = len(CC)
    J, I = np.indices(shape)
    acc = {k: (np.zeros((nc + 1,) + shape, np.float32), np.zeros((nc + 1,) + shape, np.float32), np.zeros((nc + 1,) + shape, np.float32)) for k in ("main", "fall")}
    plate_w = np.zeros(shape, np.float32)
    col_w = np.zeros(shape, np.float32)
    cols = np.array([CC[k] for k in cap_classes])                               # columnar habits that need real supersaturation, not the plain prism of a weak one
    for i in range(1, L):
        d = dz[i]
        tm = 0.5 * (t[i - 1] + t[i])
        rm = np.clip(0.5 * (rh[i - 1] + rh[i]), 0.0, 100.0)
        ok = (d > 1.0) & (tm < 0.0)
        s, excess = ice_supersaturation(tm, rm)
        rate = np.interp(tm, GROWTH_T, GROWTH_R).astype(np.float32)
        w_main = np.where(ok, excess * d * rate, 0.0).astype(np.float32)
        rhi = rh_ice(np.minimum(tm, 0.0), rm)
        w_fall = np.where(ok & (rhi >= rhi_min), d * rate * 1e-3, 0.0).astype(np.float32)
        cls = habit_class(tm, s).astype(np.intp)
        cls_f = habit_class(tm, np.zeros_like(s)).astype(np.intp)
        for name, w, c, sv in (("main", w_main, cls, s), ("fall", w_fall, cls_f, np.zeros_like(s))):
            W, WT, WS = acc[name]
            W[c, J, I] += w
            WT[c, J, I] += w * tm
            WS[c, J, I] += w * sv
        plate_w += np.where((tm <= HABIT_T[2]) & (tm > HABIT_T[3]), w_main, 0.0)
        col_w += np.where((tm <= HABIT_T[0]) & (tm > HABIT_T[2]) & np.isin(cls, cols), w_main, 0.0)
    W, WT, WS = acc["main"]
    tot = W.sum(axis=0)
    use_main = tot > 0.05                                                  # g/m2 x relative rate: any real supersaturation at all
    Wf, WTf, WSf = acc["fall"]
    W, WT, WS = (np.where(use_main[None], a, b) for a, b in ((W, Wf), (WT, WTf), (WS, WSf)))
    tot = W.sum(axis=0)
    has = tot > 0
    # the two dendrite classes only differ by where in the growth zone the weight sits, so they compete as one family and the larger share names the winner
    sd, fd = CC["stellar_dendrite"], CC["fern_dendrite"]
    G, GT, GS = W.copy(), WT.copy(), WS.copy()
    for A in (G, GT, GS):
        A[sd] += A[fd]
        A[fd] = 0.0
    best = np.argmax(G, axis=0)
    pick = lambda A: np.take_along_axis(A, best[None], axis=0)[0]
    wb = np.maximum(pick(G), 1e-12)
    cry = np.where((best == sd) & (W[fd] >= W[sd]), fd, best)
    cry = np.where(has, cry, 0)
    cry_t = pick(GT) / wb
    cry_s = pick(GS) / wb
    capped = use_main & (plate_w >= share_min * tot) & (col_w >= share_min * tot)
    if capped.any():
        tt = np.maximum(tot, 1e-12)
        cry = np.where(capped, CC["capped_column"], cry)
        cry_t = np.where(capped, WT.sum(axis=0) / tt, cry_t)
        cry_s = np.where(capped, WS.sum(axis=0) / tt, cry_s)
    if gr_path is not None and sn_path is not None:
        gp, sp = np.nan_to_num(np.asarray(gr_path, np.float32)), np.nan_to_num(np.asarray(sn_path, np.float32))
        graupel = has & (gp >= gr_min) & (gp >= gr_share * (gp + sp))
        cry = np.where(graupel, CC["graupel"], cry)
    nan = np.float32(np.nan)
    return dict(cry=cry.astype(np.float32), cry_t=np.where(has, cry_t, nan).astype(np.float32), cry_s=np.where(has, 100.0 * cry_s, nan).astype(np.float32))


# ----------------------------------------------------------------------------------------------- layers above ground
def layer_mean(z, x, z_base, depth):
    """Height-weighted mean of x over [z_base, z_base + depth] (m) for each column.  z and x have shape (L, ny, nx) with z rising along axis 0 (equal z on repeated levels is fine:
    those segments have no thickness); x is interpolated linearly in height inside each segment.  Columns whose profile ends before the top are averaged over what exists."""
    top = z_base + depth
    num = np.zeros(z_base.shape, np.float64)
    den = np.zeros(z_base.shape, np.float64)
    for i in range(1, z.shape[0]):
        z0, z1 = z[i - 1].astype(np.float64), z[i].astype(np.float64)
        lo, hi = np.maximum(z0, z_base), np.minimum(z1, top)
        w = np.clip(hi - lo, 0.0, None)
        span = np.where(z1 - z0 > 0, z1 - z0, 1.0)
        xa = x[i - 1] + (x[i] - x[i - 1]) * (lo - z0) / span
        xb = x[i - 1] + (x[i] - x[i - 1]) * (hi - z0) / span
        use = w > 0
        num += np.where(use, w * 0.5 * (xa + xb), 0.0)
        den += w
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(den > 0, num / den, np.nan).astype(np.float32)


def value_at_height(z, x, z_target):
    """x linearly interpolated to the height z_target (m, per column); NaN where the profile does not reach it."""
    out = np.full(z_target.shape, np.nan, np.float64)
    for i in range(1, z.shape[0]):
        z0, z1 = z[i - 1].astype(np.float64), z[i].astype(np.float64)
        hit = (z_target >= z0) & (z_target <= z1) & (z1 > z0)
        f = np.where(hit, (z_target - z0) / np.where(z1 > z0, z1 - z0, 1.0), 0.0)
        out = np.where(hit, x[i - 1] + (x[i] - x[i - 1]) * f, out)
    return out.astype(np.float32)

