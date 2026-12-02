"""Product catalog: one place that says what every map layer is, how it is stored, and how the viewer draws it.

The build step writes these records into data/manifest.json and the page reads them, so the Python and the JavaScript never disagree about
a key, a unit or a color ramp.

Storage:  value = raw * scale + offset, clipped to the representable range.  dtype 'u8' keeps 255 free as the NaN code, 'u16' keeps 65535.
          Scales are chosen so a step is finer than the model's real error (0.5 degF, 60 ft of freezing level, 4 thousandths of an inch of hourly liquid).
Display:  ramp is the name of a ColorBrewer ramp defined in app.js; vmin/vmax are the legend ends; contours are (level, label) pairs drawn as
          lines when the product is shown, or when it is ticked in the "Lines" list.
kind:     'field' (blended as a weighted mean), 'precip' (hourly liquid-equivalent grids that the page sums over a window), 'cat' (bitmask of
          precipitation types, blended as probabilities), 'prob' (four 0-100 probabilities drawn as a type map), 'crystal' (class code 1-12 of the
          dominant snow crystal habit, see CRYSTAL_CLASSES; blended as a weighted vote).
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict


@dataclass
class Product:
    key: str
    label: str
    group: str
    unit: str
    dtype: str = "u8"
    scale: float = 1.0
    offset: float = 0.0
    ramp: str = "Blues"
    vmin: float = 0.0
    vmax: float = 1.0
    kind: str = "field"
    contours: list = field(default_factory=list)       # [[level, "label"], ...]
    why: str = ""                                      # one-line forecaster rationale shown in the page
    static: bool = False                               # single frame (terrain)
    decimals: int = 1
    diverging: bool = False                            # difference maps use a diverging ramp centred on zero
    reverse: bool = False
    hidden: bool = False                               # stored for use by other layers, not listed in the product menu
    center: float | None = None                        # diverging ramps: the value that sits at the neutral color (32 degF, 0 degC, 540 dam ...)
    breaks: list | None = None                         # discrete class breaks (precipitation); the first one is also the "show nothing below" level
    clear_below: float | None = None                   # values under this are transparent
    clear_above: float | None = None                   # values over this are transparent
    mask_precip: bool = False                          # draw only where the model has precipitation
    legendNote: str = ""                               # one line under the legend: what the numbers or classes mean
    mask_snow: bool = False                            # draw only where the model has precipitation and snow is the likely type (Revised Bourgouin; see the snow crystal options)


# ------------------------------------------------------------------------------------------------------ snow crystal habits
# The twelve habit classes of the temperature / ice-supersaturation ("Nakaya") diagram plus graupel, in the order of their class codes (1-13, 0 = none).  The order groups the
# plate-like habits first (cool colors) and the columnar ones second (warm colors), and runs from low to high supersaturation inside each group.  Colors are the 12
# classes of ColorBrewer's qualitative "Paired" scheme (colorbrewer2.org, type=qualitative, scheme=Paired, n=12), which is built from six light/dark pairs.
# Graupel (13) is the one class that is not on the diagram and not in Paired: it comes from the model's graupel field, see thermo.snow_crystal.
# app.js repeats key, label and color (and draws the icons); test_blender.py checks that the two lists agree.
CRYSTAL_CLASSES = [
    dict(key="hex_plate",        label="Hexagonal plates",          color="#a6cee3"),
    dict(key="sector_plate",     label="Sectored plates",           color="#1f78b4"),
    dict(key="stellar_plate",    label="Stellar plates",            color="#b2df8a"),
    dict(key="simple_star",      label="Simple stars",              color="#33a02c"),
    dict(key="stellar_dendrite", label="Stellar dendrites",         color="#cab2d6"),
    dict(key="fern_dendrite",    label="Fernlike stellar dendrites", color="#6a3d9a"),
    dict(key="simple_prism",     label="Simple prisms",             color="#fdbf6f"),
    dict(key="solid_column",     label="Solid columns",             color="#ff7f00"),
    dict(key="hollow_column",    label="Hollow columns",            color="#fb9a99"),
    dict(key="needle",           label="Needle clusters",           color="#e31a1c"),
    dict(key="capped_column",    label="Capped columns",            color="#ffff99"),
    dict(key="bullet_rosette",   label="Bullet rosettes",           color="#b15928"),
    dict(key="graupel",          label="Graupel (heavily rimed)",   color="#6b6b6b"),      # not in the Paired scheme: neutral gray for the rimed, non-diagram class
]
CRYSTAL_CODE = {c["key"]: i + 1 for i, c in enumerate(CRYSTAL_CLASSES)}


GROUPS = [
    # what falls and how much
    ("ptype", "Precipitation type"),
    ("crystal", "Snow crystal type"),
    ("precip", "Precipitation and snowfall"),
    ("moist", "Reflectivity and moisture"),
    ("qpfw", "Totals: QPF (1-48 h)"),
    ("snoww", "Totals: snowfall (1-48 h)"),
    ("qpfprob", "Probability: QPF at or above"),
    ("snowprob", "Probability: snowfall at or above"),
    ("ensstat", "Minimum, mean and maximum: QPF and snowfall"),
    ("zrw", "Totals: freezing rain and ice (1-48 h)"),
    ("snowm", "Snowfall by method"),
    ("slr", "Snow-to-liquid ratio"),
    # hazards
    ("squall", "Snow squalls"),
    ("thunder", "Lightning and thundersnow"),
    ("wind", "Surface wind, pressure and visibility"),
    ("sfc", "Surface temperature"),
    # ingredients aloft
    ("growth", "Snow growth (DGZ) and cloud top"),
    ("dyn", "Lift, forcing and banding"),
    ("stab", "Stability: lapse rates, CAPE, theta-e"),
    ("layers", "Melting layer and freezing level"),
    ("aloft", "Temperatures, thickness and winds aloft"),
    ("misc", "Terrain"),
]

P = Product
PRODUCTS: list[Product] = [
    # ------------------------------------------------------------------------------------------- precipitation type
    P("ptype", "Model precipitation type", "ptype", "type", "u8", 1, 0, kind="cat",
      why="Rain, snow, sleet and freezing-rain flags straight from each model's microphysics. The blend shows the weighted vote."),
    P("rb_sn", "Bourgouin P(snow)", "ptype", "%", "u8", 1, 0, "PuBu", 0, 100, kind="prob", decimals=0,
      why="Revised Bourgouin (Birk et al. 2021): wet-bulb melting and refreezing energy plus ice-nuclei check, from each model's profile."),
    P("rb_pl", "Bourgouin P(sleet)", "ptype", "%", "u8", 1, 0, "RdPu", 0, 100, kind="prob", decimals=0),
    P("rb_zr", "Bourgouin P(freezing rain)", "ptype", "%", "u8", 1, 0, "Purples", 0, 100, kind="prob", decimals=0),
    P("rb_ra", "Bourgouin P(rain)", "ptype", "%", "u8", 1, 0, "Greens", 0, 100, kind="prob", decimals=0),
    P("metw", "Melting energy (wet-bulb)", "ptype", "J/kg", "u8", 1, 0, "YlOrRd", 0, 120, decimals=0,
      why="Positive wet-bulb area the falling snow passes through. About 15 J/kg or more and snow melts; above 30 J/kg it is mostly rain."),
    P("retw", "Refreezing energy (wet-bulb)", "ptype", "J/kg", "u8", 1, 0, "PuBu", 0, 250, decimals=0,
      why="Sub-freezing wet-bulb area beneath a warm layer. Below about 40 J/kg favors freezing rain; above about 170 J/kg favors sleet."),

    # ------------------------------------------------------------------------------------------------------- snow crystal habit
    # derive.py runs thermo.snow_crystal on each model's profile.  The map itself (class colors, icons, the gate that keeps it to falling snow) is built in the browser from
    # 'cry' and the Bourgouin/precipitation fields, so the gate can follow the controls without a rebuild.
    P("cry", "Dominant Snow Crystal Type", "crystal", "type", "u8", 1, 0, kind="crystal", hidden=True,
      why="Class code 1-13 of the crystal habit that most of the vapor excess in the cloud column would grow, from the temperature / ice-supersaturation habit diagram."),
    P("cry_t", "Crystal growth temperature", "crystal", "°C", "u8", 0.2, -45, "Spectral", -25, 0, mask_snow=True, decimals=1, reverse=True,
      why="Temperature at which the cloud column's excess vapor is mostly found (mean over the layers that grew the winning habit, weighted by vapor excess over ice saturation). "
          "-4 to -8°C favors columns and needles, -8 to -22°C plates and dendrites (branching at -12 to -18°C), plate-like forms continue to about -40°C. Drawn only where snow is the likely precipitation type."),
    P("cry_s", "Crystal growth supersaturation (% of the way to water saturation)", "crystal", "%", "u8", 0.4, 0, "YlGnBu", 0, 100, mask_snow=True, decimals=0,
      why="How far the growth layers sit between ice saturation (0) and water saturation (100): the vertical axis of the habit diagram, scaled so that 100 is the most a cloud with liquid droplets can hold. "
          "Low values grow simple plates and prisms; values near 100 grow stellar plates, dendrites and needles. Drawn only where snow is the likely precipitation type."),

    # ------------------------------------------------------------------------------------------- precipitation
    P("qpf", "Liquid precipitation", "precip", "in", "u8", 0.004, 0, "GnBu", 0.0, 2.0, kind="precip", decimals=2,
      why="Hourly liquid equivalent. The page sums it over the window you pick (1 h to the whole run)."),
    P("snow_le", "Snowfall (liquid equivalent)", "precip", "in", "u8", 0.004, 0, "Blues", 0.0, 1.0, kind="precip", decimals=2, hidden=True),
    P("sleet_le", "Sleet (liquid equivalent)", "precip", "in", "u8", 0.004, 0, "RdPu", 0.0, 0.5, kind="precip", decimals=2, hidden=True),
    P("zr_le", "Freezing rain (liquid equivalent)", "precip", "in", "u8", 0.004, 0, "Purples", 0.0, 0.5, kind="precip", decimals=2, hidden=True),
    P("zr_ice", "Flat ice accretion (hourly estimate)", "precip", "in", "u8", 0.002, 0, "Ice", 0.0, 0.5, kind="precip", decimals=2, hidden=True),
    P("slr", "Kuchera snow-to-liquid ratio", "precip", ":1", "u8", 0.25, 0, "YlGnBu", 5, 25, decimals=1,
      why="Warmest temperature from the surface to 500 hPa sets the ratio; wet snow near 0 degC runs 8-10:1, cold dry snow 15-20:1."),
    P("slr_cobb", "Cobb snow-to-liquid ratio", "slr", ":1", "u8", 0.25, 0, "YlGnBu", 5, 25, decimals=1, hidden=True),
    P("slr_kakq", "KAKQ snow-to-liquid ratio", "slr", ":1", "u8", 0.25, 0, "YlGnBu", 5, 25, decimals=1, hidden=True),
    P("asnow", "Model snowfall (native)", "precip", "in", "u8", 0.025, 0, "PuBuGn", 0.0, 6.0, kind="precip", decimals=1,
      why="The model's own accumulated snowfall field, differenced to hourly."),
    P("snod", "Snow depth (model)", "precip", "in", "u16", 0.1, 0, "BuPu", 0, 36, decimals=1),
    P("pwat", "Precipitable water", "precip", "in", "u8", 0.01, 0, "YlGnBu", 0, 1.5, decimals=2),
    P("refc", "Composite reflectivity", "precip", "dBZ", "u8", 1, -10, "Reflectivity", 9, 72, decimals=0,
      why="Simulated radar. Banding and the rain-snow transition show up here before they show up in totals."),

    # ------------------------------------------------------------------------------------------- surface temperature
    P("t2m", "2 m temperature", "sfc", "°F", "u8", 0.5, -35, "Temp", -10, 60, contours=[[32, "32°F"]], decimals=0,
      why="The 32°F line separates frozen from liquid accumulation at the ground."),
    P("tsfc", "Surface (skin) temperature", "sfc", "°F", "u8", 0.6, -45, "Temp", -10, 60, contours=[[32, "32°F"]], decimals=0,
      why="The temperature of the ground, snow or water surface itself, not the air 2 m above it (the 2 m temperature is the one forecasts quote). On a clear, calm night the surface can be several degrees colder than the air, so frost, black ice and refreezing show first here; with sun, wind or falling snow the two stay close. Over snow cover it tends to stay at or below 32°F, the melting point. 32°F contour drawn."),
    P("ice_risk", "Frost / black ice risk", "sfc", "level", "u8", 1, 0, "IceRisk", 0, 4, decimals=0, breaks=[1, 2, 3, 4],
      legendNote="1 low: damp, surface at or below 32°F · 2 moderate: frost forming · 3 high: rain or freezing fog on a frozen surface · 4 extreme: freezing rain",
      why="Where the surface (skin) temperature is at or below 32°F and there is moisture to freeze on it. Levels 1 and 2 are not drawn over snow cover (2 in or more of model snow depth), where the model's surface is the snowpack, not pavement. 1: within 3°F of the 2 m dew point. 2: at or below the dew point with light wind, so frost or a film of dew-turned-ice is forming. 3: rain or drizzle falling on the frozen surface, or dense fog. 4: the model's freezing-rain flag with precipitation. The model's ground temperature stands in for the road, so the rules know nothing about road treatment, traffic, sun on pavement, bridges (which run colder) or how wet the road already was from earlier hours. A first screen for where to look, not a road-condition forecast."),
    P("td2m", "2 m dew point", "sfc", "°F", "u8", 0.5, -35, "Temp", -10, 60, contours=[[32, "32°F"]], decimals=0),
    P("tw2m", "2 m wet-bulb temperature", "sfc", "°F", "u8", 0.5, -35, "Temp", -10, 60, contours=[[32, "32°F"], [34, "34°F"]], decimals=0,
      why="Wet-bulb accounts for evaporative cooling; 32-34°F is the usual rain-snow transition, better than dry-bulb when the air is dry."),
    P("mslp", "Sea-level pressure", "sfc", "hPa", "u8", 0.5, 940, "Spectral", 976, 1048, contours=[[x, str(x)] for x in range(960, 1060, 4)],
      reverse=True, decimals=0),

    # ------------------------------------------------------------------------------------------- aloft
    P("t925", "925 hPa temperature", "aloft", "°C", "u8", 0.25, -45, "Temp", -25, 10, contours=[[0, "0°C"]], decimals=1,
      why="Boundary-layer warmth; 925 hPa above 0°C is hard to snow through."),
    P("t850", "850 hPa temperature", "aloft", "°C", "u8", 0.25, -45, "Temp", -25, 10, contours=[[0, "0°C"], [-5, "-5°C"]], decimals=1,
      why="The classic rain-snow indicator: the 0°C line at 850 hPa often marks the transition when the surface is near freezing."),
    P("t700", "700 hPa temperature", "aloft", "°C", "u8", 0.25, -45, "Temp", -30, 5, contours=[[0, "0°C"], [-10, "-10°C"]], decimals=1),
    P("thk1000500", "1000-500 hPa thickness", "aloft", "dam", "u8", 0.4, 480, "Thickness", 500, 580, contours=[[534, "534"], [540, "540"], [546, "546"]],
      decimals=0, why="540 dam is the traditional rain-snow thickness; the critical value rises with elevation and marine influence."),
    P("thk1000850", "1000-850 hPa thickness", "aloft", "m", "u8", 1, 1150, "Thickness", 1240, 1360, contours=[[1290, "1290"], [1300, "1300"], [1310, "1310"]],
      decimals=0, why="Low-level partial thickness. About 1290-1310 m is the rain-snow range; it sees thin warm layers that 1000-500 misses."),
    P("thk850700", "850-700 hPa thickness", "aloft", "m", "u8", 1, 1400, "Thickness", 1440, 1620, contours=[[1540, "1540"]],
      decimals=0, why="Mid-layer partial thickness. 1540 m separates snow from a warm nose aloft (sleet or freezing rain risk)."),

    # ------------------------------------------------------------------------------------------- layers
    P("fzlvl", "Freezing level (model)", "layers", "ft", "u8", 60, 0, "Spectral", 0, 10000, reverse=True, decimals=0,
      why="Height of the 0°C isotherm above sea level. Where the surface is already below freezing the model extrapolates the level down below the ground with a standard lapse rate (0 ft where that falls under sea level), so a value under the terrain height just means freezing at the surface; use the Melting level for the real warm layer aloft."),
    P("wbz", "Wet-bulb zero height", "layers", "ft AGL", "u8", 24, 0, "Spectral", 0, 4000, reverse=True, decimals=0,
      why="Depth of the near-surface layer with wet-bulb above 0°C. Zero means the surface wet-bulb is already at or below freezing; large values mean rain or melting snow."),
    P("bb_ht", "Melting level (radar bright band)", "layers", "ft MSL", "u8", 60, 0, "Spectral", 0, 10000, reverse=True, decimals=0, mask_precip=True,
      why="Height where the temperature crosses 0°C going up. In stratiform precipitation the radar bright band (a ring of enhanced reflectivity) sits at or just below it. Blank where snow falls through cold air all the way, or air is above freezing throughout."),
    P("wn_t", "Warm nose maximum temperature", "layers", "°C", "u8", 0.1, 0, "YlOrRd", 0, 8, decimals=1,
      why="Peak temperature of an elevated layer above 0°C that sits over sub-freezing air (blank where there is none)."),
    P("wn_d", "Warm nose depth", "layers", "ft", "u8", 40, 0, "YlOrRd", 0, 6000, decimals=0),

    # ------------------------------------------------------------------------------------------- snow growth
    P("dgz_depth", "DGZ depth (-12 to -18°C)", "growth", "ft", "u8", 25, 0, "Blues", 0, 6000, decimals=0,
      why="Thickness of the dendritic growth zone. Deep DGZ with saturation and lift gives big, fluffy flakes and high ratios."),
    P("dgz_sat", "Saturated DGZ depth (RH 90% or more)", "growth", "ft", "u8", 25, 0, "Blues", 0, 6000, decimals=0),
    P("dgz_rh", "DGZ mean relative humidity", "growth", "%", "u8", 0.5, 0, "BuGn", 50, 100, decimals=0),
    P("dgz_om", "DGZ mean omega", "growth", "µb/s", "u8", 1, -128, "Omega", -40, 10, reverse=True, decimals=0,
      why="Mean vertical motion inside the DGZ. Negative (rising) is good for snow growth; roughly -10 µb/s or stronger supports banding."),
    P("dgz_oprh", "DGZ omega x PW x RH", "growth", "µb/s·in", "u8", 1, -128, "Omega", -30, 5, reverse=True, decimals=1,
      why="Omega times precipitable water times RH in the DGZ (a WFO snow-growth index); more negative is better."),

    # ------------------------------------------------------------------------------------------- dynamics
    P("fgen", "850-700 hPa frontogenesis", "dyn", "K/100km/3h", "u8", 0.25, -32, "Fgen", -10, 20, decimals=1, diverging=True,
      contours=[[2, "2"], [5, "5"], [10, "10"]],
      why="Petterssen frontogenesis of the 850-700 hPa layer. Narrow strips above about 5 K/100 km/3 h with saturation aloft are where bands set up."),
    P("tadv925", "925 hPa temperature advection", "dyn", "°F/3h", "u8", 0.5, -64, "TAdv", -16, 16, decimals=1, diverging=True, contours=[[0, "0"], [8, "8"], [-8, "-8"]],
      why="-V.grad(T) at 925 hPa from the model winds and temperatures (grid-relative winds; temperature and wind smoothed over 30 km, because advection is a regional signal and 3 km low-level gradients are mostly terrain noise). Red is warm advection, blue is cold advection. Cold advection under a warm layer aloft is what keeps freezing rain going; strong warm advection ahead of a low drives the warm nose."),
    P("tadv850", "850 hPa temperature advection", "dyn", "°F/3h", "u8", 0.5, -64, "TAdv", -16, 16, decimals=1, diverging=True, contours=[[0, "0"], [8, "8"], [-8, "-8"]],
      why="-V.grad(T) at 850 hPa. Warm advection here lifts and warms the 850 hPa layer (the warm nose of sleet and freezing rain setups); cold advection undercuts it. Blank where 850 hPa is below ground."),
    P("tadv_925_850", "925-850 hPa mean temperature advection", "dyn", "°F/3h", "u8", 0.5, -64, "TAdv", -16, 16, decimals=1, diverging=True, contours=[[0, "0"], [8, "8"], [-8, "-8"]],
      why="Average of the 925 and 850 hPa advections: the sign says whether the layer just above the cold dome is warming or cooling, and so whether the surface freezing line is likely to hold or erode."),
    # ------------------------------------------------------------------------------------------- thundersnow ingredients (the combined index is built in the browser)
    P("mucape", "Most unstable CAPE (elevated instability)", "thunder", "J/kg", "u8", 2, 0, "YlOrRd", 0, 300, decimals=0, clear_below=5,
      why="CAPE of the most unstable parcel in the lowest 255 hPa above ground, so it finds elevated instability above a cold, stable surface layer, which surface-based CAPE misses. Snowstorms with lightning often have only tens of J/kg, far below summer values."),
    P("ltng", "Model lightning threat", "thunder", "fl/km²/5min", "u8", 0.01, 0, "YlOrRd", 0, 1.0, decimals=2, clear_below=0.1,
      why="The model's own lightning diagnostic, built from graupel and ice in the updraft and tuned on warm-season thunderstorms. HRRR gives the value at the valid time; RRFS gives the largest value in the last hour, so RRFS looks more active. Values under 0.1 are background and not drawn. It has not been checked against thundersnow."),
    P("maxuvv", "Hourly maximum updraft (100-1000 hPa)", "thunder", "m/s", "u8", 0.1, 0, "YlGnBu", 0, 6, decimals=1, clear_below=0.5, contours=[[0.5, "0.5"], [1, "1"], [2, "2"]],
      why="Strongest upward vertical velocity in the column during the last hour. Thundersnow needs strong lift to charge the mixed-phase layer at -10 to -20 C; ordinary heavy snow shows about 1 m/s or less, convective cells several."),
    P("refd263", "Reflectivity at the -10°C level", "thunder", "dBZ", "u8", 1, -20, "YlGnBu", 0, 50, decimals=0, clear_below=10,
      why="Simulated reflectivity where the model air is at -10 C, the lower edge of the charging zone. The model's lightning scheme leans on this level, since ice and graupel sharing the updraft there make lightning."),
    P("refmx263", "Hourly maximum reflectivity at the -10°C level", "thunder", "dBZ", "u8", 1, -20, "YlGnBu", 0, 50, decimals=0, clear_below=10,
      why="Largest simulated reflectivity at the -10°C level during the last hour. Radar studies find the first lightning follows 30 to 40 dBZ reaching -10°C (the Larsen area), because that is where graupel and ice crystals collide in supercooled water. Snow echoes are weaker than summer cells, so values of 20 to 30 already count here. Missing for the first forecast hour."),
    P("lt_lpi", "Lightning potential (charging-layer ice, water and updraft)", "thunder", "J/kg", "u8", 0.05, 0, "YlOrRd", 0, 3, decimals=2, clear_below=0.05,
      why="Layer-mean of eps times updraft squared between -10 and -20°C, after the Lightning Potential Index of Yair and Lynn. eps runs from 0 to 1 and is highest when supercooled cloud water and ice are about equal; updraft squared rewards strong lift. Here the ice is snow plus graupel plus cloud ice, because graupel alone is too rare in winter bands. Read it as a ranking, not a flash rate. Warm-season storms whose -10°C level is above 500 hPa read zero."),
    P("lt_scw", "Supercooled cloud water in the charging layer", "thunder", "g/m³", "u8", 0.01, 0, "YlGnBu", 0, 0.4, decimals=2, clear_below=0.02,
      why="Largest cloud-water content between -10 and -20°C. Ice and graupel need supercooled liquid to rime and to charge when they collide. Lake-effect thunderstorms had more than 0.1 g/m³ here in published field work."),
    P("lt_gfx", "Upward graupel flux in the charging layer", "thunder", "g/m²/s", "u8", 0.01, 0, "YlOrRd", 0, 1, decimals=2, clear_below=0.01,
      why="Updraft times air density times graupel content, largest value between -10 and -20°C. This is the proxy at the heart of the NASA SPoRT/McCaul Lightning Forecast Algorithm, which uses the -15°C level. Often near zero in winter storms because the microphysics makes little graupel."),
    P("lt_vii", "Vertically integrated ice (900-500 hPa)", "thunder", "kg/m²", "u8", 0.05, 0, "YlGnBu", 0, 6, decimals=2, clear_below=0.1,
      why="Snow plus graupel plus cloud ice summed between 900 and 500 hPa: the second McCaul proxy, which tracks how widespread the lightning threat is. Ice above 500 hPa is not counted."),
    P("lt_depth", "Depth of ice and liquid together (-5 to -25°C)", "thunder", "ft", "u8", 100, 0, "YlGnBu", 0, 8000, decimals=0, clear_below=500,
      why="Thickness of the part of the -5 to -25°C layer that holds both cloud water (at least 0.01 g/m³) and ice (at least 0.02 g/m³). Charging needs both at once. Lake-effect snow field work tied lightning to more than 1 km (about 3300 ft) of such cloud."),
    P("mpv75", "Moist PV 700-500 hPa", "dyn", "PVU", "u8", 0.05, -3, "MPV", -2, 3, contours=[[0, "0"]], decimals=2, diverging=True,
      why="Moist potential vorticity of the 700-500 hPa layer. At or below zero the layer is unstable to slantwise motion (CSI), which lets bands strengthen and narrow."),
    P("mpv87", "Moist PV 850-700 hPa", "dyn", "PVU", "u8", 0.05, -3, "MPV", -2, 3, contours=[[0, "0"]], decimals=2, diverging=True,
      why="Same as above for the lower 850-700 hPa layer, where lift near the front sets the band position."),
    P("band_n", "Banding checklist (0-4)", "dyn", "of 4", "u8", 1, 0, "Spectral", 0, 4, decimals=0, mask_precip=True,
      why="Counts four ingredients: 850-700 hPa frontogenesis of 5 K/100 km/3 h or more, 3000 ft or more of saturated DGZ, DGZ omega of -10 µb/s or stronger, and 700-500 hPa moist PV of 0.25 PVU or less. Thresholds are rules of thumb. A 3 or 4 over a narrow strip marks where a heavy band is plausible; it is not a probability."),
    P("om700", "700 hPa omega", "dyn", "µb/s", "u8", 1, -128, "Omega", -40, 10, reverse=True, decimals=0, contours=[[-5, "-5"], [-10, "-10"], [-20, "-20"]]),
    P("rh700", "700 hPa relative humidity", "dyn", "%", "u8", 0.5, 0, "BuGn", 40, 100, decimals=0),
    P("ws850", "850 hPa wind speed", "dyn", "mph", "u8", 1, 0, "YlGnBu", 0, 80, decimals=0,
      why="Low-level jet and moisture transport into the storm."),

    # ------------------------------------------------------------------------------------------- stability
    P("lr_s7", "Surface-700 hPa lapse rate", "stab", "°C/km", "u8", 0.1, -5, "Lapse", 3, 9, contours=[[7, "7"]], decimals=1,
      why="Steep low-level lapse rates (above about 7°C/km) with moisture support snow squalls and convective snow."),
    P("lr_87", "850-700 hPa lapse rate", "stab", "°C/km", "u8", 0.1, -5, "Lapse", 3, 9, contours=[[6.5, "6.5"]], decimals=1),
    P("lr_75", "700-500 hPa lapse rate", "stab", "°C/km", "u8", 0.1, -5, "Lapse", 3, 9, contours=[[7, "7"]], decimals=1,
      why="Mid-level lapse rate; values above 7°C/km over a frontal zone point to elevated convection and heavier bands."),
    P("dthe", "Theta-e change 850-500 hPa", "stab", "K", "u8", 0.25, -30, "ThetaE", -10, 30, contours=[[0, "0"]], decimals=1, diverging=True,
      why="Theta-e at 500 hPa minus theta-e at 850 hPa. Theta-e is the temperature a parcel would have if all its moisture condensed and it were brought to 1000 hPa, so it measures heat plus moisture. When it falls with height (negative, red) the 850-500 hPa layer is potentially unstable: if something lifts the layer to saturation, the lower air becomes buoyant and ascent is released in embedded convective cells, which is how heavy snow bursts, snow squalls with thunder and narrow high-rate bands arise. Near zero is neutral; positive is stable and snow is steady and layered. It compares two levels only, needs lift to act, and says nothing about shallow surface-based instability; the moist PV product covers instability to slanted motion."),

    # ------------------------------------------------------------------------------------------- snow squalls
    P("sq_rh", "0-2 km mean relative humidity", "squall", "%", "u8", 0.4, 0, "BuGn", 50, 100, decimals=0,
      why="Mean relative humidity from the surface to 2 km above ground. First term of the snow squall parameter: (RH - 60%) / 15%, so it is zero at 60% and 1 at 75%. In the NWS Burlington study squall days were only slightly moister than ordinary days, so this term mostly screens out dry air."),
    P("sq_dthe", "Theta-e change, surface to 2 km AGL", "squall", "K", "u8", 0.25, -32, "ThetaE", -15, 15, contours=[[0, "0"], [-4, "-4"]], decimals=1, diverging=True,
      why="Theta-e at 2 km above ground minus theta-e at the surface. Negative (red) means low-level potential instability, which is what lets shallow convective squalls form once a front lifts the air. Second term of the snow squall parameter: (4 - change) / 4, so it is 1 at zero, 2 at -4 K and zero at +4 K. Squall cases in the Burlington study had a median of about -1 K; ordinary days had +4 to +15 K."),
    P("sq_wind", "0-2 km mean wind speed", "squall", "mph", "u8", 0.5, 0, "Wind", 0, 141, decimals=0,
      why="Mean wind speed from the surface to 2 km above ground, made from the 10 m wind and the 925, 850 and 700 hPa winds. Third term of the snow squall parameter: speed / 9 m/s (20 mph). Strong low-level flow makes the squall line move fast and brings gusts to the surface; squall cases had a median of about 26 mph."),
    P("sq_conv", "Low-level convergence (10 m and 925 hPa)", "squall", "10⁻⁵/s", "u8", 0.4, -20, "YlGnBu", 0, 20, decimals=1, clear_below=1, contours=[[4, "4"], [8, "8"], [12, "12"]],
      why="Convergence of the wind near the ground (mean of the 10 m and the 925 hPa winds, smoothed to about 9 km). Air piling together has to rise, so this is the lift that the snow squall parameter lacks: a squall is a narrow line of convergence along or ahead of an arctic front or trough. A line of 8 or more lying across a high SNSQ is the setup. Lifts are weak and noisy over mountains, and the model's own 3 km grid cannot resolve the narrowest lines. Hidden under 1."),
    P("sbcape", "Surface-based CAPE", "squall", "J/kg", "u8", 2, 0, "YlOrRd", 0, 150, decimals=0, clear_below=5, contours=[[10, "10"], [25, "25"], [50, "50"]],
      why="CAPE of a parcel lifted from the surface. Values are tiny by summer standards, but in the NWS Burlington study it was the best single discriminator between snow squall days and ordinary winter days (median 36 J/kg in squall cases, under 50 for most). Hidden under 5 J/kg."),
    P("fgen925", "925 hPa frontogenesis", "squall", "K/100km/3h", "u8", 0.25, -32, "Fgen", -10, 20, decimals=1, diverging=True,
      contours=[[2, "2"], [5, "5"], [10, "10"]],
      why="Petterssen frontogenesis at 925 hPa. Snow squalls form along sharp low-level fronts and troughs, so narrow strips of strong frontogenesis in the lowest kilometer or so show where the lift is. This is the low-level partner of the 850-700 hPa product under Lift, forcing and banding. 3 km frontogenesis is noisy; trust long continuous strips."),

    # ------------------------------------------------------------------------------------------- wind
    P("wchill", "Wind chill", "sfc", "°F", "u8", 0.5, -60, "Temp", -30, 40, contours=[[0, "0°F"], [-20, "-20°F"]], decimals=0,
      why="NWS wind chill from the 2 m temperature and 10 m wind. Only defined at 50°F and below with winds of 3 mph or more."),
    P("ctt", "Saturated-layer top temperature", "layers", "°F", "u8", 0.5, -40, "Temp", -40, 40, center=14, contours=[[14, "14°F (-10°C)"], [21, "21°F (-6°C)"]], decimals=0, mask_precip=True,
      why="Temperature at the highest level, up to 500 hPa, where RH is 90% or more: a stand-in for cloud-top temperature. Colder than about -10°C there is plenty of ice and precipitation falls as snow. Warmer than about -6°C ice is scarce, so supercooled drizzle becomes possible (the WPC-HMT experiment notes this threshold for the 6 Jan 2025 freezing drizzle and snow mix)."),
    P("fzdz", "Freezing drizzle potential (cloud-top rule)", "ptype", "0-2", "u8", 1, 0, "Drizzle", 0, 2, decimals=0, breaks=[1, 2],
      why="Rule of thumb, not a forecast of accumulation: 2 where the surface is at or below freezing and saturated, no warm layer aloft, and the saturated layer tops out warmer than -6°C; 1 for -6 to -10°C (marginal). Light freezing drizzle falls below the precipitation cutoff of most maps, so this is not masked by precipitation. Models handle it poorly."),
    P("wind10", "10 m wind speed", "wind", "mph", "u8", 1, 0, "YlGnBu", 0, 60, decimals=0),
    P("gust", "Wind gust", "wind", "mph", "u8", 1, 0, "YlOrRd", 0, 70, decimals=0, contours=[[35, "35"]],
      why="Blizzard criteria need winds or gusts of 35 mph or more with visibility at or below a quarter mile."),
    P("vis", "Surface visibility", "wind", "mi", "u8", 0.05, 0, "Visibility", 0, 10, decimals=2, reverse=True,
      why="Model visibility in snow. At or below one quarter mile with 35 mph winds meets blizzard criteria."),

    # ------------------------------------------------------------------------------------------- misc
    P("terrain", "Model terrain height", "misc", "ft", "u16", 1, 0, "Terrain", 0, 4000, static=True, decimals=0),
]

BY_KEY = {p.key: p for p in PRODUCTS}

# Display refinements, kept apart from the definitions above so those stay readable.
# class edges of the NWS Boston/Taunton snowfall and precipitation legends (lower edge of each class; the first is also the show-nothing-below level)
SNOW_BREAKS = [0.1, 1, 2, 3, 4, 6, 8, 12, 18, 24, 30, 36]
# lower edge (mph) of each class of the NWS Portland/Gray maximum wind gust legend: 0-5, 6-10, 11-15, 16-20, 21-25, 26-30, 31-35, 36-40, 41-45, 46-50, 51-60, 61-70, 71-80, 81-100, 101-120, 121-140, 141-150
WIND_BREAKS = [0, 6, 11, 16, 21, 26, 31, 36, 41, 46, 51, 61, 71, 81, 101, 121, 141]
QPF_BREAKS = [0.01, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 10, 15, 20, 30]
# menu regrouping: where a product lives in the menu, independent of where it is defined above
_REGROUP = {
    "metw": "layers", "retw": "layers",                     # melting and refreezing energy belong with the melting layer
    "pwat": "moist", "refc": "moist", "rh700": "moist",     # radar and moisture together
    "mslp": "wind",                                         # surface pressure sits with surface wind
    "ws850": "aloft",                                       # an upper-air wind
    "mucape": "stab",                                       # CAPE is stability
    "ctt": "growth",                                        # cloud-top temperature is about ice nucleation and snow growth
}
for _k, _g in _REGROUP.items():
    BY_KEY[_k].group = _g


_TWEAKS = {
    "snod": dict(ramp="Snow", breaks=SNOW_BREAKS),
    "slr": dict(mask_precip=True, hidden=True, group="slr", label="Kuchera snow-to-liquid ratio"),
    "asnow": dict(hidden=True, ramp="Snow", breaks=SNOW_BREAKS),
    "qpf": dict(label="Total liquid precipitation (QPF)", ramp="QPF", breaks=QPF_BREAKS),
    "wind10": dict(ramp="Wind", breaks=WIND_BREAKS), "gust": dict(ramp="Wind", breaks=WIND_BREAKS), "ws850": dict(ramp="Wind", breaks=WIND_BREAKS), "sq_wind": dict(ramp="Wind", breaks=WIND_BREAKS),
    "band_n": dict(ramp="YlOrRd", breaks=[1, 2, 3, 4]),
    "mpv75": dict(center=0), "mpv87": dict(center=0),
    "refc": dict(clear_below=9),
    "t2m": dict(vmin=-20, vmax=70), "tsfc": dict(vmin=-20, vmax=70), "td2m": dict(vmin=-20, vmax=70), "tw2m": dict(vmin=-20, vmax=70),

    "thk1000500": dict(center=540), "thk1000850": dict(center=1300), "thk850700": dict(center=1540, contours=[[1500, "1500"], [1520, "1520"], [1540, "1540"], [1560, "1560"]]),
    "fgen": dict(center=0), "dthe": dict(center=0), "sq_dthe": dict(center=0), "fgen925": dict(center=0),
    "tadv925": dict(center=0), "tadv850": dict(center=0), "tadv_925_850": dict(center=0),
    "rb_sn": dict(mask_precip=True, clear_below=1), "rb_pl": dict(mask_precip=True, clear_below=1),
    "rb_zr": dict(mask_precip=True, clear_below=1), "rb_ra": dict(mask_precip=True, clear_below=1),
    "metw": dict(clear_below=1), "retw": dict(clear_below=1),
    "dgz_depth": dict(clear_below=1), "dgz_sat": dict(clear_below=1),
    "vis": dict(clear_above=5),
}
for _k, _kw in _TWEAKS.items():
    for _a, _v in _kw.items():
        setattr(BY_KEY[_k], _a, _v)


def catalog() -> list[dict]:
    return [asdict(p) for p in PRODUCTS]
