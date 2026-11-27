"""Winter-weather thermodynamics for gridded model data (numpy/scipy only, no I/O).

Everything here works on whole grids at once.  A *profile* is a stack of arrays with shape (L, ny, nx): index 0 is the
surface, then the pressure levels upward.  Pressure levels that lie below ground are collapsed onto the surface (zero-
thickness layers), so every column has the same number of layers and no per-column loops are needed.

Units: pressure hPa, temperature degC, height m, energy J/kg, omega microbar/s (negative = rising air).
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage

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

    Commonly cited coefficients: 12 + 2*(271.16 - Tmax) when Tmax > 271.16 K, otherwise 12 + (271.16 - Tmax).  The method is unpublished in the
    peer-reviewed literature; the clamp to [3, 35] is this tool's choice.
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


def frontogenesis(th, u, v, dx=3000.0, sigma=2.0):
    """Petterssen 2-D frontogenesis (K / 100 km / 3 h) of potential temperature th for the horizontal wind (u, v), on a grid with spacing dx (m).

    Inputs are Gaussian-smoothed (sigma in grid cells) first.  u, v must be in the same (grid) coordinates as the derivatives.  The grid is y-up.
    """
    th, u, v = (ndimage.gaussian_filter(x.astype(np.float64), sigma, mode="nearest") for x in (th, u, v))
    dthy, dthx = np.gradient(th, dx)
    duy, dux = np.gradient(u, dx)
    dvy, dvx = np.gradient(v, dx)
    mag = np.sqrt(dthx ** 2 + dthy ** 2)
    mag = np.where(mag < 1e-9, np.nan, mag)
    f = -(dthx ** 2 * dux + dthx * dthy * (dvx + duy) + dthy ** 2 * dvy) / mag
    return (np.nan_to_num(f) * 1e5 * 10800.0).astype(np.float32)


def lapse_rate(t_lo, t_hi, z_lo, z_hi):
    """Environmental lapse rate (degC/km) between two levels; positive = temperature falls with height."""
    dzk = (z_hi - z_lo) / 1000.0
    return np.where(dzk > 0.05, (t_lo - t_hi) / np.where(dzk > 0.05, dzk, 1.0), np.nan).astype(np.float32)
