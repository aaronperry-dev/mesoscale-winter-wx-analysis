# Winter weather blender

A static GitHub Pages site that blends NOAA's HRRR and RRFS 3 km forecasts on one map and shows the fields NWS forecasters use for winter weather: precipitation type, rain-snow line, wet-bulb, melting layers, snow growth zone, banding signals and snowfall. A scheduled GitHub Action rebuilds the data every hour. Nothing generated is committed to the repo.

The default view is New England and eastern New York. Change `DOMAIN` in `build.py` to move it.

## Set up (once)

1. Create a new empty public repo, for example `winterwx-blender`, and push these files to `main`.
2. In the repo go to Settings > Pages and set Source to **GitHub Actions**.
3. Go to Actions > "Update model data and deploy" > Run workflow. The first run takes roughly 5 to 15 minutes.
4. The site appears at `https://<user>.github.io/<repo>/`. After that it refreshes hourly (cron at :17).

```bash
cd winterwx-blender
git init -b main
git add .
git commit -m "Winter weather blender"
git remote add origin git@github.com:<user>/winterwx-blender.git
git push -u origin main
```

**Only one build runs at a time.** The build job sits in its own concurrency group with cancel-in-progress on, so a push, the hourly schedule or a manual run cancels any build still running, and a stale run can never finish after (or deploy over) a newer one. The deploy job has a separate group and is never cancelled part way through. The cancelled run shows as "Cancelled" in the Actions tab; that is the intended behavior.

If the first deploy fails with a Pages permission error, the Pages source setting in step 2 was not saved. Scheduled workflows are paused by GitHub after 60 days without repo activity; re-enable from the Actions tab if that happens.

## Files

| File | Purpose |
| --- | --- |
| `build.py` | Finds the newest complete HRRR and RRFS cycles, fetches only the needed GRIB messages by byte range, runs the diagnostics, writes `data/` |
| `thermo.py` | Wet-bulb, profile assembly, revised Bourgouin, warm nose, DGZ, Kuchera, Cobb and KAKQ ratios, melting level, moist PV, cloud-top temperature, wind chill, frontogenesis, lapse rates |
| `derive.py` | Turns decoded model fields into the map products |
| `products.py` | Product catalog: units, encodings, color ramps, contour levels, one-line explanations |
| `index.html`, `style.css`, `app.js` | The viewer |
| `basemap.js` | Draws the base map (land, water, rivers, borders, labels, relief) on canvas from `basemap.json`; no tiles |
| `basemap.py` | Builds `basemap.json` from Natural Earth (run through `python build.py --bounds`, needs internet) |
| `basemap.json` | Land, lakes, rivers, coast, international, state and county lines, places and water names (Natural Earth 1:10m, public domain; county lines are Census Bureau data), about 1.4 MB. Its clip box (`BOX` in `basemap.py`) must stay wider than the map's pan limits in `app.js`, which `test_blender.py` checks |
| `leaflet.js`, `leaflet.css` | Leaflet 1.9.4, vendored |
| `test_blender.py` | Offline tests (`python -m pytest -q`) |
| `lightning_check.py` | By-hand check of the lightning index against GOES GLM flashes for an archived HRRR case (needs `netCDF4`; not used by the site or the build) |
| `.github/workflows/update.yml` | Hourly build and Pages deploy |
| `.github/workflows/tests.yml` | Tests, run separately so a test failure never blocks fresh data |

## How the blend works

HRRR and RRFS CONUS use the same 3 km Lambert grid, so blending is cell for cell with no regridding. The page works in two steps:

- Model frames are matched by **valid time**. The newest complete cycle is used for each model, and the two may differ (RRFS is often an hour or more behind). Where only one model has a frame, the page shows that model and says so in the legend.
- The blend is a weighted mean (slider), or the higher or lower of the two. "RRFS minus HRRR" shows where they disagree, which is often more useful than the blend itself.
- Precipitation type maps blend **votes**, not temperatures: each model's type is turned into 0 to 1 per category, weighted, then drawn as the winner, or a mixed color when the runner-up is close. They draw only where a model has at least the chosen precipitation rate.
- Snowfall is built per hour from the liquid that fell as snow times a ratio (12:1, 13:1, Kuchera, Cobb, KAKQ, or the model's own ASNOW) and summed over the chosen window. There is deliberately no 10:1 option. Each method also has its own menu entry under *Snowfall by method*, along with the high end, low end and spread of the six.

## Diagnostics and what they mean

- **Wet-bulb** is computed from temperature, humidity and pressure at every level (Stull first guess plus Newton iterations). The 32 F wet-bulb line is a better rain-snow guide than the dry-bulb line when the air is dry.
- **Revised Bourgouin** (Birk et al. 2021): melting energy (METw) and refreezing energy (RETw) of the wet-bulb profile, plus an ice-nuclei check (saturated layer at least 1 km deep with RH over ice above 75 percent, dry gaps up to 1.5 km tolerated). Gives probabilities for snow, sleet, freezing rain and rain.
- **Wet-bulb zero height**, **freezing level**, **warm nose** (temperature and depth of the elevated layer above 0 C over a sub-freezing layer).
- **Dendritic growth zone** (-12 to -18 C): depth, depth that is saturated, mean RH, mean omega and OPRH (omega times precipitable water times RH).
- **Kuchera ratio**, 12 + 2(271.16 K minus Tmax) when Tmax is above 271.16 K, otherwise 12 + (271.16 K minus Tmax), Tmax the warmest temperature from the surface to 500 hPa.
- **Cobb-style ratio**: each 25 hPa layer gets a ratio from its mean temperature, layers saturated with respect to ice (RHi of 90 percent or more) count, and they are weighted by upward motion times depth, so the answer is the ratio of the layers making the snow. Without lift it falls back to the depth-weighted mean of saturated layers, then to the surface temperature. Clamped to 3 to 30. This is an approximation of the operational Cobb and Waldstreicher method, not a port of it.
- **KAKQ ratio**: a linear fit to the 850-700 hPa thickness (NWS Wakefield local study), clamped to 3 to 40. Where 850 hPa is below ground the Kuchera ratio stands in.
- **Model ASNOW** is the model's own variable-density snowfall. Its ratio comes from the lowest model level temperature only (the "LLT" method that began in the HRRR). The *Model-implied ratio* product divides ASNOW by the liquid the model reports as snow, so you can see what ratio it effectively used.
- **Window ratio maps** (Kuchera, Cobb, KAKQ, model) are snow-weighted: total snowfall divided by total snow liquid equivalent in the window, blank under 0.01 in.
- **Melting level ("bright band")**: height of the highest 0 C crossing in the profile, in feet MSL, drawn where there is precipitation. In stratiform precipitation the radar bright band sits at or just below it. This is a model quantity, not dual-pol radar data.
- **Banding**: moist potential vorticity of the 850-700 and 700-500 hPa layers (PVU; at or below zero means the layer is unstable to slantwise motion) and a four-ingredient checklist (frontogenesis, saturated DGZ depth, DGZ omega, 700-500 hPa MPV). The checklist thresholds are rules of thumb and are not calibrated; treat a 3 or 4 as "a heavy band is plausible", not as a probability. With levels 150 to 200 hPa apart, the MPV layers smooth out thin unstable sheets.
- **Saturated-layer top temperature** and **freezing drizzle potential**: temperature at the highest level (up to 500 hPa) with RH of 90 percent or more, and a rule that flags a cold saturated surface, no warm layer aloft and a cloud top warmer than -6 C (2) or -10 C (1). It is a flag for supercooled drizzle, not an accumulation forecast.
- **Wind chill** from the NWS formula, defined at 50 F and below with wind of 3 mph or more.
- **Snow likelihood index (0-100)** folds several snow signals into one map of where snow is likely falling at the valid time. Phase score: 70 percent Revised Bourgouin P(snow) plus 30 percent a 2 m wet-bulb score (30 F or colder counts fully, 36 F or warmer not at all). That is scaled from 60 to 100 percent by snow growth support, the mean of cloud top colder than -10 C (full marks) to warmer than -6 C (none), saturated DGZ depth (3000 ft is full), DGZ omega (-10 ub/s is full) and 850-700 hPa frontogenesis (5 is full); missing fields drop out of the mean. It is drawn only where the model has precipitation at or above the cutoff under Options. Under 25: rain or mix favored; 25-60: marginal; 60-75: snow likely; 75 and up: snow likely with good growth support. A sure snow type with no growth support scores 60. The weights and cutoffs are my judgment calls and are not fitted to observations, so read it as where the signals agree, not as a probability. *Snow growth support* shows the growth half alone.
- **QPF and snowfall by period**: 1, 3, 6, 12, 24 and 48 hour totals ending at the valid time, built from the hourly grids. They ignore the Time window setting; snowfall uses the snow-to-liquid ratio chosen in Options. HRRR reaches 18 hours in most cycles and RRFS about 36, so the 24 and 48 hour totals cover only the hours that exist and the legend says so.
- **Freezing rain and ice by period**: for 1, 3, 6, 12, 24 and 48 hours ending at the valid time, the liquid that fell as freezing rain and an **estimated flat-surface ice accretion**. The ice estimate is my own approximation, not the operational NWS FRAM/FRANA. A wet surface at 0 C loses heat to the air by convection (coefficient 5.7 + 3.8 x 10 m wind in m/s, W/m2/K) and evaporation (Lewis relation, model surface pressure and dew point); the share of the falling water that can freeze with that heat (capped at 1) becomes ice at 0.917 density. It is zero at or above 0 C. Left out: long-wave and solar exchange, the heat the drops carry, runoff, sub-hourly rate changes, and the extra ice that wires and branches collect, so it describes ice on a flat surface and not on trees or power lines. The 10 m model wind is stronger than the wind at the surface, which pulls the estimate high in sheltered places. The hourly estimate is stored (`zr_ice`) and summed in the browser like QPF.
- **925 and 850 hPa temperature advection** (-V.grad(T), F per 3 h, blue cold and red warm) and their layer mean. Winds are grid-relative. Advection is a regional signal, so temperature and wind are smoothed with a 10-cell (30 km) Gaussian before the gradient is taken; at 3 km the 925 hPa gradients are mostly terrain noise (in one storm the 5th percentile was -24 F/3h with 4-cell smoothing and -9 F/3h with 10-cell). The build therefore reads 30 cells around the domain instead of 10. The scale runs -16 to +16 F per 3 h with a neutral white at zero, and contours at 0 and plus or minus 8. Blank where the level is below ground.
- **Model sounding**: click the map, then Sounding in the point card for a Skew-T of the nearest 12 km point at the valid time: temperature, dew point and wet-bulb, the 0 C isotherm, the -12 to -18 C growth zone (shaded), wind barbs at the surface, 925, 850, 700 and 500 hPa, a text summary of the 0 C crossings and the warmest layer aloft, and a **surface precipitation type banner** per model from the Revised Bourgouin method run on that same profile (the same probabilities and mixing rule as the type maps; percent is the probability). A dashed banner means the model has no precipitation at that point this hour, so the type is what the profile would give. The shading follows the wet-bulb curve against 0 C: red where it is above (melting energy), blue where below (refreezing energy), for the first model drawn. In blend mode both models are drawn (HRRR solid, RRFS dashed). The profile has the 21 pressure levels from 1000 to 500 hPa that the build reads, plus 2 m values, so its vertical detail is coarser than the native 50 levels, and the profile is cut at 500 hPa. It is stored every 4th grid point (12 km) and costs about 340 kB per model and forecast hour (about 19 MB for a full run); the file for a frame is only fetched when you open a sounding.
- **Lightning and thundersnow** (own menu group): ingredient maps plus two combined screening indices.
  - *What lightning needs.* Charging comes mainly from rebounding collisions between ice crystals and graupel in the presence of supercooled liquid water, in the layer from about -10 to -20 C; the field work on winter-cyclone lightning (Rauber et al. 2014) found graupel, ice and supercooled water together at exactly those temperatures, with enhanced radar spectrum width, i.e. turbulent updrafts. A strong enough updraft has to keep supplying liquid and lifting ice. Radar practice for first lightning is 30-40 dBZ at the -10 C level (the Larsen area; Roeder and Pinder, Gremillion and Orville), and snow echoes are weaker than summer cells. Winter lightning is mostly elevated convection above a stable layer, often with only tens of J/kg of CAPE, and lake-effect cases had more than 0.1 g/m3 of supercooled water and more than 1 km of cloud between -10 and -25 C.
  - *Stored ingredients, per hour from both models.* From the model's own pressure-level cloud water, snow, graupel and cloud ice (every 25 hPa from 900 to 500) and omega: the **lightning potential** (layer mean of eps times updraft squared between -10 and -20 C, the idea of the Lightning Potential Index of Yair and Lynn; eps = 2 sqrt(Qi Ql)/(Qi + Ql) with liquid = cloud water and ice = snow + graupel + cloud ice, a simplification because graupel alone is rare in winter bands), **supercooled cloud water** (g/m3), **upward graupel flux** (updraft x density x graupel, the McCaul et al. Lightning Forecast Algorithm proxy, taken over -10 to -20 C instead of only -15 C), **vertically integrated ice** (900-500 hPa), and the **depth of cloud holding ice and liquid together** (-5 to -25 C). From the surface files: most unstable CAPE of the lowest 255 hPa, the model lightning threat (HRRR instantaneous, RRFS hourly maximum, so RRFS reads higher), the hourly maximum updraft, reflectivity at the -10 C level (instant) and its hourly maximum. Warm-season storms whose -10 C level is above 500 hPa read zero in the charging-layer ingredients, because the model levels stop at 500 hPa.
  - *The Lightning production index (0-100)* is built in the browser, so the weights can be changed without rebuilding data. Relative weights: charging-layer potential 22 percent (0.05-2 J/kg), upward graupel flux 12 (0.02-0.5 g/m2/s), supercooled water 8 (0.02-0.2 g/m3), depth of ice and liquid together 8 (1000-6000 ft), updraft 14 (0.5-3 m/s), hourly maximum -10 C reflectivity 14 (15-35 dBZ), elevated CAPE 12 (0-100 J/kg), theta-e falling with height 6 (0-10 K), cloud top 4 (-15 to -30 C). Weights are averaged over the ingredients the model provides, then multiplied by a gate that needs an echo at the -10 C level (10 to 20 dBZ). Where the model makes lightning itself (threat 0.1 to 1) the index is at least 90 percent of that. The **Thundersnow potential index** is the same index drawn only where the model has snow at the surface (Revised Bourgouin P(snow) 30 to 70 percent opens the gate).
  - *How it was checked.* `lightning_check.py` scores the index against GOES-16 GLM flashes for an archived HRRR case. I ran it once, on the January 29, 2022 nor'easter (HRRR 06Z cycle, valid 12 to 21Z, 30 km blocks with precipitation, a flash within 30 minutes): 19 blocks had flashes, all in offshore convection and none with a 2 m temperature under 2 C, so **it says nothing yet about thundersnow**. The index scored AUC 0.90 (0.5 is no skill); at 25 it caught 89 percent of flash blocks and flagged 28 percent of the other precipitation blocks, at 40 it caught 68 percent and flagged 9 percent. Among single ingredients, elevated CAPE (0.92), theta-e lapse (0.91), hourly maximum -10 C reflectivity (0.90), updraft (0.89) and the model lightning threat (0.91) did best; the charging-layer microphysics (potential 0.64, graupel flux 0.70, supercooled water 0.67, depth 0.68) did worse, and cloud-top temperature had no skill (0.36). Two choices are therefore fitted to that one case, in-sample: an earlier second gate on the depth of ice-and-liquid cloud lowered the AUC from 0.90 to 0.80 and was removed, and the cloud-top weight was cut from 8 to 4 percent. The other weights are my judgment from the literature. Lake-effect days I tried (November 18-19 and December 24, 2022) had too few GLM flashes to test with; GLM sees weak winter flashes poorly, so an unflagged block is not proof that there was no lightning. More cases, especially real thundersnow, are needed before trusting the weights.
- **Snow squalls** (own menu group): the **Snow squall parameter (SNSQ)** of Banacos, Loconto and DeVoir (2014, NWS Burlington), plus the maps it is made from. SNSQ = ((0-2 km mean RH - 60 percent) / 15 percent) x ((4 - theta-e change from the surface to 2 km AGL) / 4) x (0-2 km mean wind / 9 m/s). It is zero where either of the first two terms is negative and where the 2 m wet-bulb is above 1 C (33.8 F). It is formed in the browser from stored maps of each model: 0-2 km mean relative humidity, theta-e at 2 km AGL minus surface theta-e (from the profile rebuilt from the 25 hPa levels, linear in height), and 0-2 km mean wind (10 m wind plus the 925, 850 and 700 hPa winds, averaged by height). Also stored: surface-based CAPE (the best single discriminator in the Burlington study) and 925 hPa frontogenesis for the lift, which SNSQ does not measure. Hidden under 0.1, and not limited to model precipitation, as in the NWS maps.
  - *What the literature says.* In 36 northern New York and Vermont events the median 0-2 km theta-e change was about -1 K, median 0-2 km wind about 26 mph and median surface-based CAPE 36 J/kg. Nearly all events had SNSQ of 0.1 or more, but false alarms were 40-50 percent below 1.0, so the parameter says where squalls are possible, and a front or trough has to supply the lift. The authors also note finer-resolution input gives larger values, so values here, from 3 km models, will not match NWS maps exactly.
  - *Not checked.* I implemented the published formula and tested the arithmetic and the layer averaging, but I have not compared the maps with observed squalls (ASOS visibility and gust reports), and the 25 hPa vertical spacing is coarser than the native levels used in the paper.
- **Reflectivity by precipitation type** colors simulated composite reflectivity by the blended Revised Bourgouin type: usual radar colors for rain, blues for snow, pinks for sleet, purples for freezing rain.
- **850-700 hPa frontogenesis** (Petterssen, smoothed, K per 100 km per 3 h), 700 hPa omega and RH, 850 hPa wind.
- **Lapse rates** (surface-700, 850-700, 700-500 hPa), **850-500 hPa theta-e difference**, and the 1000-500, 1000-850 and 850-700 hPa **thickness** lines.
- **Surface**: 2 m temperature, dew point, wet-bulb, MSLP, 10 m wind and gust, visibility, composite reflectivity, snow depth, terrain.
- **Blizzard criteria** shows one instant of visibility at or below a quarter mile with gusts at or above 35 mph. A real warning needs three hours of it.

## Base map

The old CARTO tile layer now requires an API key, so the base map is drawn by `basemap.js` from `basemap.json` and nothing can expire. Cartographic choices:

- Layer order: ocean, land, shaded relief (optional), lakes, rivers, then above the weather layer the graticule (optional), counties, coastline and lake shores (own toggle, on by default), states and provinces, the international border and labels. Boundaries and labels sit above the data so they stay readable.
- Line hierarchy by weight, value and casing: the international border is darkest and heaviest with a pale casing, states and provinces are mid-grey, counties are thin and faint and only draw from zoom 6.
- Places are tiered by population and appear as the zoom allows. Labels have halos and are placed greedily in priority order (country, state or province, water, capitals, then cities by size); a label that would overlap a more important one is dropped. Marker dots draw only when their name fits.
- Water names are blue italics and state names spaced capitals, so type style alone says what a label is.
- Shaded relief comes from the model's own 3 km terrain grid, lit from the northwest, so it shows ranges, not valleys. The Esri topographic and imagery tile sets remain as optional choices (no key needed; their terms apply).
- The map is Web Mercator and always north-up, so there is no north arrow. The scale bar is in miles.

## Color ramps

Where a standard exists the ramp follows it; the rest follow ramps from your earlier projects. Check the QPF table against the current WPC graphics, because I rebuilt it from memory of the WPC color table.

- QPF (total precipitation, hourly and 1-48 h totals): the 15 classes of the NWS Boston/Taunton total precipitation legend you attached, lower edges 0.01, 0.10, 0.25, 0.50, 1.00, 1.50, 2.00, 3.00, 4.00, 6.00, 8.00, 10.00, 15.00, 20.00 and 30.00 in. Greens to 1 in, yellow-orange-red 1.5 to 6 in, then dark red, maroon, purple and pink.
- Snowfall (all snowfall totals, model snow depth and the high/low-end products): the 12 classes of the NWS Boston/Taunton total snow legend you attached, lower edges 0.1, 1, 2, 3, 4, 6, 8, 12, 18, 24, 30 and 36 in, light blue through navy for under 6 in, then yellow, orange, red and dark maroon. Contours stay at 1, 4, 8 and 12 in (the thresholds used in the WPC-HMT Winter Weather Experiment). This replaces the earlier all-blue snow ramp, so snow no longer shares its cool blue-purple look with the other frozen types; frozen precipitation (liquid equivalent), sleet and freezing rain keep the cooler ramps below.
- Temperature (2 m temperature, dew point, wet-bulb, wind chill, saturated-layer top temperature, and 925, 850 and 700 hPa temperature): the WPC minimum/maximum temperature legend you attached, 30 classes of 5 °F from below -40 °F to 100 °F and above, with the colors blended between class centers rather than stepped. °C products are converted to °F to look up the color, so 0 °C sits at the 32 °F color. The 2 m legends now run -20 to 70 °F. Thickness keeps its own blue-to-red ramp because it is a height, not a temperature.
- Temperature advection: blue (cold) through white to orange and brown (warm), at -20 to +20 F per 3 h. Flat ice accretion: pale cyan to deep violet at 0.01, 0.05, 0.10, 0.25, 0.50, 0.75 and 1.00 in.
- Wind (10 m wind, gust and 850 hPa wind, mph): the 17 classes of the NWS Portland/Gray maximum wind gust legend you attached (WPC-style), lower edges 0, 6, 11, 16, 21, 26, 31, 36, 41, 46, 51, 61, 71, 81, 101, 121 and 141 mph, dark blue through cyan and green to yellow and orange for 36-50 mph, red from 61, dark red and maroon above 80, then pink at 121 and above. Colors are sampled from the legend swatches. The gust contour stays at 35 mph (blizzard criterion).
- Snow squall parameter: six steps at 0.1, 0.5, 1, 2, 3 and 4, pale cyan through blue and indigo to deep magenta. The 0-2 km wind map uses the wind legend above.
- Lightning and thundersnow indices: six steps at 10, 25, 40, 60, 75 and 90, pale violet to deep violet.
- Frozen precipitation (liquid equivalent), sleet and freezing rain: cooler blue, pink and purple ramps, with freezing rain contours at 0.01, 0.10 and 0.25 in.
- Snow-to-liquid ratio: yellow-green-blue, 5 to 25. Melting level: blue (low) to red (high). Moist PV: purple for unstable, blue for stable.
- Reflectivity: sampled from the colorbars of the WeatherBELL HRRR "Composite Reflectivity + Precip Type" image you supplied. Rain is 63 one-dBZ cells from 9 to 72 dBZ (gray, green, yellow, orange, red, magenta); snow, sleet and freezing rain are 30-cell ramps (pale cyan to navy, peach to red, pink to purple). The image does not label the frozen-type bars, so spreading them over the same 9-72 dBZ range is my assumption; the colors are read straight off the image. Light echoes are drawn from 9 dBZ, pale gray, as in that product, and the lightest snow cyan is faint on the light base map.
- Snow likelihood and snow growth support: six steps at 10, 25, 40, 60, 75 and 90, pale lavender through blue to deep purple (growth support uses yellow-green-blue).

## From the 2025 WPC-HMT Winter Weather Experiment report

Points from the report that shaped the products (it describes cases from winter 2024-25, not this tool):

- The model's own ASNOW uses the lowest-model-level temperature (LLT) for its ratio, and in the cases studied it tended to overforecast in surface inversions and near-freezing events. It is labeled that way here, and the other ratio methods sit beside it.
- Ratios amplify QPF errors, and none of the methods account for melting and settling of wet snow on warm ground, which inflated early-season totals. The product notes say so.
- A high-end snowfall scenario was judged useful for impact messaging, so there are high-end, low-end and spread maps across the six methods. Forecasters also warned that a worst case can overstate the area of heavy snow.
- Forecasters outlined 1, 4 and 12 in (and 8 in in one case) for snow and 0.01, 0.10 and 0.25 in for freezing rain, so those are the contour levels.
- Freezing drizzle and non-classical freezing rain (saturated and sub-freezing without a warm nose, cloud top warmer than about -6 C) were a recurring miss, which is why the cloud-top temperature and freezing drizzle flag exist.
- Hourly precipitation type can miss rapid flips between snow and freezing rain; the type maps here are also hourly.

Not built, and worth considering next: a hodograph and CAPE-style indices on the sounding, an ensemble or REFS blend, and radar-style ice accretion with elevated-object geometry.

## Limits and things to know

- This is model guidance computed from 25 hPa pressure-level data, not observations. Heights are rebuilt by hypsometric integration and match native model heights to about 2 m RMS in testing. Profiles are coarser than a sounding, so thin warm noses and shallow layers can be missed.
- The Kuchera method has no peer-reviewed paper behind it, and the 3 to 35 clamp on the ratio is this tool's choice.
- In the Bourgouin freezing-rain term the source text I worked from printed a coefficient that looked like a typo (-22.1). I used -2.21, which is consistent with the published zones of the method. Check it against the paper before trusting freezing rain probabilities for a real forecast.
- The model hours available: hourly to 18 for every cycle, to 36 for the 00, 06, 12 and 18Z cycles. Totals use only the hours each model provides, and the legend says when a window starts before the first frame.
- Frontogenesis uses grid-relative winds and a 2-cell Gaussian smoothing, so the values are smoother than a CAVE or AWIPS display. Temperature advection uses 10-cell (30 km) smoothing for the same reason, so it will not show features smaller than about 100 km.
- The lightning index is only lightly checked (see above): weights are mostly judgment, two choices were fitted to one offshore case, and it has not been tested on real thundersnow. The model lightning, CAPE, updraft and hydrometeor fields are the models' own and carry their biases (graupel in particular depends on the microphysics scheme); HRRR and RRFS define the lightning field differently.
- Ice accretion is an approximation (see above) and has not been compared with ice reports or with FRAM output. Treat it as a way to rank areas; real ice on trees and wires can exceed it.
- SNSQ is a literature formula applied to 3 km model output and has not been verified here against observed squalls. It also cannot see lift: a high value with no front or trough nearby usually gives only flurries.
- County lines only; NWS county warning area boundaries are not included.
- The vector base map is bundled; only the optional Esri topographic and imagery choices fetch tiles.
- The KAKQ coefficients (-0.1621 and 257.98) and the Cobb ratio table are copied from your earlier projects; I could not re-confirm them against a primary source in this session, so check them before relying on those two methods.
- The banding checklist, freezing drizzle flag and melting level are diagnostics I defined from rules of thumb and the profile; none has been verified against observations.
- The test data had moderate snow at most (about 5 in in six hours at 12:1, peak) and no significant ice, so heavy-snow and ice maps were tested for plumbing and arithmetic, not for realism. The period totals were checked against a hand sum of the hourly grids at three points.
- The snow likelihood index has not been verified against observed precipitation type (METAR, mPING). Treat it as a way to see where the signals agree.
- Guidance only. Check observations, and your local NWS office, before making decisions.

## Data size and build time

A full build (HRRR through f18 plus RRFS through f18 in my last test, 38 frames) wrote 178 files, 62 MB, and took about 3 minutes on a 2-core machine; each worker peaks near 0.6 GB of memory. The browser loads only the products you open, roughly 0.5 to 2.5 MB each. Files are quantized to 8 or 16 bits, delta-coded and deflated, and the browser inflates them with `DecompressionStream`. Pages allows 1 GB per site and every build replaces the last one, so nothing accumulates.

## Sources

- HRRR and RRFS on the NOAA Open Data Dissemination program (AWS buckets `noaa-hrrr-bdp-pds` and `noaa-rrfs-ops-pds`)
- Birk, K., E. Lenning, K. Donofrio and M. Friedlein, 2021: A revised Bourgouin precipitation type algorithm. Weather and Forecasting
- Stull, R., 2011: Wet-bulb temperature from relative humidity and air temperature. J. Appl. Meteor. Climatol.
- Natural Earth (public domain; US county lines from the Census Bureau)
- Bartolini, W. M., J. Correia Jr., T. Burg and S. Trojniak, 2025: 15th Annual WPC-HMT Winter Weather Experiment Final Report
- Rauber, R. M., et al., 2014: Stability and charging characteristics of the comma head region of continental winter cyclones. J. Atmos. Sci., 71, 1559-1582
- McCaul, E. W., Jr., S. J. Goodman, K. M. LaCasse and D. J. Cecil, 2009: Forecasting lightning threat using cloud-resolving model simulations. Wea. Forecasting
- Yair, Y., B. Lynn, et al., 2010: Predicting the potential for lightning activity in Mediterranean storms based on the WRF model dynamic and microphysical fields. J. Geophys. Res., 115
- Banacos, Loconto and DeVoir, 2014: the NWS Burlington study that defines the snow squall parameter (title and venue not re-checked in this session; see the NWS Burlington and Boston winter diagnostics pages); NWS Snow Squall Warning criteria (operational November 2018); Colby et al., 2022: shallow convective snow squall lines in southern New England (Mon. Wea. Rev.)
- GOES-R Geostationary Lightning Mapper L2 flashes, `noaa-goes16` bucket (used only by `lightning_check.py`)
- Leaflet 1.9.4, BSD 2-clause (see `LEAFLET-LICENSE`)
