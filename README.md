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

If the first deploy fails with a Pages permission error, the Pages source setting in step 2 was not saved. Scheduled workflows are paused by GitHub after 60 days without repo activity; re-enable from the Actions tab if that happens.

## Files

| File | Purpose |
| --- | --- |
| `build.py` | Finds the newest complete HRRR and RRFS cycles, fetches only the needed GRIB messages by byte range, runs the diagnostics, writes `data/` |
| `thermo.py` | Wet-bulb, profile assembly, revised Bourgouin, warm nose, DGZ, Kuchera, frontogenesis, lapse rates |
| `derive.py` | Turns decoded model fields into the map products |
| `products.py` | Product catalog: units, encodings, color ramps, contour levels, one-line explanations |
| `index.html`, `style.css`, `app.js` | The viewer |
| `bounds.json` | State, national and county lines (Natural Earth and Plotly county data), regenerate with `python build.py --bounds` |
| `leaflet.js`, `leaflet.css` | Leaflet 1.9.4, vendored |
| `test_blender.py` | Offline tests (`python -m pytest -q`) |
| `.github/workflows/update.yml` | Hourly build and Pages deploy |
| `.github/workflows/tests.yml` | Tests, run separately so a test failure never blocks fresh data |

## How the blend works

HRRR and RRFS CONUS use the same 3 km Lambert grid, so blending is cell for cell with no regridding. The page works in two steps:

- Model frames are matched by **valid time**. The newest complete cycle is used for each model, and the two may differ (RRFS is often an hour or more behind). Where only one model has a frame, the page shows that model and says so in the legend.
- The blend is a weighted mean (slider), or the higher or lower of the two. "RRFS minus HRRR" shows where they disagree, which is often more useful than the blend itself.
- Precipitation type maps blend **votes**, not temperatures: each model's type is turned into 0 to 1 per category, weighted, then drawn as the winner, or a mixed color when the runner-up is close. They draw only where a model has at least the chosen precipitation rate.
- Snowfall is built per hour from the liquid that fell as snow times a ratio (10, 12, 13, Kuchera, or the model's own snowfall) and summed over the chosen window.

## Diagnostics and what they mean

- **Wet-bulb** is computed from temperature, humidity and pressure at every level (Stull first guess plus Newton iterations). The 32 F wet-bulb line is a better rain-snow guide than the dry-bulb line when the air is dry.
- **Revised Bourgouin** (Birk et al. 2021): melting energy (METw) and refreezing energy (RETw) of the wet-bulb profile, plus an ice-nuclei check (saturated layer at least 1 km deep with RH over ice above 75 percent, dry gaps up to 1.5 km tolerated). Gives probabilities for snow, sleet, freezing rain and rain.
- **Wet-bulb zero height**, **freezing level**, **warm nose** (temperature and depth of the elevated layer above 0 C over a sub-freezing layer).
- **Dendritic growth zone** (-12 to -18 C): depth, depth that is saturated, mean RH, mean omega and OPRH (omega times precipitable water times RH).
- **Kuchera ratio**, 12 + 2(271.16 K minus Tmax) when Tmax is above 271.16 K, otherwise 12 + (271.16 K minus Tmax), Tmax the warmest temperature from the surface to 500 hPa.
- **850-700 hPa frontogenesis** (Petterssen, smoothed, K per 100 km per 3 h), 700 hPa omega and RH, 850 hPa wind.
- **Lapse rates** (surface-700, 850-700, 700-500 hPa), **850-500 hPa theta-e difference**, and the 1000-500, 1000-850 and 850-700 hPa **thickness** lines.
- **Surface**: 2 m temperature, dew point, wet-bulb, MSLP, 10 m wind and gust, visibility, composite reflectivity, snow depth, terrain.
- **Blizzard criteria** shows one instant of visibility at or below a quarter mile with gusts at or above 35 mph. A real warning needs three hours of it.

## Limits and things to know

- This is model guidance computed from 25 hPa pressure-level data, not observations. Heights are rebuilt by hypsometric integration and match native model heights to about 2 m RMS in testing. Profiles are coarser than a sounding, so thin warm noses and shallow layers can be missed.
- The Kuchera method has no peer-reviewed paper behind it, and the 3 to 35 clamp on the ratio is this tool's choice.
- In the Bourgouin freezing-rain term the source text I worked from printed a coefficient that looked like a typo (-22.1). I used -2.21, which is consistent with the published zones of the method. Check it against the paper before trusting freezing rain probabilities for a real forecast.
- The model hours available: hourly to 18 for every cycle, to 36 for the 00, 06, 12 and 18Z cycles. Totals use only the hours each model provides, and the legend says when a window starts before the first frame.
- Frontogenesis uses grid-relative winds and a 2-cell Gaussian smoothing, so the values are smoother than a CAVE or AWIPS display.
- County lines only; NWS county warning area boundaries are not included.
- The basemaps come from CARTO and Esri tile servers and need internet access from the viewer's browser. Their terms apply.
- Guidance only. Check observations, and your local NWS office, before making decisions.

## Data size and build time

A full build (HRRR through f36 plus RRFS through f18 in my test) wrote 94 files, 49 MB, and took about 3 minutes on a 2-core machine. The browser loads only the products you open, roughly 0.5 to 2.5 MB each. Files are quantized to 8 or 16 bits, delta-coded and deflated, and the browser inflates them with `DecompressionStream`. Pages allows 1 GB per site and every build replaces the last one, so nothing accumulates.

## Sources

- HRRR and RRFS on the NOAA Open Data Dissemination program (AWS buckets `noaa-hrrr-bdp-pds` and `noaa-rrfs-ops-pds`)
- Birk, K., E. Lenning, K. Donofrio and M. Friedlein, 2021: A revised Bourgouin precipitation type algorithm. Weather and Forecasting
- Stull, R., 2011: Wet-bulb temperature from relative humidity and air temperature. J. Appl. Meteor. Climatol.
- Natural Earth (public domain) and Plotly county data
- Leaflet 1.9.4, BSD 2-clause (see `LEAFLET-LICENSE`)
