/* Winter weather blender: viewer.
 * Reads data/manifest.json and the per-model, per-product grids written by build.py, blends HRRR and RRFS in the browser, and paints the result on a
 * Leaflet map through a canvas that samples the models' Lambert grid for every screen pixel.
 */
'use strict';
(function () {

// ================================================================================== basics
const DATA = 'data/';
const MODELS = ['hrrr', 'rrfs'];
const MLABEL = { hrrr: 'HRRR', rrfs: 'RRFS' };
const $ = (s) => document.querySelector(s);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const HOUR = 3600e3;
// if basemap.js did not load (stale cache, or a deploy that missed it) the weather data must still work, just on a plain background
if (!window.BM) {
  console.warn('basemap.js did not load: drawing weather data without the vector basemap');
  window.BM = { opt: {}, init() {}, set() {}, load: async () => false, setRelief() {}, redraw() {}, ready: () => false };
}

const S = {
  man: null, product: 't2m', mode: 'blend', method: 'mean', w: 0.5, ti: 0, times: [], idx: { hrrr: null, rrfs: null },
  opacity: 0.85, smooth: true, accum: '6', ratio: 'kuchera', thr: 0.003,
  base: 'light', theme: 'light', states: true, counties: false, labels: true, relief: false, grat: false, scale: true, shore: true, self: true, lines: {},
  playing: false, cur: null, view: null, point: null,
};

// ================================================================================== color ramps (ColorBrewer)
// ---- reflectivity colors, sampled from the WeatherBELL HRRR "Composite Reflectivity + Precip Type" colorbars (the 2 Mar 2025 image you supplied)
// Rain: 63 cells of 1 dBZ, 9 to 72 dBZ (nothing is drawn under 9). Snow, sleet and freezing rain: 30 cells each across the same range.
// The picture does not label the frozen-type bars, so spreading them over 9-72 dBZ is an assumption; the colors themselves are read off the image.
const REFL_MIN = 9, REFL_MAX = 72, REFL_N = REFL_MAX - REFL_MIN;
const REFL_RAIN = [
  '#c9c9c9', '#c5c5c6', '#b1b1b1', '#a3a3a4', '#959595', '#767676', '#686869', '#5a5a5a', '#4c784c',
  '#448944', '#3c993c', '#28bf28', '#1cd31c', '#0ee70e', '#02fd02', '#0af50a', '#11ec11', '#24db24',
  '#2cd32c', '#30c930', '#2ab32a', '#28a728', '#269d26', '#2e911e', '#52a318', '#74b314', '#bbd506',
  '#dde502', '#efed0a', '#efe736', '#efe54c', '#efe162', '#efd378', '#eec168', '#efb158', '#ee8d37',
  '#ee7c26', '#ee6e22', '#f75626', '#fb442b', '#fb442b', '#f13435', '#f13435', '#d33048', '#b42f5a',
  '#b13060', '#b13060', '#b13060', '#b13060', '#b13060', '#b13060', '#b43a84', '#b43a84', '#b64cbe',
  '#c14dd7', '#c14dd7', '#dd24e8', '#ee16f5', '#ee16f5', '#fe3ffe', '#fe3ffe', '#fd7dfd', '#ffd5ff',
];
const REFL_FROZEN30 = {
  snow: [
  '#c9ffff', '#bbf5ff', '#adebff', '#a1e1ff', '#93d7ff', '#85cdff', '#78c1ff', '#6ab7ff', '#5cadff', '#50a3ff',
  '#4299ff', '#348fff', '#2885ff', '#1a7aff', '#1a7aff', '#005ef5', '#005ef5', '#0058eb', '#0050e1', '#024bd5',
  '#0042cb', '#003cc0', '#0036b7', '#002eab', '#0028a1', '#002297', '#001a8d', '#001481', '#000d76', '#00076c',
],
  sleet: [
  '#f9ddcc', '#f9ddcc', '#f9ddcc', '#f9d0c1', '#f9d0c1', '#f9d0c1', '#f9c5b7', '#f9c5b7', '#f9bbae', '#f9bbae',
  '#f8b5a4', '#f9aca0', '#f9aca0', '#f99f94', '#f99f94', '#f99f94', '#f9958b', '#f9958b', '#f88d85', '#f88d85',
  '#f98078', '#f98078', '#f98078', '#f8766f', '#f7706e', '#f7706e', '#f96963', '#f96963', '#f95957', '#f95957',
],
  zr: [
  '#fc92ef', '#fc92ef', '#f386e9', '#f386e9', '#eb78df', '#eb78df', '#eb78df', '#eb78df', '#e36cd7', '#e36cd7',
  '#dc5fcf', '#dc5fcf', '#d14dc3', '#d14dc3', '#d14dc3', '#d14dc3', '#c740ba', '#c740ba', '#c740ba', '#bd2faf',
  '#bd2faf', '#bd2faf', '#b524a7', '#b31ea3', '#af189f', '#af189f', '#a9119b', '#a9119b', '#8f0c91', '#5e0881',
],
};
const reflSpread = (a) => Array.from({ length: REFL_N }, (_, i) => a[Math.min(a.length - 1, Math.floor(i * a.length / REFL_N))]);
const REFL_BY_TYPE = { rain: REFL_RAIN, snow: reflSpread(REFL_FROZEN30.snow), sleet: reflSpread(REFL_FROZEN30.sleet), zr: reflSpread(REFL_FROZEN30.zr) };
const RAMPS = {
  Blues: ['#f7fbff', '#deebf7', '#c6dbef', '#9ecae1', '#6baed6', '#4292c6', '#2171b5', '#08519c', '#08306b'],
  GnBu: ['#f7fcf0', '#e0f3db', '#ccebc5', '#a8ddb5', '#7bccc4', '#4eb3d3', '#2b8cbe', '#0868ac', '#084081'],
  PuBu: ['#fff7fb', '#ece7f2', '#d0d1e6', '#a6bddb', '#74a9cf', '#3690c0', '#0570b0', '#045a8d', '#023858'],
  PuBuGn: ['#fff7fb', '#ece2f0', '#d0d1e6', '#a6bddb', '#67a9cf', '#3690c0', '#02818a', '#016c59', '#014636'],
  BuPu: ['#f7fcfd', '#e0ecf4', '#bfd3e6', '#9ebcda', '#8c96c6', '#8c6bb1', '#88419d', '#810f7c', '#4d004b'],
  RdPu: ['#fff7f3', '#fde0dd', '#fcc5c0', '#fa9fb5', '#f768a1', '#dd3497', '#ae017e', '#7a0177', '#49006a'],
  Purples: ['#fcfbfd', '#efedf5', '#dadaeb', '#bcbddc', '#9e9ac8', '#807dba', '#6a51a3', '#54278f', '#3f007d'],
  Greens: ['#f7fcf5', '#e5f5e0', '#c7e9c0', '#a1d99b', '#74c476', '#41ab5d', '#238b45', '#006d2c', '#00441b'],
  BuGn: ['#f7fcfd', '#e5f5f9', '#ccece6', '#99d8c9', '#66c2a4', '#41ae76', '#238b45', '#006d2c', '#00441b'],
  YlGnBu: ['#ffffd9', '#edf8b1', '#c7e9b4', '#7fcdbb', '#41b6c4', '#1d91c0', '#225ea8', '#253494', '#081d58'],
  YlOrRd: ['#ffffcc', '#ffeda0', '#fed976', '#feb24c', '#fd8d3c', '#fc4e2a', '#e31a1c', '#bd0026', '#800026'],
  Spectral: ['#9e0142', '#d53e4f', '#f46d43', '#fdae61', '#fee08b', '#ffffbf', '#e6f598', '#abdda4', '#66c2a5', '#3288bd', '#5e4fa2'],
  Omega: ['#f7fcfd', '#e0ecf4', '#bfd3e6', '#9ebcda', '#8c96c6', '#8c6bb1', '#88419d', '#6e016b'],
  Visibility: ['#f7f4f9', '#e7e1ef', '#d4b9da', '#c994c7', '#df65b0', '#e7298a', '#ce1256', '#91003f'],
  Lapse: ['#f7fbff', '#c6dbef', '#9ecae1', '#fee391', '#fec44f', '#fe9929', '#ec7014', '#cc4c02', '#8c2d04'],
  Terrain: ['#f7fcf5', '#d9f0d3', '#a6dba0', '#fee391', '#d9a05b', '#a6611a', '#7f3b08'],
  // NWS Boston/Taunton total snow forecast legend: <1, 1-2, 2-3, 3-4, 4-6, 6-8, 8-12, 12-18, 18-24, 24-30, 30-36, 36+ in
  Snow: ['#bdd7e7', '#6baed6', '#3182bd', '#08519c', '#082694', '#ffff96', '#ffc400', '#ff8700', '#db1400', '#9e0000', '#690000', '#360000'],
  // NWS Boston/Taunton total precipitation legend: 0.01-0.09, 0.10, 0.25, 0.50, 1.00, 1.50, 2.00, 3.00, 4.00, 6.00, 8.00, 10.00, 15.00, 20.00, 30.00+ in
  QPF: ['#c7e9c0', '#a1d99b', '#74c476', '#31a353', '#006d2c', '#ffff8a', '#ffcc4f', '#fe8d3c', '#fc4e2a', '#d61a1c', '#ad0026', '#700026', '#3b0030', '#4c0073', '#ffdbff'],
  // frozen liquid equivalent: cool, light blue to deep purple, so it reads apart from the rain ramp
  Frozen: ['#deebf7', '#9ecae1', '#4292c6', '#2171b5', '#08519c', '#6a51a3', '#54278f', '#3f007d', '#49006a'],
  // flat ice accretion (in): 0.01 0.05 0.10 0.25 0.50 0.75 1.00; cool cyan to deep violet, apart from the Purples used for freezing-rain liquid
  Ice: ['#d9f0f7', '#a9d3ec', '#7fb0e4', '#6f8bd6', '#6a5fc4', '#522ea4', '#37096f'],
  // wind speed, mph: the 17 classes of the NWS Portland/Gray maximum wind gust legend (0-5 ... 141-150), colors sampled from it
  Wind: ['#103f78', '#225ea8', '#1d91c0', '#41b6c4', '#7fcdbb', '#b4d79e', '#dfff9e', '#ffffa6', '#ffe873', '#ffc400', '#ffaa00', '#ff5900', '#ff0000', '#a80000', '#6e0000', '#ffbee8', '#ff73df'],
  // snow squall parameter 0.1 / 0.5 / 1 / 2 / 3 / 4: pale cyan through blue and indigo to deep magenta
  Squall: ['#d8f1f7', '#92d0e8', '#4aa3d8', '#2e63b8', '#5a3a9e', '#8c1c7a'],
  // lightning / thundersnow indices 10 / 25 / 40 / 60 / 75 / 90: pale violet to deep violet
  Thunder: ['#efe6f7', '#d3b8ec', '#b387df', '#8f58c9', '#6a2fa8', '#3b0f78'],
  Drizzle: ['#f4a6c8', '#a4126e'],
  // snow likelihood index 10 / 25 / 40 / 60 / 75 / 90: pale lavender (marginal) through blue to deep purple (snow, good growth support)
  SnowLik: ['#e4e0f0', '#bcc9e8', '#7fa9dc', '#3b78c4', '#1b4b9b', '#3f0f7a'],
  Spread: ['#ffffcc', '#ffeda0', '#fed976', '#feb24c', '#fd8d3c', '#fc4e2a', '#e31a1c', '#bd0026', '#800026'],
  Reflectivity: REFL_RAIN,
};
const STEPPED = new Set(['Reflectivity']);
// diverging ramps: [from the low end up to the neutral value, from the neutral value up to the high end]
const DIVERGING = {
  Temp: [['#313695', '#4575b4', '#74add1', '#abd9e9', '#e0f3f8'], ['#ffffbf', '#fee090', '#fdae61', '#f46d43', '#d73027', '#a50026']],
  Thickness: [['#313695', '#4575b4', '#74add1', '#abd9e9', '#e0f3f8'], ['#ffffbf', '#fee090', '#fdae61', '#f46d43', '#d73027', '#a50026']],
  // temperature advection: blue cold, white zero, red warm
  TAdv: [['#08306b', '#08519c', '#3182bd', '#6baed6', '#c6dbef', '#f4f4f4'], ['#f4f4f4', '#fdd0a2', '#fd8d3c', '#e6550d', '#a63603', '#5a1a02']],
  Fgen: [['#2166ac', '#67a9cf', '#d1e5f0'], ['#fddbc7', '#fdae61', '#f46d43', '#d73027', '#a50026', '#67001f']],
  ThetaE: [['#a50026', '#f46d43', '#fee090'], ['#e0f3f8', '#74add1', '#4575b4']],
  // moist PV: purple where the layer is unstable to slantwise motion (negative), blue where it is stable
  MPV: [['#49006a', '#7a0177', '#c51b8a', '#f768a1', '#fcc5c0'], ['#f0f0f0', '#c6dbef', '#6baed6', '#2171b5', '#08306b']],
  Diff: [['#8c510a', '#bf812d', '#dfc27d', '#f6e8c3'], ['#c7eae5', '#80cdc1', '#35978f', '#01665e']],
};
const TYPE_COLORS = {          // order: rain, snow, sleet, freezing rain
  rain: '#2ca25f', snow: '#3182bd', sleet: '#f768a1', zr: '#7a0177',
  'rain+snow': '#41b6c4', 'snow+sleet': '#9e9ac8', 'rain+sleet': '#e7a3c9', 'sleet+zr': '#c51b8a', 'rain+zr': '#e6550d', 'snow+zr': '#5e3c99',
};
// WPC min/max temperature forecast legend (5 degF classes, top = 100 degF and above, bottom = below -40 degF), sampled from the WPC graphics you attached.
// Colors are placed at the class centers (102.5 ... -42.5 degF) and blended between them.
const WPC_TEMP = ['#ff71de', '#ffbee7', '#ffffff', '#d6dbe7', '#bdbede', '#9c9ac6', '#7369ad', '#52288c', '#10007b', '#103c9c', '#0065c6', '#299eff', '#4ac7ff', '#73d7ff', '#adffff',
  '#31cfc6', '#009a94', '#10555a', '#086d29', '#31a252', '#73c373', '#a5d79c', '#d6ffbd', '#ffffb5', '#ffeb9c', '#ffcf73', '#ffae29', '#ff8e39', '#ff4d29', '#e71818'];   // cold to hot
const wpcTemp = (f) => lerpList(WPC_TEMP, (f + 42.5) / 145);
const tempToF = (spec, v) => (spec.unit === '°C' ? v * 1.8 + 32 : v);
const _hexCache = {};
function hex(c) { return _hexCache[c] || (_hexCache[c] = [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)]); }
function lerpList(list, u) {
  u = clamp(u, 0, 1);
  const x = u * (list.length - 1), i = Math.min(list.length - 2, Math.floor(x)), f = x - i, a = hex(list[i]), b = hex(list[i + 1]);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
const pack = (r, g, b, a) => (((a << 24) | (Math.round(b) << 16) | (Math.round(g) << 8) | Math.round(r)) >>> 0);
const css = (c) => { const h = hex(c); return `rgb(${h[0]},${h[1]},${h[2]})`; };

const LUT_N = 1024;
function makeLut(spec, vmin, vmax) {
  const lut = new Uint32Array(LUT_N);
  const name = spec.ramp;
  if (spec.breaks) {
    const br = spec.breaks, list = RAMPS[name] || RAMPS.Blues, lo = br[0], hi = br[br.length - 1];
    for (let i = 0; i < LUT_N; i++) {
      const v = lo + (i / (LUT_N - 1)) * (hi - lo);
      let k = 0;
      while (k + 1 < br.length && v >= br[k + 1]) k++;
      const c = lerpList(list, k / (br.length - 1));
      lut[i] = pack(c[0], c[1], c[2], 255);
    }
    return { lut, vmin: lo, vmax: hi, scale: (LUT_N - 1) / (hi - lo) };
  }
  const isTemp = name === 'Temp';
  const div = !isTemp && spec.center != null ? DIVERGING[name] : null;
  for (let i = 0; i < LUT_N; i++) {
    const v = vmin + (i / (LUT_N - 1)) * (vmax - vmin);
    let c;
    if (isTemp) {
      c = wpcTemp(tempToF(spec, v));
    } else if (div) {
      c = v < spec.center ? lerpList(div[0], (v - vmin) / (spec.center - vmin)) : lerpList(div[1], (v - spec.center) / (vmax - spec.center));
    } else {
      const list = RAMPS[name] || RAMPS.Blues;
      let u = (v - vmin) / (vmax - vmin);
      if (spec.reverse) u = 1 - u;
      if (STEPPED.has(name)) u = (Math.floor(clamp(u, 0, 0.9999) * list.length) + 0.5) / list.length;
      c = STEPPED.has(name) ? hex(list[Math.min(list.length - 1, Math.floor(clamp((v - vmin) / (vmax - vmin), 0, 0.9999) * list.length))]) : lerpList(list, u);
    }
    lut[i] = pack(c[0], c[1], c[2], 255);
  }
  return { lut, vmin, vmax, scale: (LUT_N - 1) / (vmax - vmin) };
}

// ================================================================================== virtual products (built in the browser from stored ones)
const SNOW_BREAKS = [0.1, 1, 2, 3, 4, 6, 8, 12, 18, 24, 30, 36];
const LE_SNOW = { key: 'snow_le', mult: 1 };
const snowBy = (mult) => [{ key: 'snow_le', mult }];
const SNOW_METHODS = [snowBy(12), snowBy(13), snowBy('slr'), snowBy('slr_cobb'), snowBy('slr_kakq'), [{ key: 'asnow', mult: 1 }]];
// contour levels follow the thresholds forecasters were asked to outline in the WPC-HMT Winter Weather Experiment: 1, 4, 8 and 12 in of snow; 0.01, 0.10 and 0.25 in of freezing rain
const SNOW_LINES = [[1, '1"'], [4, '4"'], [8, '8"'], [12, '12"']], ZR_LINES = [[0.01, '0.01'], [0.1, '0.10'], [0.25, '0.25']];
const NOTE_SETTLE = ' None of the ratio methods account for melting or settling of wet snow on warm ground, which the WPC-HMT experiment found inflated early-season totals.';
const mSnow = (key, label, parts, why, after) => ({ key, label, group: 'snowm', after, first: !after, kind: 'precip', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, parts, why: why + NOTE_SETTLE, contours: SNOW_LINES });
const mRatio = (key, label, num, why, after) => ({ key, label, group: 'slr', after, first: !after, kind: 'ratio', unit: ':1', ramp: 'YlGnBu', vmin: 5, vmax: 25, decimals: 1, num, den: [LE_SNOW], why });
const VIRTUAL = [
  { key: 'v_rb', label: 'Bourgouin precipitation type', group: 'ptype', after: 'ptype', kind: 'type', unit: 'type', source: 'rb',
    why: 'Revised Bourgouin (Birk et al. 2021): melting and refreezing energy of the wet-bulb profile plus an ice-nuclei check, run on each model and blended.' },
  { key: 'v_ptrefl', label: 'Reflectivity by precipitation type', group: 'ptype', after: 'v_rb', kind: 'ptrefl', unit: 'dBZ',
    why: 'Simulated composite reflectivity, colored by the most likely type (Revised Bourgouin): the usual radar colors for rain, blues for snow, pinks for sleet, purples for freezing rain. Shade deepens with dBZ. Mimics what a radar mosaic with a type overlay would show; it is model output, not radar.' },
  { key: 'v_snow', label: 'Snowfall (ratio chosen below)', group: 'precip', first: true, chosen: true, kind: 'precip', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES,
    why: 'Liquid that fell as snow times the snow-to-liquid ratio chosen under Precipitation totals, summed over the window. The same snowfall for each method has its own entry under Snowfall by method. Ratios amplify QPF errors, so check QPF too.' + NOTE_SETTLE },
  { key: 'v_frozen', label: 'Frozen precipitation (liquid equivalent)', group: 'precip', after: 'v_snow', kind: 'precip', unit: 'in', ramp: 'Frozen', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2], decimals: 2,
    parts: [{ key: 'snow_le', mult: 1 }, { key: 'sleet_le', mult: 1 }, { key: 'zr_le', mult: 1 }],
    why: 'Water equivalent of everything that fell as snow, sleet or freezing rain. Compare with QPF to see how much of the total is not rain. Cool colors on purpose.' },
  { key: 'v_zr', label: 'Freezing rain (liquid equivalent)', group: 'precip', after: 'v_frozen', kind: 'precip', unit: 'in', ramp: 'Purples', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1], decimals: 2,
    parts: [{ key: 'zr_le', mult: 1 }], contours: ZR_LINES, why: 'Liquid that fell as freezing rain, not ice on the ground: see Freezing rain and ice by period for the flat-ice estimate. About 0.25 in of ice is a damaging ice storm.' },
  { key: 'v_pl', label: 'Sleet (liquid equivalent)', group: 'precip', after: 'v_zr', kind: 'precip', unit: 'in', ramp: 'RdPu', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 1], decimals: 2,
    parts: [{ key: 'sleet_le', mult: 1 }], why: 'Liquid that fell as ice pellets.' },
  // snowfall by method
  mSnow('v_s12', 'Snowfall at 12:1', snowBy(12), 'Liquid that fell as snow times a fixed 12:1.'),
  mSnow('v_s13', 'Snowfall at 13:1', snowBy(13), 'Liquid that fell as snow times a fixed 13:1.', 'v_s12'),
  mSnow('v_skuch', 'Snowfall, Kuchera ratio', snowBy('slr'), 'Hourly Kuchera ratio (warmest temperature from the surface to 500 hPa) times the snow liquid equivalent, summed.', 'v_s13'),
  mSnow('v_scobb', 'Snowfall, Cobb ratio', snowBy('slr_cobb'), 'Hourly Cobb-style ratio (saturated, rising layers weighted by omega and depth) times the snow liquid equivalent, summed. Uses 25 hPa model levels, so it approximates the operational Cobb algorithm.', 'v_skuch'),
  mSnow('v_skakq', 'Snowfall, KAKQ thickness ratio', snowBy('slr_kakq'), 'Hourly ratio from the 850-700 hPa thickness (linear fit from the NWS Wakefield study) times the snow liquid equivalent. Where 850 hPa is below ground the Kuchera ratio is used.', 'v_scobb'),
  mSnow('v_sasnow', 'Snowfall, model ASNOW (lowest-level temperature ratio)', [{ key: 'asnow', mult: 1 }], 'The model\'s own variable-density snowfall (grib ASNOW), differenced to hourly and summed. Its ratio comes from the temperature of the lowest model level only (the LLT method, which started in the HRRR). The WPC-HMT experiment found LLT tends to overforecast when a surface inversion sits under near-freezing air in the snow-growth layer, and in marginal, near-freezing events.', 'v_skakq'),
  { key: 'v_smax', label: 'Snowfall, high end of methods', group: 'snowm', after: 'v_sasnow', kind: 'spread', stat: 'max', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES, methods: SNOW_METHODS,
    why: 'The largest snowfall among 12:1, 13:1, Kuchera, Cobb, KAKQ and ASNOW at each point: a worst-case style scenario for impact messaging. Not a probability. Forecasters in the WPC-HMT experiment found such high-end guidance useful for decision support, with the caution that it can overstate the area of heavy snow.' + NOTE_SETTLE },
  { key: 'v_smin', label: 'Snowfall, low end of methods', group: 'snowm', after: 'v_smax', kind: 'spread', stat: 'min', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES, methods: SNOW_METHODS,
    why: 'The smallest snowfall among the same six methods: the low-end scenario.' },
  { key: 'v_sspread', label: 'Snowfall spread across methods', group: 'snowm', after: 'v_smin', kind: 'spread', unit: 'in', ramp: 'Spread', breaks: [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6], decimals: 1, methods: SNOW_METHODS,
    why: 'Largest minus smallest snowfall among 12:1, 13:1, Kuchera, Cobb, KAKQ and the model\'s own. Big values mark where the ratio assumption matters most. Shown only where at least 0.1 in falls.' },
  // snow-to-liquid ratio over the window (snow-weighted, so it is the ratio of the snow that fell)
  mRatio('v_rkuch', 'Kuchera ratio (window, snow-weighted)', snowBy('slr'), 'Total Kuchera snowfall divided by total snow liquid equivalent in the window: the ratio the snow actually fell with. Blank where under 0.01 in fell as snow.'),
  mRatio('v_rcobb', 'Cobb ratio (window, snow-weighted)', snowBy('slr_cobb'), 'Same for the Cobb-style ratio. Higher where lift and saturation sit in the dendritic growth zone.', 'v_rkuch'),
  mRatio('v_rkakq', 'KAKQ ratio (window, snow-weighted)', snowBy('slr_kakq'), 'Same for the 850-700 hPa thickness relation. Warm thickness gives low ratios, and it bottoms out at 3.', 'v_rcobb'),
  mRatio('v_rmodel', 'Model-implied ratio (ASNOW / snow LE)', [{ key: 'asnow', mult: 1 }], 'The model\'s own ASNOW snowfall divided by the liquid it reports as snow: the lowest-level-temperature ratio in effect. Noisy for light snow because the model rounds its accumulations.', 'v_rkakq'),
  { key: 'v_snowlik', label: 'Snow likelihood index (0-100)', group: 'ptype', first: true, kind: 'snowlik', part: 'score', unit: '', ramp: 'SnowLik', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 rain or mix favored · 25-60 marginal · 60-75 snow likely · 75+ snow likely with good growth support',
    why: 'Where snow is likely falling at the valid time, from several signals at once. Phase: 70% Revised Bourgouin P(snow) plus 30% a 2 m wet-bulb score (30°F or colder counts fully, 36°F or warmer not at all). That phase score is then scaled from 60% to 100% by snow growth support: cloud top colder than -10°C (ice present), saturated dendritic-growth-zone depth up to 3000 ft, DGZ omega down to -10 µb/s, and 850-700 hPa frontogenesis up to 5. Drawn only where the model has precipitation. The weights and cutoffs are judgment calls, not fitted to observations, so read it as where the signals agree and not as a probability.' },
  { key: 'v_snowsup', label: 'Snow growth support index (0-100)', group: 'growth', after: 'dgz_oprh', kind: 'snowlik', part: 'support', unit: '', ramp: 'YlGnBu', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Higher means better odds of efficient, fluffy snow growth',
    why: 'The growth half of the snow likelihood index on its own: how well the column supports efficient snow growth. It averages cloud top colder than -10°C, saturated DGZ depth (3000 ft is full marks), DGZ upward motion (-10 µb/s is full marks) and 850-700 hPa frontogenesis (5 is full marks). Shown where precipitation is falling and the phase score is 25 or more. Same caveat: judgment calls, not fitted.' },
  { key: 'v_lpidx', label: 'Lightning production index (0-100)', group: 'thunder', first: true, kind: 'ltgidx', unit: '', ramp: 'Thunder', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 unlikely · 25-60 some charging ingredients · 60+ ingredients together',
    why: 'Screening index for lightning in any precipitation, built from what the literature says mixed-phase charging needs. Weighted ingredients: charging-layer potential (eps times updraft squared between -10 and -20°C, 22%), upward graupel flux (12%), supercooled cloud water (8%), depth of ice and liquid together (8%), hourly maximum updraft (14%), hourly maximum reflectivity at the -10°C level (14%), elevated CAPE (12%), theta-e falling with height (6%) and a cold cloud top (4%). Ingredients are averaged over those the model provides, then multiplied by a gate that needs an echo at -10°C (10 to 20 dBZ). If the model itself makes lightning (0.1 to 1 on its threat scale) the index is at least 90% of that. Weights and cutoffs are my judgment from published studies. One check against satellite lightning (HRRR, the January 29, 2022 nor\'easter, 19 lightning blocks, all offshore convection, none in snow) gave AUC about 0.9 after I removed a depth gate and cut the cloud-top weight, so those two choices are fitted to that case. It has not been verified on thundersnow. Needs the -10 to -20°C layer to lie between 900 and 500 hPa, so it suits the cool season.' },
  { key: 'v_snsq', label: 'Snow squall parameter (SNSQ)', group: 'squall', first: true, kind: 'snsq', unit: '', ramp: 'Squall', breaks: [0.1, 0.5, 1, 2, 3, 4], decimals: 1, clear_below: 0.1,
    legendNote: 'Under 0.1 unlikely · about 1 a typical squall day · 2+ strong signal. Needs lift (a front or trough) to act on it',
    why: 'The NWS Burlington snow squall parameter (Banacos, Loconto and DeVoir 2014): (0-2 km mean RH - 60%) / 15%, times (4 - theta-e change from the surface to 2 km AGL) / 4, times (0-2 km mean wind / 9 m/s). Moist air, low-level potential instability and strong low-level wind together. Zero where either of the first two terms is negative or the 2 m wet-bulb is above 1°C (33.8°F). In their 36-case study nearly every squall had a value of 0.1 or more, but many non-squall days do too: false alarms ran 40-50% for values under 1, so treat it as where squalls are possible, not where they are. It does not measure lift; check the 925 hPa frontogenesis and the wind gust and visibility products for a boundary. Not drawn where the parameter is under 0.1. Computed here with 3 km HRRR or RRFS fields; the authors note that finer-resolution input gives larger values, so do not compare with NWS Burlington maps value-for-value, and it has not been checked here against observed squalls.' },
  { key: 'v_tsnow', label: 'Thundersnow potential index (0-100)', group: 'thunder', after: 'v_lpidx', kind: 'tsnow', unit: '', ramp: 'Thunder', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 unlikely · 25-60 some charging ingredients · 60+ ingredients together',
    why: 'The lightning production index, drawn only where the model has snow at the surface: Revised Bourgouin P(snow) from 30% to 70% opens the gate. Everything about the ingredients and weights is in the lightning production index description. Most winter storms score under 10 and draw nothing; read it alongside the ingredient maps in the same group.' },
  { key: 'v_blizz', label: 'Blizzard criteria met (model)', group: 'wind', after: 'vis', kind: 'vfield', unit: '%', ramp: 'Purples', vmin: 0, vmax: 100, decimals: 0, clear_below: 1,
    why: 'Visibility at or below a quarter mile with gusts of 35 mph or more in the model. A real blizzard warning needs this to last three hours; this shows one instant.' },
];
// totals over fixed periods ending at the valid time; the Precipitation totals window setting does not apply to these
const PERIODS = [1, 3, 6, 12, 24, 48];
const QPF_BREAKS = [0.01, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 10, 15, 20, 30];
const ICE_BREAKS = [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1];
const ICE_NOTE = ' The ice estimate is an approximation of my own, not the operational NWS FRAM: a surface at 0°C loses heat to the air by convection and evaporation (10 m model wind, model surface pressure, dew point), and the fraction of the freezing rain that can freeze with that heat is turned into flat-surface ice at 0.917 density. It ignores radiation, runoff, the heat the drops carry, and the extra ice that wires and branches collect, and it uses the model 10 m wind, which is stronger than the wind at the surface.';
PERIODS.forEach((h, n) => {
  const pz = n ? 'v_ice' + PERIODS[n - 1] : null;
  VIRTUAL.push({ key: 'v_zi' + h, label: `${h}-hour freezing rain (liquid)`, group: 'zrw', first: !pz, after: pz, kind: 'precip', hrs: h, unit: 'in', ramp: 'Purples', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1], decimals: 2, parts: [{ key: 'zr_le', mult: 1 }], contours: ZR_LINES,
    why: `Liquid that fell as freezing rain over the ${h} hour${h > 1 ? 's' : ''} ending at the valid time. This is water, not ice on the ground; the next product in each pair estimates the ice.` + (h >= 24 ? ' Later hours depend on the run: HRRR reaches 18 h in most cycles and RRFS about 36 h.' : '') });
  VIRTUAL.push({ key: 'v_ice' + h, label: `${h}-hour flat ice accretion (estimate)`, group: 'zrw', after: 'v_zi' + h, kind: 'precip', hrs: h, unit: 'in', ramp: 'Ice', breaks: ICE_BREAKS, decimals: 2, parts: [{ key: 'zr_ice', mult: 1 }], contours: ZR_LINES,
    why: `Estimated flat-surface ice over the ${h} hour${h > 1 ? 's' : ''} ending at the valid time.` + ICE_NOTE + ' About 0.25 in on trees and wires is a damaging ice storm.' });
});
PERIODS.forEach((h, n) => {
  const pq = n ? 'v_q' + PERIODS[n - 1] : null, ps = n ? 'v_sn' + PERIODS[n - 1] : null;
  VIRTUAL.push({ key: 'v_q' + h, label: `${h}-hour total QPF`, group: 'qpfw', first: !pq, after: pq, kind: 'precip', hrs: h, unit: 'in', ramp: 'QPF', breaks: QPF_BREAKS, decimals: 2, parts: [{ key: 'qpf', mult: 1 }],
    why: `Total liquid precipitation (rain plus the water in snow and ice) over the ${h} hour${h > 1 ? 's' : ''} ending at the valid time, colored with the NWS Boston/Taunton total precipitation steps.` + (h >= 24 ? ' Later hours depend on the run: HRRR reaches 18 h in most cycles and RRFS about 36 h.' : '') });
  VIRTUAL.push({ key: 'v_sn' + h, label: `${h}-hour total snowfall`, group: 'snoww', first: !ps, after: ps, chosen: true, kind: 'precip', hrs: h, unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES,
    why: `Snowfall over the ${h} hour${h > 1 ? 's' : ''} ending at the valid time, using the snow-to-liquid ratio chosen under Precipitation totals in Options (the Kuchera ratio by default; 12:1 and 13:1 are there for the Northeast).` + NOTE_SETTLE + (h >= 24 ? ' Later hours depend on the run: HRRR reaches 18 h in most cycles and RRFS about 36 h.' : '') });
});
const CAT_KINDS = new Set(['type', 'cat', 'ptrefl']);          // maps that are not a single number per cell

// ================================================================================== grid and projection
const G = {};
function initGrid(g) {
  Object.assign(G, { nx: g.nx, ny: g.ny, dx: g.dx, R: g.R, x0: g.x0, y0: g.y0, lov: g.lov * Math.PI / 180 });
  const p1 = g.lat1 * Math.PI / 180;
  G.n = Math.sin(p1);
  G.F = Math.cos(p1) * Math.pow(Math.tan(Math.PI / 4 + p1 / 2), G.n) / G.n;
  G.rho0 = G.R * G.F / Math.pow(Math.tan(Math.PI / 4 + p1 / 2), G.n);
  G.N = g.nx * g.ny;
}
function lamFwd(lat, lon) {
  const rho = G.R * G.F / Math.pow(Math.tan(Math.PI / 4 + lat * Math.PI / 360), G.n);
  let d = lon * Math.PI / 180 - G.lov;
  d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  const t = G.n * d;
  return [rho * Math.sin(t), G.rho0 - rho * Math.cos(t)];
}
function lamInv(x, y) {
  const dy = G.rho0 - y, rho = Math.hypot(x, dy), t = Math.atan2(x, dy);
  return [(2 * Math.atan(Math.pow(G.R * G.F / rho, 1 / G.n)) - Math.PI / 2) * 180 / Math.PI, (G.lov + t / G.n) * 180 / Math.PI];
}
function ll2ij(lat, lon) { const p = lamFwd(lat, lon); return [(p[0] - G.x0) / G.dx, (p[1] - G.y0) / G.dx]; }

// ================================================================================== data store
const stackCache = new Map(), frameCache = new Map();
const trim = (m, max) => { while (m.size > max) m.delete(m.keys().next().value); };

async function inflate(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
function productSpec(key) { return S.pby[key]; }

function getStack(model, key) {
  const ck = model + '.' + key;
  if (stackCache.has(ck)) return stackCache.get(ck);
  const pr = (async () => {
    const spec = productSpec(key), mi = S.man.models[model];
    if (!mi) throw new Error('no ' + model);
    const r = await fetch(DATA + ck + '.bin?v=' + encodeURIComponent(S.man.generated));
    if (!r.ok) throw new Error(ck + ' ' + r.status);
    const bytes = await inflate(await r.arrayBuffer());
    const nf = spec.static ? 1 : mi.frames.length, n = G.N, nx = G.nx;
    let raw;
    if (spec.dtype === 'u8') {
      raw = bytes;
      for (let o = 0; o < nf * n; o += nx) for (let x = 1; x < nx; x++) raw[o + x] = (raw[o + x] + raw[o + x - 1]) & 255;
    } else {
      raw = new Uint16Array(nf * n);
      const hi = nf * n;
      for (let i = 0; i < hi; i++) raw[i] = bytes[i] | (bytes[hi + i] << 8);
      for (let o = 0; o < hi; o += nx) for (let x = 1; x < nx; x++) raw[o + x] = (raw[o + x] + raw[o + x - 1]) & 65535;
    }
    return { raw, nf, spec, mx: spec.dtype === 'u8' ? 255 : 65535 };
  })();
  stackCache.set(ck, pr);
  pr.catch(() => stackCache.delete(ck));
  trim(stackCache, 40);
  return pr;
}
function decodeFrame(st, fi) {
  const n = G.N, out = new Float32Array(n), base = (st.nf === 1 ? 0 : fi) * n, { raw, mx, spec } = st, sc = spec.scale, off = spec.offset;
  for (let i = 0; i < n; i++) { const c = raw[base + i]; out[i] = c === mx ? NaN : c * sc + off; }
  return out;
}
async function getFrame(model, key, fi) {
  const ck = model + '.' + key + '.' + fi;
  if (frameCache.has(ck)) return frameCache.get(ck);
  const f = decodeFrame(await getStack(model, key), fi);
  frameCache.set(ck, f);
  trim(frameCache, 90);
  return f;
}
async function cellValue(model, key, fi, idx) {
  const st = await getStack(model, key), c = st.raw[(st.nf === 1 ? 0 : fi) * G.N + idx];
  return c === st.mx ? NaN : c * st.spec.scale + st.spec.offset;
}
const frameAt = (model, ti) => { const m = S.idx[model]; if (!m) return undefined; return m.get(S.times[ti]); };

// ================================================================================== composing fields
function weights() {
  if (S.mode === 'hrrr') return [1, 0];
  if (S.mode === 'rrfs') return [0, 1];
  return [1 - S.w, S.w];
}
function combine(H, R, mode, method, w) {
  if (mode === 'hrrr') return H;
  if (mode === 'rrfs') return R;
  if (mode === 'diff') {
    if (!H || !R) return null;
    const o = new Float32Array(G.N);
    for (let i = 0; i < G.N; i++) o[i] = R[i] - H[i];
    return o;
  }
  if (!H) return R;
  if (!R) return H;
  const o = new Float32Array(G.N);
  if (method === 'max') for (let i = 0; i < G.N; i++) { const a = H[i], b = R[i]; o[i] = a !== a ? b : b !== b ? a : (a > b ? a : b); }
  else if (method === 'min') for (let i = 0; i < G.N; i++) { const a = H[i], b = R[i]; o[i] = a !== a ? b : b !== b ? a : (a < b ? a : b); }
  else { const wh = 1 - w; for (let i = 0; i < G.N; i++) { const a = H[i], b = R[i]; o[i] = a !== a ? b : b !== b ? a : a * wh + b * w; } }
  return o;
}
function windowFrames(model, ti, hrs) {
  const fe = frameAt(model, ti);
  if (fe === undefined) return null;
  const run = hrs == null && S.accum === 'run', n = hrs != null ? hrs : run ? fe : +S.accum;
  const start = Math.max(1, fe - n + 1);
  const out = [];
  for (let f = start; f <= fe; f++) out.push(f);
  return { frames: out, truncated: !run && fe - n + 1 < 1 && fe >= 1 && n > fe, fe };
}
async function accumulate(model, parts, ti, hrs) {
  const win = windowFrames(model, ti, hrs);
  if (!win) return null;
  const out = new Float32Array(G.N);
  for (const f of win.frames) {
    for (const p of parts) {
      const a = await getFrame(model, p.key, f);
      if (typeof p.mult === 'string') {              // a ratio frame by name ('slr', 'slr_cobb', 'slr_kakq'); where it is missing the Kuchera ratio stands in
        const r = await getFrame(model, p.mult, f), k = p.mult === 'slr' ? null : await getFrame(model, 'slr', f);
        for (let i = 0; i < G.N; i++) { const v = a[i]; let rr = r[i]; if (rr !== rr && k) rr = k[i]; if (v === v && rr === rr) out[i] += v * rr; }
      } else {
        const m = p.mult;
        for (let i = 0; i < G.N; i++) { const v = a[i]; if (v === v) out[i] += v * m; }
      }
    }
  }
  out.truncated = win.truncated;
  return out;
}
// ---- snow likelihood: several snow signals folded into one 0-100 index. The weights and thresholds are judgment calls, not fitted to observations.
//   phase  = 0.7 * Revised Bourgouin P(snow) + 0.3 * wet-bulb score (2 m wet-bulb 30 F or colder = 1, 36 F or warmer = 0)
//   support = mean of whichever of these exist: cloud top colder than -10 C (1) to warmer than -6 C (0); saturated DGZ depth 0-3000 ft; DGZ omega 0 to -10 ub/s; 850-700 hPa fgen 0-5
//   index  = 100 * phase * (0.6 + 0.4 * support), only where the model has precipitation
const SNOWLIK_KEYS = ['qpf', 'rb_sn', 'tw2m', 'ctt', 'dgz_sat', 'dgz_om', 'fgen'];
const ramp01 = (x, lo, hi) => clamp((x - lo) / (hi - lo), 0, 1);
function snowLike(rb, tw, ctt, ds, om, fg) {
  if (rb !== rb) return [NaN, NaN, NaN];
  const A = rb / 100, phase = tw === tw ? 0.7 * A + 0.3 * (1 - ramp01(tw, 30, 36)) : A;
  let n = 0, s = 0;
  if (ctt === ctt) { s += 1 - ramp01(ctt, 14, 21); n++; }                // ctt is stored in degF: 14 F = -10 C, 21 F = -6 C
  if (ds === ds) { s += ramp01(ds, 0, 3000); n++; }
  if (om === om) { s += ramp01(-om, 0, 10); n++; }
  if (fg === fg) { s += ramp01(fg, 0, 5); n++; }
  const sup = n ? s / n : 0;
  return [100 * phase * (0.6 + 0.4 * sup), 100 * sup, 100 * phase];
}
// Lightning production index: ingredients of mixed-phase (non-inductive) charging, then the settings that deliver it.  Needed together: ice AND supercooled water in the -10 to -20 C layer
// (Rauber et al. 2014 found graupel, ice and supercooled water together there in winter-cyclone lightning), strong enough lift to keep supplying them, and an echo at the -10 C level
// (radar practice: 30-40 dBZ at -10 C precedes first lightning; snow echoes are weaker).  A judgment-call index: weights and cutoffs are mine, not fitted to lightning observations.
const LTG_KEYS = ['lt_lpi', 'lt_scw', 'lt_gfx', 'lt_depth', 'refmx263', 'mucape', 'dthe', 'maxuvv', 'ctt', 'ltng'];
function ltgIdx(lpi, scw, gfx, depth, refd, cape, dthe, uvv, ctt, lt) {
  // necessary condition, soft: an echo at -10 C.  (A second gate on the depth of ice-and-liquid cloud was tried and removed: it cut real lightning in the one case tested.)
  const gate = refd === refd ? ramp01(refd, 10, 20) : 1;
  let n = 0, s = 0;
  const add = (w, v) => { if (v === v) { s += w * v; n += w; } };
  add(0.22, ramp01(lpi, 0.05, 2));               // eps * w^2 in the charging layer (Yair LPI idea), J/kg
  add(0.12, ramp01(gfx, 0.02, 0.5));             // upward graupel flux (McCaul LFA), g/m2/s
  add(0.08, ramp01(scw, 0.02, 0.2));             // supercooled cloud water, g/m3
  add(0.08, ramp01(depth, 1000, 6000));          // ft of ice and liquid together, -5 to -25 C
  add(0.14, ramp01(uvv, 0.5, 3));                // hourly max updraft, m/s
  add(0.14, ramp01(refd, 15, 35));               // hourly max dBZ at the -10 C level
  add(0.12, ramp01(cape, 0, 100));               // elevated CAPE, J/kg
  add(0.06, ramp01(-dthe, 0, 10));               // theta-e falling with height, K
  add(0.04, ramp01(5 - ctt, 0, 27));             // saturated cloud top (degF): 5 F = -15 C scores 0, -22 F = -30 C scores 1
  if (!n) return NaN;
  const base = gate * s / n, light = lt === lt ? 0.9 * ramp01(lt, 0.1, 1) : 0;
  return 100 * Math.max(base, light);
}
// Snow squall parameter (Banacos, Loconto and DeVoir 2014, NWS Burlington): moisture x low-level potential instability x low-level wind, each term scaled so a typical squall day is about 1.
// rh = 0-2 km mean relative humidity (%), dthe = theta-e at 2 km AGL minus surface theta-e (K), wind = 0-2 km mean wind (mph), tw = 2 m wet-bulb (degF).  Zero if either of the first two
// terms is negative (dry air, or stable low levels), and zero where the 2 m wet-bulb is above 1 C (33.8 F), too warm for snow.
const SNSQ_KEYS = ['sq_rh', 'sq_dthe', 'sq_wind', 'tw2m'];
function snsqValue(rh, dthe, wind, tw) {
  if (rh !== rh || dthe !== dthe || wind !== wind) return NaN;
  if (tw === tw && tw > 33.8) return 0;
  const a = (rh - 60) / 15, b = (4 - dthe) / 4, c = wind / 20.13;     // 9 m/s = 20.13 mph
  return a < 0 || b < 0 ? 0 : a * b * c;
}
// thundersnow: the same index, only where the model has snow at the surface (Revised Bourgouin P(snow) 30% opens the gate, 70% fully)
const TSNOW_KEYS = ['qpf', 'rb_sn'].concat(LTG_KEYS);
function tsLike(rb, ...a) {
  if (rb !== rb) return NaN;
  const g = ramp01(rb, 30, 70);
  return g > 0 ? g * ltgIdx(...a) : 0;
}
const partsOf = (spec) => spec.parts || (spec.chosen ? snowParts() : [{ key: spec.key, mult: 1 }]);
function snowParts() {
  if (S.ratio === 'model') return [{ key: 'asnow', mult: 1 }];
  if (S.ratio === 'kuchera') return snowBy('slr');
  if (S.ratio === 'cobb') return snowBy('slr_cobb');
  if (S.ratio === 'kakq') return snowBy('slr_kakq');
  return snowBy(+S.ratio);
}
async function precipMask(model, fi) {
  const q = await getFrame(model, 'qpf', fi), m = new Uint8Array(G.N), t = S.thr - 1e-6;
  for (let i = 0; i < G.N; i++) m[i] = q[i] >= t ? 1 : 0;
  return m;
}
async function modelField(spec, model, ti) {
  const fi = frameAt(model, ti);
  if (fi === undefined) return null;
  if (spec.kind === 'precip') return accumulate(model, partsOf(spec), ti, spec.hrs);
  if (spec.kind === 'ratio') {
    const [n, d] = [await accumulate(model, spec.num, ti), await accumulate(model, spec.den, ti)], o = new Float32Array(G.N);
    for (let i = 0; i < G.N; i++) o[i] = d[i] >= 0.01 ? n[i] / d[i] : NaN;
    o.truncated = n.truncated;
    return o;
  }
  if (spec.kind === 'spread') {
    const mx = new Float32Array(G.N).fill(-Infinity), mn = new Float32Array(G.N).fill(Infinity), o = new Float32Array(G.N);
    let trunc = false;
    for (const parts of spec.methods) {
      const a = await accumulate(model, parts, ti);
      trunc = trunc || !!a.truncated;
      for (let i = 0; i < G.N; i++) { const v = a[i]; if (v > mx[i]) mx[i] = v; if (v < mn[i]) mn[i] = v; }
    }
    for (let i = 0; i < G.N; i++) o[i] = mx[i] < 0.1 ? NaN : spec.stat === 'max' ? mx[i] : spec.stat === 'min' ? mn[i] : mx[i] - mn[i];
    o.truncated = trunc;
    return o;
  }
  if (spec.kind === 'snowlik') {
    const F = await Promise.all(SNOWLIK_KEYS.map((k) => getFrame(model, k, fi))), o = new Float32Array(G.N), thr = S.thr - 1e-6;
    for (let i = 0; i < G.N; i++) {
      if (!(F[0][i] >= thr)) { o[i] = NaN; continue; }                       // no precipitation, nothing to classify
      const r = snowLike(F[1][i], F[2][i], F[3][i], F[4][i], F[5][i], F[6][i]);
      o[i] = spec.part === 'support' ? (r[2] >= 25 ? r[1] : NaN) : r[0];
    }
    return o;
  }
  if (spec.kind === 'snsq') {
    const F = await Promise.all(SNSQ_KEYS.map((k) => getFrame(model, k, fi))), o = new Float32Array(G.N);
    for (let i = 0; i < G.N; i++) o[i] = snsqValue(F[0][i], F[1][i], F[2][i], F[3][i]);
    return o;
  }
  if (spec.kind === 'tsnow' || spec.kind === 'ltgidx') {
    const keys = spec.kind === 'tsnow' ? TSNOW_KEYS : ['qpf'].concat(LTG_KEYS);
    const F = await Promise.all(keys.map((k) => getFrame(model, k, fi))), o = new Float32Array(G.N), thr = S.thr - 1e-6, snow = spec.kind === 'tsnow';
    for (let i = 0; i < G.N; i++) o[i] = F[0][i] >= thr ? (snow ? tsLike(...F.slice(1).map((f) => f[i])) : ltgIdx(...F.slice(1).map((f) => f[i]))) : NaN;
    return o;
  }
  if (spec.kind === 'vfield') {
    const v = await getFrame(model, 'vis', fi), g = await getFrame(model, 'gust', fi), o = new Float32Array(G.N);
    for (let i = 0; i < G.N; i++) o[i] = (v[i] !== v[i] || g[i] !== g[i]) ? NaN : (v[i] <= 0.25 && g[i] >= 35 ? 100 : 0);
    return o;
  }
  const f = await getFrame(model, spec.key, fi);
  if (spec.mask_precip) {
    const m = await precipMask(model, fi), o = new Float32Array(f);
    for (let i = 0; i < G.N; i++) if (!m[i]) o[i] = NaN;
    return o;
  }
  return f;
}
async function composeType(spec, ti) {
  const w = weights(), P = [new Float32Array(G.N), new Float32Array(G.N), new Float32Array(G.N), new Float32Array(G.N)], den = new Float32Array(G.N), avail = {};
  for (let mi = 0; mi < 2; mi++) {
    const model = MODELS[mi], fi = frameAt(model, ti);
    if (fi === undefined) { avail[model] = false; continue; }
    avail[model] = true;
    const wm = w[mi];
    if (wm <= 0) continue;
    const mask = await precipMask(model, fi);
    if (spec.source === 'rb') {
      const [ra, sn, pl, zr] = await Promise.all(['rb_ra', 'rb_sn', 'rb_pl', 'rb_zr'].map((k) => getFrame(model, k, fi)));
      for (let i = 0; i < G.N; i++) if (mask[i]) { den[i] += wm; P[0][i] += wm * ra[i] / 100; P[1][i] += wm * sn[i] / 100; P[2][i] += wm * pl[i] / 100; P[3][i] += wm * zr[i] / 100; }
    } else {
      const b = await getFrame(model, 'ptype', fi);
      for (let i = 0; i < G.N; i++) {
        const c = b[i] | 0;
        if (mask[i] || c) { den[i] += wm; if (c & 1) P[0][i] += wm; if (c & 2) P[1][i] += wm; if (c & 4) P[2][i] += wm; if (c & 8) P[3][i] += wm; }
      }
    }
  }
  for (let i = 0; i < G.N; i++) { const d = den[i]; if (d > 0) { P[0][i] /= d; P[1][i] /= d; P[2][i] /= d; P[3][i] /= d; } }
  return { kind: 'type', spec, P, avail };
}
const _composeCache = new Map();
async function compose(key, ti, opts = {}) {
  const spec = productSpec(key), mode = opts.mode || S.mode;
  const ck = [key, ti, mode, S.method, S.w, S.accum, S.ratio, S.thr, S.man.generated].join('|');
  if (_composeCache.has(ck)) return _composeCache.get(ck);
  let res;
  if (spec.kind === 'type' || spec.kind === 'cat') {
    res = await composeType(spec, ti);
  } else if (spec.kind === 'ptrefl') {
    const T = await composeType({ source: 'rb' }, ti);
    const [zh, zr] = await Promise.all(MODELS.map((m) => modelField({ key: 'refc' }, m, ti).catch(() => null)));
    res = { kind: 'ptrefl', spec, P: T.P, Z: combine(zh, zr, mode === 'diff' ? 'blend' : mode, S.method, S.w), avail: T.avail };
  } else {
    const [H, R] = await Promise.all(MODELS.map((m) => modelField(spec, m, ti).catch(() => null)));
    const B = combine(H, R, mode, S.method, S.w);
    if (mode === 'diff' && B && H && R && (spec.kind === 'precip' || spec.mask_precip)) for (let i = 0; i < G.N; i++) if (H[i] === 0 && R[i] === 0) B[i] = NaN;   // nothing to compare where both are dry
    res = { kind: 'scalar', spec, H, R, B, avail: { hrrr: frameAt('hrrr', ti) !== undefined, rrfs: frameAt('rrfs', ti) !== undefined } };
  }
  _composeCache.set(ck, res);
  trim(_composeCache, 8);
  return res;
}

// ================================================================================== map layer: raster, contours
let map, wx;
function createWxLayer() {
  const pane = map.getPane('wx');
  const mk = (cls) => { const c = document.createElement('canvas'); c.className = cls; c.style.position = 'absolute'; c.style.pointerEvents = 'none'; pane.appendChild(c); return c; };
  const raster = mk('wx-raster'), lines = mk('wx-lines');
  const L2 = { raster, lines, geom: null };

  L2.reset = function () {
    const size = map.getSize(), pad = 0.2, px = Math.round(size.x * pad), py = Math.round(size.y * pad);
    const cssW = size.x + 2 * px, cssH = size.y + 2 * py;
    let res = 1;
    const maxPx = 1.5e6;
    if (cssW * cssH > maxPx) res = Math.sqrt(maxPx / (cssW * cssH));
    res = Math.max(res, 0.4);
    const W = Math.ceil(cssW * res), H = Math.ceil(cssH * res);
    const tl = map.containerPointToLayerPoint([-px, -py]);
    for (const c of [raster, lines]) {
      c.width = W; c.height = H; c.style.width = cssW + 'px'; c.style.height = cssH + 'px';
      L.DomUtil.setPosition(c, tl);
    }
    const z = map.getZoom(), Sx = 256 * Math.pow(2, z), org = map.getPixelOrigin();
    const colSin = new Float64Array(W), colCos = new Float64Array(W), rowRho = new Float64Array(H);
    for (let cx = 0; cx < W; cx++) {
      const wx_ = org.x + tl.x + (cx + 0.5) / res, lon = wx_ / Sx * 2 * Math.PI - Math.PI;
      let d = lon - G.lov;
      d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
      colSin[cx] = Math.sin(G.n * d); colCos[cx] = Math.cos(G.n * d);
    }
    for (let cy = 0; cy < H; cy++) {
      const wy = org.y + tl.y + (cy + 0.5) / res, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * wy / Sx)));
      rowRho[cy] = G.R * G.F / Math.pow(Math.tan(Math.PI / 4 + lat / 2), G.n);
    }
    L2.geom = { W, H, res, tl, Sx, org, colSin, colCos, rowRho, nodes: null };
  };

  // screen position (canvas pixels) of every grid node, made once per geometry and only when lines are drawn
  L2.nodes = function () {
    const g = L2.geom;
    if (g.nodes) return g.nodes;
    const nx = G.nx, ny = G.ny, X = new Float32Array(G.N), Y = new Float32Array(G.N);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const ll = lamInv(G.x0 + i * G.dx, G.y0 + j * G.dx), lat = ll[0] * Math.PI / 180;
      const wxp = (ll[1] + 180) / 360 * g.Sx, wyp = (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * g.Sx;
      X[j * nx + i] = (wxp - g.org.x - g.tl.x) * g.res; Y[j * nx + i] = (wyp - g.org.y - g.tl.y) * g.res;
    }
    g.nodes = { X, Y };
    return g.nodes;
  };

  L2.clear = function () {
    raster.getContext('2d').clearRect(0, 0, raster.width, raster.height);
    lines.getContext('2d').clearRect(0, 0, lines.width, lines.height);
  };

  L2.paintScalar = function (vals, info, smooth, clo, chi) {
    const g = L2.geom, ctx = raster.getContext('2d'), img = ctx.createImageData(g.W, g.H), buf = new Uint32Array(img.data.buffer);
    const { lut, vmin, scale } = info, nx = G.nx, ny = G.ny, dx = G.dx, x0 = G.x0, y0 = G.y0, rho0 = G.rho0, last = LUT_N - 1;
    const lo = Math.max(clo, vmin - (info.discrete ? 0 : 1e30));
    for (let cy = 0; cy < g.H; cy++) {
      const rho = g.rowRho[cy];
      let o = cy * g.W;
      for (let cx = 0; cx < g.W; cx++, o++) {
        const fi = (rho * g.colSin[cx] - x0) / dx, fj = (rho0 - rho * g.colCos[cx] - y0) / dx;
        if (fi < -0.5 || fj < -0.5 || fi > nx - 0.5 || fj > ny - 0.5) continue;
        let v;
        if (smooth) {
          let i0 = Math.floor(fi), j0 = Math.floor(fj);
          const tx = fi - i0, ty = fj - j0;
          let i1 = i0 + 1, j1 = j0 + 1;
          if (i0 < 0) i0 = 0; if (j0 < 0) j0 = 0; if (i1 > nx - 1) i1 = nx - 1; if (j1 > ny - 1) j1 = ny - 1; if (i0 > nx - 1) i0 = nx - 1; if (j0 > ny - 1) j0 = ny - 1;
          const a = vals[j0 * nx + i0], b = vals[j0 * nx + i1], c = vals[j1 * nx + i0], d = vals[j1 * nx + i1];
          let s = 0, ws = 0, w;
          if (a === a) { w = (1 - tx) * (1 - ty); s += a * w; ws += w; }
          if (b === b) { w = tx * (1 - ty); s += b * w; ws += w; }
          if (c === c) { w = (1 - tx) * ty; s += c * w; ws += w; }
          if (d === d) { w = tx * ty; s += d * w; ws += w; }
          if (ws < 0.5) continue;
          v = s / ws;
        } else {
          let i = (fi + 0.5) | 0, j = (fj + 0.5) | 0;
          if (i > nx - 1) i = nx - 1; if (j > ny - 1) j = ny - 1;
          v = vals[j * nx + i];
          if (v !== v) continue;
        }
        if (v < lo || v > chi) continue;
        let k = ((v - vmin) * scale) | 0;
        if (k < 0) k = 0; else if (k > last) k = last;
        buf[o] = lut[k];
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  L2.paintType = function (P) {
    const g = L2.geom, ctx = raster.getContext('2d'), img = ctx.createImageData(g.W, g.H), buf = new Uint32Array(img.data.buffer);
    const nx = G.nx, ny = G.ny, dx = G.dx, x0 = G.x0, y0 = G.y0, rho0 = G.rho0;
    const names = ['rain', 'snow', 'sleet', 'zr'];
    const col = {}, pairs = {};
    for (let a = 0; a < 4; a++) { col[a] = hex(TYPE_COLORS[names[a]]); }
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) pairs[a * 4 + b] = hex(TYPE_COLORS[names[a] + '+' + names[b]] || TYPE_COLORS[names[b] + '+' + names[a]] || TYPE_COLORS[names[a]]);
    for (let cy = 0; cy < g.H; cy++) {
      const rho = g.rowRho[cy];
      let o = cy * g.W;
      for (let cx = 0; cx < g.W; cx++, o++) {
        const fi = (rho * g.colSin[cx] - x0) / dx, fj = (rho0 - rho * g.colCos[cx] - y0) / dx;
        if (fi < -0.5 || fj < -0.5 || fi > nx - 0.5 || fj > ny - 0.5) continue;
        let i = (fi + 0.5) | 0, j = (fj + 0.5) | 0;
        if (i > nx - 1) i = nx - 1; if (j > ny - 1) j = ny - 1;
        const k = j * nx + i, p0 = P[0][k], p1 = P[1][k], p2 = P[2][k], p3 = P[3][k];
        let a = 0, pa = p0;
        if (p1 > pa) { a = 1; pa = p1; } if (p2 > pa) { a = 2; pa = p2; } if (p3 > pa) { a = 3; pa = p3; }
        if (pa < 0.1) continue;
        let b = -1, pb = 0;
        const pp = [p0, p1, p2, p3];
        for (let c = 0; c < 4; c++) if (c !== a && pp[c] > pb) { pb = pp[c]; b = c; }
        let r, gg, bl;
        if (b >= 0 && pb >= 0.35 && pb >= 0.5 * pa) { const c = pairs[Math.min(a, b) * 4 + Math.max(a, b)]; r = c[0]; gg = c[1]; bl = c[2]; }
        else { const c = col[a]; r = c[0]; gg = c[1]; bl = c[2]; }
        buf[o] = pack(r, gg, bl, Math.round(110 + 145 * clamp(pa, 0, 1)));
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  // reflectivity colored by the most likely type: each pixel takes the nearest cell, picks its type, then the shade for its dBZ
  L2.paintTypeRefl = function (P, Z) {
    const g = L2.geom, ctx = raster.getContext('2d'), img = ctx.createImageData(g.W, g.H), buf = new Uint32Array(img.data.buffer);
    const nx = G.nx, ny = G.ny, dx = G.dx, x0 = G.x0, y0 = G.y0, rho0 = G.rho0;
    const names = ['rain', 'snow', 'sleet', 'zr'];
    const cols = names.map((n) => REFL_BY_TYPE[n].map((c) => hex(c)));
    for (let cy = 0; cy < g.H; cy++) {
      const rho = g.rowRho[cy];
      let o = cy * g.W;
      for (let cx = 0; cx < g.W; cx++, o++) {
        const fi = (rho * g.colSin[cx] - x0) / dx, fj = (rho0 - rho * g.colCos[cx] - y0) / dx;
        if (fi < -0.5 || fj < -0.5 || fi > nx - 0.5 || fj > ny - 0.5) continue;
        let i = (fi + 0.5) | 0, j = (fj + 0.5) | 0;
        if (i > nx - 1) i = nx - 1; if (j > ny - 1) j = ny - 1;
        const k = j * nx + i, z = Z ? Z[k] : NaN;
        if (z !== z || z < REFL_MIN) continue;
        let a = 0, pa = P[0][k];
        for (let c = 1; c < 4; c++) if (P[c][k] > pa) { a = c; pa = P[c][k]; }
        if (pa < 0.1) continue;
        const c = cols[a][Math.min(REFL_N - 1, Math.floor(z) - REFL_MIN)];
        buf[o] = pack(c[0], c[1], c[2], 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  // marching squares on the (lightly smoothed) field; draws straight into the lines canvas
  L2.drawContours = function (field, levels, style) {
    const ctx = lines.getContext('2d'), { X, Y } = L2.nodes(), nx = G.nx, ny = G.ny, g = L2.geom;
    const f = smooth3(field);
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const lv of levels) {
      const level = lv[0], segs = [];
      for (let j = 0; j < ny - 1; j++) {
        for (let i = 0; i < nx - 1; i++) {
          const k = j * nx + i, a = f[k], b = f[k + 1], d = f[k + nx], c = f[k + nx + 1];
          if (a !== a || b !== b || c !== c || d !== d) continue;
          const code = (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (d >= level ? 8 : 0);
          if (code === 0 || code === 15) continue;
          const pt = (n1, n2, v1, v2) => { const t = (level - v1) / (v2 - v1); return [X[n1] + t * (X[n2] - X[n1]), Y[n1] + t * (Y[n2] - Y[n1])]; };
          const bo = () => pt(k, k + 1, a, b), ri = () => pt(k + 1, k + nx + 1, b, c), to = () => pt(k + nx, k + nx + 1, d, c), le = () => pt(k, k + nx, a, d);
          const add = (p, q) => segs.push(p[0], p[1], q[0], q[1]);
          switch (code) {
            case 1: case 14: add(le(), bo()); break;
            case 2: case 13: add(bo(), ri()); break;
            case 3: case 12: add(le(), ri()); break;
            case 4: case 11: add(ri(), to()); break;
            case 6: case 9: add(bo(), to()); break;
            case 7: case 8: add(le(), to()); break;
            case 5: { const hi = (a + b + c + d) / 4 >= level; if (hi) { add(bo(), ri()); add(le(), to()); } else { add(le(), bo()); add(ri(), to()); } break; }
            case 10: { const hi = (a + b + c + d) / 4 >= level; if (hi) { add(le(), bo()); add(ri(), to()); } else { add(bo(), ri()); add(le(), to()); } break; }
          }
        }
      }
      if (!segs.length) continue;
      const lw = (style.width || 2) * g.res;
      ctx.strokeStyle = style.halo || 'rgba(255,255,255,.7)'; ctx.lineWidth = lw + 2 * g.res; ctx.beginPath();
      for (let s = 0; s < segs.length; s += 4) { ctx.moveTo(segs[s], segs[s + 1]); ctx.lineTo(segs[s + 2], segs[s + 3]); }
      ctx.stroke();
      ctx.strokeStyle = style.color; ctx.lineWidth = lw; ctx.beginPath();
      for (let s = 0; s < segs.length; s += 4) { ctx.moveTo(segs[s], segs[s + 1]); ctx.lineTo(segs[s + 2], segs[s + 3]); }
      ctx.stroke();
      // labels: a few well-spaced segment midpoints
      if (style.labels !== false && lv[1]) {
        const taken = [], minD = 230 * g.res, W = g.W, H = g.H;
        ctx.font = `bold ${Math.round(11 * g.res)}px "DejaVu Sans", Arial, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        let placed = 0;
        for (let s = 0; s < segs.length && placed < 12; s += 4) {
          const mx = (segs[s] + segs[s + 2]) / 2, my = (segs[s + 1] + segs[s + 3]) / 2;
          if (mx < 20 * g.res || my < 20 * g.res || mx > W - 20 * g.res || my > H - 20 * g.res) continue;
          if (taken.some((t) => Math.hypot(t[0] - mx, t[1] - my) < minD)) continue;
          taken.push([mx, my]); placed++;
          ctx.lineWidth = 3 * g.res; ctx.strokeStyle = style.halo || 'rgba(255,255,255,.85)'; ctx.strokeText(lv[1], mx, my);
          ctx.fillStyle = style.color; ctx.fillText(lv[1], mx, my);
        }
      }
    }
  };
  return L2;
}
function smooth3(f) {
  const nx = G.nx, ny = G.ny, o = new Float32Array(G.N), w = [1, 2, 1];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let s = 0, ws = 0;
      for (let dj = -1; dj <= 1; dj++) {
        const jj = j + dj; if (jj < 0 || jj >= ny) continue;
        for (let di = -1; di <= 1; di++) {
          const ii = i + di; if (ii < 0 || ii >= nx) continue;
          const v = f[jj * nx + ii]; if (v !== v) continue;
          const wt = w[di + 1] * w[dj + 1]; s += v * wt; ws += wt;
        }
      }
      o[j * nx + i] = ws ? s / ws : NaN;
      if (f[j * nx + i] !== f[j * nx + i]) o[j * nx + i] = NaN;
    }
  }
  return o;
}

// ================================================================================== basemaps
// Two vector looks drawn by basemap.js (no tiles, so nothing to expire) and two optional Esri tile sets that need no key.
const BASES = {
  light: { name: 'Light (vector)', dark: false, vector: true },
  dark: { name: 'Dark (vector)', dark: true, vector: true },
  topo: { name: 'Topographic (Esri tiles)', dark: false, url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles &copy; Esri' },
  imagery: { name: 'Imagery (Esri tiles)', dark: true, url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles &copy; Esri' },
};
const VECTOR_ATTR = '<a href="https://www.naturalearthdata.com/">Natural Earth</a>, US Census Bureau';
let baseLayer = null;
function setBase(key) {
  if (!BASES[key]) key = 'light';
  S.base = key;
  const b = BASES[key];
  if (baseLayer) { map.removeLayer(baseLayer); baseLayer = null; }
  map.attributionControl.removeAttribution(VECTOR_ATTR);
  if (b.vector) map.attributionControl.addAttribution(VECTOR_ATTR);
  else baseLayer = L.tileLayer(b.url, { pane: 'base', attribution: b.attr, maxZoom: 14, maxNativeZoom: 13, detectRetina: false, crossOrigin: true }).addTo(map);
  BM.set({ theme: b.dark ? 'dark' : 'light', vector: !!b.vector });
  $('#selBase').value = key;
  const rl = $('#chkRelief'); if (rl) rl.disabled = !b.vector;
}
// shaded relief from the model's own terrain grid (about 3 km), lit from the north-west; the grid is rotated against north by n * (lon - LoV), about 16 degrees here
function buildShade() {
  if (S.shade || !S.terrain || !G.nx) return;
  const nx = G.nx, ny = G.ny, t = S.terrain, out = new Float32Array(G.N), ex = 7, zen = 45 * Math.PI / 180;
  const az = (315 - 16.5) * Math.PI / 180, azm = Math.PI / 2 - az, cz = Math.cos(zen), sz = Math.sin(zen);
  for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const k = j * nx + i;
    const dzdx = ((t[k + 1] - t[k - 1]) * 0.3048) / (2 * G.dx), dzdy = ((t[k + nx] - t[k - nx]) * 0.3048) / (2 * G.dx);
    const slope = Math.atan(ex * Math.hypot(dzdx, dzdy)), asp = Math.atan2(dzdy, -dzdx);
    out[k] = cz * Math.cos(slope) + sz * Math.sin(slope) * Math.cos(azm - asp) - cz;     // 0 on flat ground, negative in shade, positive facing the light
  }
  S.shade = out;
  BM.setRelief(out, G);
}
let scaleCtl = null;
function setScale(on) {
  S.scale = on;
  if (on && !scaleCtl) scaleCtl = L.control.scale({ metric: false, imperial: true, position: 'bottomright', maxWidth: 110 }).addTo(map);
  else if (!on && scaleCtl) { map.removeControl(scaleCtl); scaleCtl = null; }
}
function setRelief(on) { S.relief = on; if (on) buildShade(); BM.set({ relief: on }); }

// ================================================================================== lines over the map
const LINE_STYLE = {
  t2m: { color: '#d7191c', width: 2.2 }, tw2m: { color: '#e66101', width: 2.2 }, t925: { color: '#b2182b', width: 1.8 }, t850: { color: '#c51b8a', width: 2.2 },
  t700: { color: '#7b3294', width: 1.8 }, thk1000500: { color: '#1f78b4', width: 2.2 }, thk1000850: { color: '#006d2c', width: 2.2 }, thk850700: { color: '#6a51a3', width: 1.8 },
  mslp: { color: '#37474f', width: 1.2 }, fgen: { color: '#a50026', width: 1.5 }, gust: { color: '#bd0026', width: 1.5 }, fzlvl: { color: '#08519c', width: 1.5 },
};
const LINE_KEYS = ['t2m', 'tw2m', 't925', 't850', 't700', 'thk1000500', 'thk1000850', 'thk850700', 'mslp'];

// ================================================================================== rendering
let renderToken = 0;
function setLoading(on) { $('#loading').style.display = on ? 'block' : 'none'; }
function mapDark() { return BASES[S.base].dark; }

function specView(spec, res) {
  // the legend and color scale for this product in the current mode
  const diff = S.mode === 'diff' && !CAT_KINDS.has(spec.kind);
  if (diff) {
    const span = spec.breaks ? spec.breaks[spec.breaks.length - 1] : (spec.vmax - spec.vmin);
    const d = niceNum(span * 0.25, spec.key);
    const s2 = { ramp: 'Diff', center: 0 };
    return { info: makeLut(s2, -d, d), clo: -Infinity, chi: Infinity, vmin: -d, vmax: d, label: 'RRFS − HRRR', diff: true };
  }
  const s = spec, vmin = s.vmin != null ? s.vmin : (s.breaks ? s.breaks[0] : 0), vmax = s.vmax != null ? s.vmax : (s.breaks ? s.breaks[s.breaks.length - 1] : 1);
  const info = makeLut(s, vmin, vmax);
  if (s.breaks) info.discrete = true;
  const clo = s.breaks ? s.breaks[0] : (s.clear_below != null ? s.clear_below : -Infinity), chi = s.clear_above != null ? s.clear_above : Infinity;
  return { info, clo, chi, vmin, vmax, diff: false };
}
function niceNum(x, key) {
  const p = Math.pow(10, Math.floor(Math.log10(x))), f = x / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}
function windowLabel() { return S.accum === 'run' ? 'run total' : S.accum + (S.accum === '1' ? ' h' : ' h total'); }
function productTitle(spec) { return spec.label + (spec.hrs ? '' : spec.kind === 'precip' || spec.kind === 'ratio' || spec.kind === 'spread' ? ` – ${windowLabel()}` : ''); }

async function render() {
  if (!S.man || !S.times.length) return;
  const token = ++renderToken, spec = productSpec(S.product), ti = S.ti;
  setLoading(true);
  try {
    wx.reset();
    wx.clear();
    const res = await compose(S.product, ti);
    if (token !== renderToken) return;
    S.cur = res;
    if (res.kind === 'type') {
      wx.paintType(res.P);
      drawLegend(spec, null, res);
    } else if (res.kind === 'ptrefl') {
      wx.paintTypeRefl(res.P, res.Z);
      drawLegend(spec, null, res);
    } else {
      const sv = specView(spec, res);
      if (res.B) wx.paintScalar(res.B, sv.info, S.smooth, sv.clo, sv.chi);
      drawLegend(spec, sv, res);
      if (S.self && res.B && spec.contours && spec.contours.length && !sv.diff) {
        wx.drawContours(res.B, spec.contours, Object.assign({ color: mapDark() ? '#ffffff' : '#111111', width: 1.6, halo: mapDark() ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.75)' }, LINE_STYLE[spec.key] || {}));
      }
    }
    // overlay lines
    for (const k of Object.keys(S.lines)) {
      if (!S.lines[k] || (S.self && k === S.product && !CAT_KINDS.has(res.kind))) continue;
      const ls = productSpec(k);
      if (!ls || !ls.contours) continue;
      const r2 = await compose(k, ti, { mode: S.mode === 'diff' ? 'blend' : S.mode });
      if (token !== renderToken) return;
      if (r2.B) wx.drawContours(r2.B, ls.contours, Object.assign({ color: '#111', width: 1.6, halo: mapDark() ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.75)' }, LINE_STYLE[k] || {}));
    }
    updateTimeLabel();
    updateAbout(spec);
    refreshReadout();
    if (S.point) drawPoint();
  } catch (e) {
    console.error(e);
    if (token === renderToken) $('#legend').innerHTML = `<div class="lt">Could not load ${spec.label}</div><div class="cov">${String(e.message || e)}</div>`;
  } finally {
    if (token === renderToken) setLoading(false);
  }
}

// ================================================================================== legend, labels, about
function fmtVal(spec, v) {
  if (v == null || v !== v) return '—';
  const d = spec.decimals != null ? spec.decimals : 1;
  return v.toFixed(d) + (spec.unit && spec.unit !== 'type' ? ' ' + spec.unit : '');
}
function tickFmt(spec, v) {
  const d = spec.decimals != null ? spec.decimals : 1;
  const x = Math.abs(v) >= 100 || d === 0 ? Math.round(v) : +v.toFixed(Math.max(0, Math.min(d, 2)));
  return String(x);
}
const T10 = (a, b) => { const r = []; for (let v = a; v <= b; v += 10) r.push(v); return r; };
const LEGEND_TICKS = {
  refc: [10, 20, 30, 40, 50, 60, 70],
  t2m: T10(-20, 70), td2m: T10(-20, 70), tw2m: T10(-20, 70), wchill: T10(-30, 40), ctt: T10(-40, 40),
  tadv925: [-16, -8, 0, 8, 16], tadv850: [-16, -8, 0, 8, 16], tadv_925_850: [-16, -8, 0, 8, 16],
  t925: [-25, -20, -15, -10, -5, 0, 5, 10], t850: [-25, -20, -15, -10, -5, 0, 5, 10], t700: [-30, -25, -20, -15, -10, -5, 0, 5],
};      // products whose legend labels sit at round values rather than evenly spaced fractions
function drawLegend(spec, sv, res) {
  const box = $('#legend');
  const title = `<div class="lt">${productTitle(spec)} <span class="lu">${spec.unit && spec.unit !== 'type' ? '(' + spec.unit + ')' : ''}</span></div>`;
  let body = '';
  if (res.kind === 'type') {
    const items = [['rain', 'Rain'], ['snow', 'Snow'], ['sleet', 'Sleet'], ['zr', 'Freezing rain'], ['rain+snow', 'Rain/snow'], ['snow+sleet', 'Snow/sleet'], ['rain+sleet', 'Rain/sleet'], ['sleet+zr', 'Sleet/frz rain'], ['rain+zr', 'Rain/frz rain'], ['snow+zr', 'Snow/frz rain']];
    body = '<div class="sw">' + items.map((it) => `<span><i style="background:${TYPE_COLORS[it[0]]}"></i>${it[1]}</span>`).join('') + '</div>';
  } else if (res.kind === 'ptrefl') {
    const dz = []; for (let v = 10; v <= 70; v += 2) dz.push(v);            // 31 cells, 10 to 70 dBZ
    const tk = [10, 20, 30, 40, 50, 60, 70].map((v) => `<span style="left:${((v - 10) / 2 + 0.5) / dz.length * 100}%">${v}</span>`).join('');
    body = '<div class="rl">' + [['rain', 'Rain'], ['snow', 'Snow'], ['sleet', 'Sleet'], ['zr', 'Frz rain']].map((t) => `<div class="rr"><b>${t[1]}</b><span class="rbar">` + dz.map((v) => `<i style="background:${REFL_BY_TYPE[t[0]][v - REFL_MIN]}"></i>`).join('') + '</span></div>').join('') +
      `<div class="rr"><b></b><span class="rtk">${tk}</span></div></div>`;
  } else if (sv.info.discrete) {
    const br = spec.breaks, list = RAMPS[spec.ramp] || RAMPS.Blues;
    const sparse = br.length > 12;                 // long ramps (QPF, snowfall) label every other step so the bar fits a phone
    body = `<div class="bk${sparse ? ' dense' : ''}">` + br.map((b, k) => { const c = lerpList(list, k / (br.length - 1)); return `<div><i style="background:rgb(${c.map(Math.round)})"></i>${sparse && (k % 2 || (br.length > 16 && k === br.length - 3)) ? '&nbsp;' : (spec.kind === 'precip' && spec.decimals != null ? b.toFixed(spec.decimals) : b)}</div>`; }).join('') + '</div>';
  } else {
    const cv = document.createElement('canvas'); cv.width = 256; cv.height = 1;
    const cx = cv.getContext('2d'), im = cx.createImageData(256, 1), b32 = new Uint32Array(im.data.buffer);
    for (let i = 0; i < 256; i++) b32[i] = sv.info.lut[Math.round(i / 255 * (LUT_N - 1))];
    cx.putImageData(im, 0, 0);
    const n = 5, ticks = [], fixed = LEGEND_TICKS[spec.key];
    if (fixed) for (const v of fixed) ticks.push(`<span style="left:${(v - sv.vmin) / (sv.vmax - sv.vmin) * 100}%">${v}</span>`);
    else for (let i = 0; i <= n; i++) ticks.push(`<span>${tickFmt(spec, sv.vmin + (sv.vmax - sv.vmin) * i / n)}</span>`);
    body = `<canvas id="lgCanvas" width="256" height="1"></canvas><div class="ticks${fixed ? ' abs' : ''}">${ticks.join('')}</div>`;
    box.innerHTML = title + body + legendNote(spec) + coverageNote(res, spec);
    box.querySelector('#lgCanvas').getContext('2d').putImageData(im, 0, 0);
    return;
  }
  box.innerHTML = title + body + legendNote(spec) + coverageNote(res, spec);
}
const legendNote = (spec) => spec.legendNote ? `<div class="lnote">${spec.legendNote}</div>` : '';
function coverageNote(res, spec) {
  const notes = [];
  if (S.mode === 'diff') notes.push('Positive: RRFS higher than HRRR');
  if ((S.mode === 'diff') && CAT_KINDS.has(res.kind)) notes.push('Difference not defined for type maps; showing the blend');
  const av = res.avail || {};
  if (S.mode === 'blend' || S.mode === 'diff') {
    if (!av.hrrr && av.rrfs) notes.push('HRRR has no data at this time: showing RRFS only');
    if (!av.rrfs && av.hrrr) notes.push('RRFS has no data at this time: showing HRRR only');
  } else if (!av[S.mode]) notes.push(MLABEL[S.mode] + ' has no data at this time');
  if (res.kind === 'scalar' && (spec.kind === 'precip' || spec.kind === 'ratio' || spec.kind === 'spread')) {
    const tr = [];
    for (const m of MODELS) if (res[m === 'hrrr' ? 'H' : 'R'] && res[m === 'hrrr' ? 'H' : 'R'].truncated) tr.push(MLABEL[m]);
    if (tr.length) notes.push(tr.join(' and ') + (tr.length > 1 ? ' have' : ' has') + (spec.hrs ? ` fewer than ${spec.hrs} h of forecast at this time` : ' fewer forecast hours than the window') + ': total covers the hours it has');
  }
  return notes.length ? `<div class="cov">${notes.join('<br>')}</div>` : '';
}
function updateAbout(spec) {
  const kindNote = {
    precip: spec.hrs ? `Sum of the hourly model output for the ${spec.hrs} hours ending at the valid time. The window set under Precipitation totals does not apply to this product.` : 'Totals are the sum of hourly model output over the window set under Precipitation totals.',
    snsq: 'Computed for each model at the valid time from its 0-2 km humidity, theta-e and wind, then blended. Not limited to precipitation, as in the NWS Burlington maps, and hidden below 0.1.',
    ltgidx: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the precipitation cutoff under Options. An uncalibrated screening index: it ranks where lightning is more or less plausible and is not a probability or a flash rate.',
    tsnow: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the precipitation cutoff under Options and the type is snow. An uncalibrated screening index: it ranks where thundersnow is more or less plausible and is not a probability.',
    snowlik: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the precipitation cutoff under Options.',
    type: 'Each model votes with its own precipitation type; the blend weights the votes. Drawn only where a model has precipitation.',
    cat: 'Each model votes with its own precipitation flags; the blend weights the votes. Drawn only where a model has precipitation.',
    ratio: 'Computed over the window set under Precipitation totals, then blended. Blank where less than 0.01 in fell as snow.',
    spread: 'Computed over the window set under Precipitation totals, from each method separately, then blended.',
    ptrefl: 'Reflectivity is blended like any scalar; the type is the blended Revised Bourgouin vote. Drawn at 9 dBZ and above, with the WeatherBELL-style color tables.',
  }[spec.kind] || '';
  $('#about').innerHTML = `<p class="why"><b>${spec.label}</b>${spec.unit && spec.unit !== 'type' ? ' (' + spec.unit + ')' : ''}</p>` +
    (spec.why ? `<p class="why">${spec.why}</p>` : '') + (kindNote ? `<p class="note">${kindNote}</p>` : '');
}

// ================================================================================== time
function buildTimeline() {
  const set = new Set();
  S.idx = { hrrr: null, rrfs: null };
  for (const m of MODELS) {
    const mi = S.man.models[m];
    if (!mi || !mi.frames.length) continue;
    S.idx[m] = new Map();
    mi.frames.forEach((f, i) => { const t = Date.parse(f.valid); S.idx[m].set(t, i); set.add(t); });
  }
  S.times = [...set].sort((a, b) => a - b);
  const r = $('#rngTime');
  r.max = Math.max(0, S.times.length - 1);
}
function pickStartTime() {
  const now = Date.now();
  let k = S.times.findIndex((t) => t >= now - 30 * 60e3);
  if (k < 0) k = S.times.length - 1;
  return Math.max(0, k);
}
function zhour(t) { return String(new Date(t).getUTCHours()).padStart(2, '0') + 'Z'; }
function updateTimeLabel() {
  const t = S.times[S.ti];
  if (t == null) return;
  const d = new Date(t);
  const loc = d.toLocaleString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', timeZoneName: 'short' });
  const fh = (m) => { const mi = S.man.models[m], i = frameAt(m, S.ti); return i === undefined ? '' : `${MLABEL[m]} f${String(mi.frames[i].fh).padStart(2, '0')}`; };
  $('#timelabel').innerHTML = `<b>${loc}</b> (${d.toISOString().slice(5, 10)} ${zhour(t)})<small>${[fh('hrrr'), fh('rrfs')].filter(Boolean).join(' · ')}</small>`;
  $('#rngTime').value = S.ti;
}
function setTime(i, fromUser) {
  S.ti = clamp(i | 0, 0, S.times.length - 1);
  $('#rngTime').value = S.ti;
  if (fromUser) stopPlay();
  render();
  saveHash();
}
let playTimer = null;
function stopPlay() { S.playing = false; clearInterval(playTimer); $('#btnPlay').innerHTML = '&#9654; Play'; $('#btnPlay').classList.remove('on'); }
function startPlay() {
  S.playing = true; $('#btnPlay').innerHTML = '&#10074;&#10074; Pause'; $('#btnPlay').classList.add('on');
  const step = async () => { if (!S.playing) return; await render(); S.ti = (S.ti + 1) % S.times.length; $('#rngTime').value = S.ti; saveHash(); playTimer = setTimeout(step, 450); };
  clearTimeout(playTimer); step();
}

// ================================================================================== hover readout and point forecast
function cellAt(lat, lon) {
  const ij = ll2ij(lat, lon), i = Math.round(ij[0]), j = Math.round(ij[1]);
  if (i < 0 || j < 0 || i >= G.nx || j >= G.ny) return -1;
  return j * G.nx + i;
}
function readoutHTML(lat, lon, idx) {
  const spec = productSpec(S.product), res = S.cur, pos = `${lat.toFixed(2)}°N ${Math.abs(lon).toFixed(2)}°W`;
  let txt = '';
  if (idx >= 0 && res) {
    if (res.kind === 'type' || res.kind === 'ptrefl') {
      const names = ['rain', 'snow', 'sleet', 'frz rain'], P = res.P;
      const parts = names.map((n, k) => [n, P[k][idx]]).filter((p) => p[1] >= 0.05).sort((a, b) => b[1] - a[1]).map((p) => `${p[0]} ${Math.round(p[1] * 100)}%`);
      const zz = res.kind === 'ptrefl' && res.Z && res.Z[idx] === res.Z[idx] ? ` · ${Math.round(res.Z[idx])} dBZ` : '';
      txt = `<b>${spec.label}</b>: ${parts.length ? parts.join(', ') : 'no precipitation'}${zz}`;
    } else {
      const h = res.H ? res.H[idx] : NaN, r = res.R ? res.R[idx] : NaN, b = res.B ? res.B[idx] : NaN;
      if (S.mode === 'diff') txt = `<b>${spec.label}</b>: <span class="c-hrrr">HRRR ${fmtVal(spec, h)}</span> · <span class="c-rrfs">RRFS ${fmtVal(spec, r)}</span> · diff ${fmtVal(spec, b)}`;
      else txt = `<b>${spec.label}</b>: <span class="c-hrrr">HRRR ${fmtVal(spec, h)}</span> · <span class="c-rrfs">RRFS ${fmtVal(spec, r)}</span>` + (S.mode === 'blend' ? ` · blend <b>${fmtVal(spec, b)}</b>` : '');
    }
  } else if (idx < 0) txt = 'Outside the model domain';
  return [txt, pos + (S.terrain && idx >= 0 ? ` · ${Math.round(S.terrain[idx])} ft` : '')];
}
let hoverLL = null;
function refreshReadout() {
  if (!hoverLL) return;
  const r = readoutHTML(hoverLL.lat, hoverLL.lng, cellAt(hoverLL.lat, hoverLL.lng));
  $('#sbRead').innerHTML = r[0]; $('#sbPos').textContent = r[1];
}

const PCOLORS = { hrrr: '#1f78b4', rrfs: '#d95f02', blend: '#111111' };
async function pointSeries(spec, idx) {
  const out = { hrrr: [], rrfs: [] };
  for (const m of MODELS) {
    const mi = S.man.models[m];
    for (let ti = 0; ti < S.times.length; ti++) {
      const fi = frameAt(m, ti);
      if (!mi || fi === undefined) { out[m].push(NaN); continue; }
      out[m].push(fi);
    }
  }
  const val = async (m, fi) => {
    if (spec.kind === 'precip') {
      const parts = partsOf(spec);
      let s = 0;
      for (const p of parts) {
        const v = await cellValue(m, p.key, fi, idx);
        let mult = p.mult;
        if (typeof mult === 'string') { mult = await cellValue(m, mult, fi, idx); if (mult !== mult) mult = await cellValue(m, 'slr', fi, idx); }
        if (v === v && mult === mult) s += v * mult;
      }
      return s;
    }
    if (spec.kind === 'snowlik') {
      const q = await cellValue(m, 'qpf', fi, idx);
      if (!(q >= S.thr - 1e-6)) return 0;
      const g = (k) => cellValue(m, k, fi, idx), r = snowLike(await g('rb_sn'), await g('tw2m'), await g('ctt'), await g('dgz_sat'), await g('dgz_om'), await g('fgen'));
      const v = spec.part === 'support' ? (r[2] >= 25 ? r[1] : 0) : r[0];
      return v !== v ? 0 : v;
    }
    if (spec.kind === 'snsq') {
      const L = await Promise.all(SNSQ_KEYS.map((k) => cellValue(m, k, fi, idx)));
      return snsqValue(...L);
    }
    if (spec.kind === 'tsnow' || spec.kind === 'ltgidx') {
      const q = await cellValue(m, 'qpf', fi, idx);
      if (!(q >= S.thr - 1e-6)) return 0;
      const g = (k) => cellValue(m, k, fi, idx), L = await Promise.all(LTG_KEYS.map(g));
      const r = spec.kind === 'tsnow' ? tsLike(await g('rb_sn'), ...L) : ltgIdx(...L);
      return r !== r ? 0 : r;
    }
    if (spec.kind === 'vfield') { const v = await cellValue(m, 'vis', fi, idx), g = await cellValue(m, 'gust', fi, idx); return v !== v || g !== g ? NaN : (v <= 0.25 && g >= 35 ? 100 : 0); }
    return cellValue(m, spec.key, fi, idx);
  };
  const series = { hrrr: [], rrfs: [], blend: [] };
  for (const m of MODELS) {
    let cum = 0;
    const hourly = [];                                   // [forecast hour, liquid or snow in that hour], for rolling totals
    for (let ti = 0; ti < S.times.length; ti++) {
      const fi = out[m][ti];
      if (fi !== fi) { series[m].push(NaN); continue; }
      let v = await val(m, fi);
      if (spec.kind === 'precip') {
        if (spec.hrs) { if (fi >= 1) hourly.push([fi, v]); v = hourly.reduce((s, h) => (h[0] > fi - spec.hrs && h[0] <= fi ? s + h[1] : s), 0); }
        else { if (fi >= 1) cum += v; v = cum; }
      }
      series[m].push(v);
    }
  }
  const w = weights();
  for (let ti = 0; ti < S.times.length; ti++) {
    const a = series.hrrr[ti], b = series.rrfs[ti];
    series.blend.push(a !== a ? b : b !== b ? a : (S.method === 'max' ? Math.max(a, b) : S.method === 'min' ? Math.min(a, b) : a * w[0] + b * w[1]));
  }
  return series;
}
// ================================================================================== model sounding (Skew-T at the clicked point)
const sndCache = new Map();
function getSounding(model, fh) {
  const ck = model + '.' + fh;
  if (sndCache.has(ck)) return sndCache.get(ck);
  const pr = (async () => {
    const sm = S.man.sounding;
    if (!sm) throw new Error('no sounding data');
    const r = await fetch(DATA + model + '.snd.' + String(fh).padStart(2, '0') + '.bin?v=' + encodeURIComponent(S.man.generated));
    if (!r.ok) throw new Error('sounding ' + r.status);
    const bytes = await inflate(await r.arrayBuffer());
    const n = sm.nx * sm.ny, hi = sm.vars.length * n, raw = new Uint16Array(hi);
    for (let i = 0; i < hi; i++) raw[i] = bytes[i] | (bytes[hi + i] << 8);
    for (let o = 0; o < hi; o += sm.nx) for (let x = 1; x < sm.nx; x++) raw[o + x] = (raw[o + x] + raw[o + x - 1]) & 65535;
    const names = {}; sm.vars.forEach((v, k) => { names[v.n] = k; });
    return { raw, n, names, sm };
  })();
  sndCache.set(ck, pr); pr.catch(() => sndCache.delete(ck)); trim(sndCache, 12);
  return pr;
}
function sndProfile(st, idx) {
  const sm = st.sm, i = idx % G.nx, j = Math.floor(idx / G.nx);
  const cell = Math.min(sm.ny - 1, Math.round(j / sm.step)) * sm.nx + Math.min(sm.nx - 1, Math.round(i / sm.step));
  const v = (nm) => { const k = st.names[nm]; if (k === undefined) return NaN; const c = st.raw[k * st.n + cell]; return c === 65535 ? NaN : st.sm.vars[k].off + c * st.sm.vars[k].sc; };
  const ps = v('ps');
  if (!(ps === ps)) return null;
  const pts = [{ p: ps, t: v('t2'), td: v('d2') }];
  for (const p of sm.levels) { const t = v('t' + p); if (t === t) pts.push({ p, t, td: Math.min(v('d' + p), t) }); }
  const winds = [{ p: ps, u: v('us'), v: v('vs') }];
  for (const p of sm.wind_levels) { const u = v('u' + p); if (u === u) winds.push({ p, u, v: v('v' + p) }); }
  const rb = ['ra', 'sn', 'pl', 'zr'].map((k) => v('rb_' + k) / 100);
  return { pts, winds, ps, rb, qpf: v('qpf') };
}
const esw = (t) => 6.112 * Math.exp(17.67 * t / (t + 243.5));
function wetbulbC(t, td, p) {            // psychrometric equation solved by bisection
  let lo = Math.min(td, t), hi = t;
  const e = esw(td);
  for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (esw(m) - e - 0.00066 * (1 + 0.00115 * m) * p * (t - m) > 0) hi = m; else lo = m; }
  return (lo + hi) / 2;
}
const c2f = (c) => c * 1.8 + 32;
function sndSummary(pr) {
  const pts = pr.pts, cross = [];
  for (let k = 0; k + 1 < pts.length; k++) {
    const a = pts[k], b = pts[k + 1];
    if ((a.t > 0) !== (b.t > 0)) cross.push(Math.exp(Math.log(a.p) + a.t / (a.t - b.t) * (Math.log(b.p) - Math.log(a.p))));
  }
  let mx = null;
  for (let k = 1; k < pts.length; k++) if (pts[k].t > 0 && (!mx || pts[k].t > mx.t)) mx = pts[k];
  const s = pts[0], tw = wetbulbC(s.t, s.td, s.p);
  return `sfc ${Math.round(c2f(s.t))}°F, Td ${Math.round(c2f(s.td))}°F, Tw ${Math.round(c2f(tw))}°F` + (cross.length ? `; 0°C at ${cross.map((p) => Math.round(p)).join(', ')} hPa` : '; no 0°C crossing') +
    (mx && mx !== s ? `; warmest aloft ${c2f(mx.t).toFixed(0)}°F (${mx.t.toFixed(1)}°C) at ${mx.p} hPa` : '');
}
const SND_TYPES = ['rain', 'snow', 'sleet', 'zr'], SND_NAMES = ['Rain', 'Snow', 'Sleet', 'Freezing rain'];
const SND_PAIR = { 'rain+snow': 'Rain/snow', 'snow+sleet': 'Snow/sleet', 'rain+sleet': 'Rain/sleet', 'sleet+zr': 'Sleet/frz rain', 'rain+zr': 'Rain/frz rain', 'snow+zr': 'Snow/frz rain' };
function sndClassify(rb) {         // the same rule the type maps use: the leading type, or a mix when the runner-up is at least 35 % and half the leader
  if (!rb || rb.some((x) => !(x === x))) return null;
  let a = 0; for (let c = 1; c < 4; c++) if (rb[c] > rb[a]) a = c;
  if (rb[a] < 0.1) return null;
  let b = -1; for (let c = 0; c < 4; c++) if (c !== a && (b < 0 || rb[c] > rb[b])) b = c;
  const pct = (x) => Math.round(x * 100);
  if (b >= 0 && rb[b] >= 0.35 && rb[b] >= 0.5 * rb[a]) {
    const key = SND_TYPES[Math.min(a, b)] + '+' + SND_TYPES[Math.max(a, b)];
    return { key, label: SND_PAIR[key], pct: `${pct(rb[Math.min(a, b)])}/${pct(rb[Math.max(a, b)])}%`.replace(/%(?=\/)/, '') };
  }
  return { key: SND_TYPES[a], label: SND_NAMES[a], pct: pct(rb[a]) + '%' };
}
const sndBreak = (rb) => {
  if (!rb) return '';
  const l = SND_NAMES.map((n, k) => [n, rb[k]]).filter((x) => x[1] >= 0.03).sort((p, q) => q[1] - p[1]);
  return l.length < 2 ? '' : l.map((x) => `${x[0].replace('Freezing rain', 'Frz rain')} ${Math.round(x[1] * 100)}`).join(' · ');
};
function windBarb(ctx, x, y, u, v) {
  const kt = Math.hypot(u, v) * 1.94384;
  if (!(kt === kt)) return;
  if (kt < 2.5) { ctx.beginPath(); ctx.arc(x, y, 3, 0, 6.283); ctx.stroke(); return; }
  const sx = -u / Math.hypot(u, v), sy = v / Math.hypot(u, v), L = 22, bx = -sy, by = sx;
  const ex = x + sx * L, ey = y + sy * L;                    // staff end, toward the direction the wind blows from
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(ex, ey);
  let r = Math.round(kt / 5) * 5, pos = 0;
  const at = (d) => [ex - sx * d, ey - sy * d];
  while (r >= 50) { const a = at(pos), b = at(pos + 4); ctx.moveTo(a[0], a[1]); ctx.lineTo(a[0] + bx * 7, a[1] + by * 7); ctx.lineTo(b[0], b[1]); r -= 50; pos += 5; }
  while (r >= 10) { const a = at(pos); ctx.moveTo(a[0], a[1]); ctx.lineTo(a[0] + bx * 7, a[1] + by * 7 - 0); r -= 10; pos += 3; }
  if (r >= 5) { if (pos === 0) pos = 3; const a = at(pos); ctx.moveTo(a[0], a[1]); ctx.lineTo(a[0] + bx * 3.5, a[1] + by * 3.5); }
  ctx.stroke();
}
async function drawSounding() {
  const pt = S.point; if (!pt) return;
  const cv = $('#pointChart'), info = $('#pointInfo');
  $('#point').classList.add('snd');
  $('#pointTitle').textContent = `${pt.lat.toFixed(2)}°N ${Math.abs(pt.lng).toFixed(2)}°W` + (S.terrain ? ` · ${Math.round(S.terrain[pt.idx])} ft` : '');
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const dark = document.body.classList.contains('dark'), fg = dark ? '#e6e6e6' : '#1d1d1d', grid = dark ? '#4a4a4a' : '#d4d4d4';
  const msg = (t) => { ctx.fillStyle = fg; ctx.font = '12px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(t, 10, 10); info.innerHTML = ''; };
  if (!S.man.sounding) { msg('This data set has no soundings yet; they appear after the next build.'); return; }
  const models = (S.mode === 'hrrr' || S.mode === 'rrfs') ? [S.mode] : ['hrrr', 'rrfs'];
  const profs = [];
  for (const m of models) {
    const i = frameAt(m, S.ti);
    if (i === undefined) continue;
    try { const pr = sndProfile(await getSounding(m, S.man.models[m].frames[i].fh), pt.idx); if (pr) profs.push({ m, pr }); } catch (e) { /* model has no sounding at this time */ }
  }
  if (S.point !== pt) return;
  if (!profs.length) { msg('No model sounding at this point and time.'); return; }
  const pbot = 1050, ptop = 500, SK = 45, TX0 = -32, TX1 = 28, L0 = 30, R0 = profs.length > 1 ? 58 : 34, BH = 25, T0 = 10 + profs.length * (BH + 3), B0 = 28, w = W - L0 - R0, h = H - T0 - B0;
  const Y = (p) => T0 + h * (Math.log(p) - Math.log(ptop)) / (Math.log(pbot) - Math.log(ptop));
  const X = (t, p) => L0 + w * ((t + SK * Math.log(pbot / p)) - TX0) / (TX1 - TX0);
  // precipitation type at the surface estimated from this profile (Revised Bourgouin), one banner per model
  profs.forEach((o, k) => {
    const y = 4 + k * (BH + 3), cls = sndClassify(o.pr.rb), dry = !(o.pr.qpf >= S.thr);
    const col = cls ? TYPE_COLORS[cls.key] : '#808080', h3 = hex(col), light = (0.299 * h3[0] + 0.587 * h3[1] + 0.114 * h3[2]) > 170;
    ctx.save();
    ctx.globalAlpha = dry ? 0.45 : 1; ctx.fillStyle = col; ctx.fillRect(2, y, W - 4, BH);
    ctx.restore();
    if (dry) { ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]); ctx.strokeRect(2.5, y + 0.5, W - 5, BH - 1); ctx.setLineDash([]); }
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    ctx.fillStyle = dry ? fg : (light ? '#111' : '#fff');
    const head = `${MLABEL[o.m]}  ` + (cls ? `${cls.label} ${cls.pct}` : 'type unclear');
    ctx.font = (dry ? 'bold 12px' : 'bold 14px') + ' "DejaVu Sans", Arial, sans-serif';
    let txt = head + (dry ? '  (no precip this hour; profile type)' : '');
    ctx.fillText(txt, 8, y + BH / 2 + 1);
    const wHead = ctx.measureText(txt).width, br = sndBreak(o.pr.rb);
    ctx.font = '10px "DejaVu Sans", Arial, sans-serif'; ctx.textAlign = 'right';
    if (br && wHead + ctx.measureText(br).width + 22 < W) ctx.fillText(br, W - 7, y + BH / 2 + 1);
  });
  ctx.save(); ctx.beginPath(); ctx.rect(L0, T0, w, h); ctx.clip();
  // dendritic growth zone, -12 to -18 degC
  ctx.fillStyle = dark ? 'rgba(130,160,255,0.20)' : 'rgba(90,120,230,0.15)';
  ctx.beginPath(); ctx.moveTo(X(-18, pbot), Y(pbot)); ctx.lineTo(X(-12, pbot), Y(pbot)); ctx.lineTo(X(-12, ptop), Y(ptop)); ctx.lineTo(X(-18, ptop), Y(ptop)); ctx.closePath(); ctx.fill();
  // melting and refreezing energy of the first model: wet-bulb curve against 0 C (red = above, melts; blue = below, freezes)
  { const q = profs[0].pr.pts, tw = q.map((z) => wetbulbC(z.t, z.td, z.p));
    for (let k = 0; k + 1 < q.length; k++) {
      ctx.fillStyle = (tw[k] + tw[k + 1]) / 2 > 0 ? 'rgba(230,70,50,0.17)' : 'rgba(50,110,230,0.14)';
      ctx.beginPath(); ctx.moveTo(X(tw[k], q[k].p), Y(q[k].p)); ctx.lineTo(X(tw[k + 1], q[k + 1].p), Y(q[k + 1].p)); ctx.lineTo(X(0, q[k + 1].p), Y(q[k + 1].p)); ctx.lineTo(X(0, q[k].p), Y(q[k].p)); ctx.closePath(); ctx.fill();
    } }
  ctx.lineWidth = 1; ctx.strokeStyle = grid;
  for (let t = -120; t <= 40; t += 10) { ctx.beginPath(); ctx.moveTo(X(t, pbot), Y(pbot)); ctx.lineTo(X(t, ptop), Y(ptop)); ctx.stroke(); }
  for (const p of [1000, 925, 850, 700, 600]) { ctx.beginPath(); ctx.moveTo(L0, Y(p)); ctx.lineTo(L0 + w, Y(p)); ctx.stroke(); }
  ctx.strokeStyle = dark ? '#8fb4ff' : '#2f5fbf'; ctx.lineWidth = 1.6; ctx.setLineDash([5, 3]);
  ctx.beginPath(); ctx.moveTo(X(0, pbot), Y(pbot)); ctx.lineTo(X(0, ptop), Y(ptop)); ctx.stroke(); ctx.setLineDash([]);
  const COL = { t: '#d62728', td: '#2ca02c', tw: dark ? '#4fd1e0' : '#118ab2' };
  const curve = (pts, key, color, dash, lw) => {
    ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.setLineDash(dash); ctx.beginPath();
    pts.forEach((q, k) => { const t = key === 'tw' ? wetbulbC(q.t, q.td, q.p) : q[key], x = X(t, q.p), y = Y(q.p); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.stroke(); ctx.setLineDash([]);
  };
  profs.forEach((o, k) => { const dash = k ? [6, 3] : []; curve(o.pr.pts, 'tw', COL.tw, dash, 1.2); curve(o.pr.pts, 'td', COL.td, dash, 1.8); curve(o.pr.pts, 't', COL.t, dash, 2); });
  ctx.restore();
  ctx.strokeStyle = fg; ctx.lineWidth = 1; ctx.strokeRect(L0, T0, w, h);
  ctx.fillStyle = fg; ctx.font = '10px "DejaVu Sans", Arial, sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const p of [1000, 925, 850, 700, 600, 500]) ctx.fillText(String(p), L0 - 3, Y(p));
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let t = -30; t <= 30; t += 10) { const x = X(t, pbot); if (x > L0 + 4 && x < L0 + w - 4) ctx.fillText(t === 0 ? '0°C' : String(t), x, H - B0 + 4); }
  // wind barbs, one column per model, drawn at the pressure of each wind level
  ctx.lineWidth = 1.2; ctx.textBaseline = 'middle';
  profs.forEach((o, k) => {
    const cx = L0 + w + 14 + k * 26;
    ctx.strokeStyle = fg; ctx.fillStyle = fg; ctx.textAlign = 'center';
    for (const q of o.pr.winds) if (q.u === q.u) windBarb(ctx, cx, Y(q.p), q.u, q.v);
  });
  ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillStyle = fg; ctx.font = '10px "DejaVu Sans", Arial, sans-serif';
  ctx.fillText('hPa', 2, 0);
  const lab = (c, t, x) => { ctx.fillStyle = c; ctx.fillText(t, x, H - 12); };
  lab(COL.t, 'T', L0 + 4); lab(COL.td, 'Td', L0 + 22); lab(COL.tw, 'Tw', L0 + 46); lab(dark ? '#8fb4ff' : '#2f5fbf', '0°C', L0 + 70); lab(fg, 'shade: DGZ', L0 + 98);
  info.innerHTML = profs.map((o, k) => `<div><span class="c-${o.m}"><b>${MLABEL[o.m]}</b></span>${profs.length > 1 ? (k ? ' (dashed)' : ' (solid)') : ''} ${sndSummary(o.pr)}</div>`).join('') +
    `<div class="snote">Model profile at the nearest 12 km point, valid ${new Date(S.times[S.ti]).toLocaleString([], { weekday: 'short', hour: 'numeric' })}. Banner: Revised Bourgouin surface type from this profile (dashed: no model precipitation this hour). Shading: red = wet-bulb above 0°C (melts), blue = below (refreezes). Barbs in knots at sfc, 925, 850, 700, 500 hPa.</div>`;
}
async function drawPoint() {
  const pt = S.point; if (!pt) return;
  const spec = productSpec(S.product), card = $('#point'), cv = $('#pointChart');
  card.style.display = 'block';
  card.classList.toggle('snd', S.pmode === 'snd');
  $('#ptSeries').classList.toggle('on', S.pmode !== 'snd'); $('#ptSnd').classList.toggle('on', S.pmode === 'snd');
  $('#ptSnd').style.display = S.man.sounding ? '' : 'none';
  if (S.pmode === 'snd') return drawSounding();
  $('#pointTitle').textContent = `${pt.lat.toFixed(2)}°N ${Math.abs(pt.lng).toFixed(2)}°W` + (S.terrain ? ` · ${Math.round(S.terrain[pt.idx])} ft` : '');
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const dark = document.body.classList.contains('dark'), fg = dark ? '#e6e6e6' : '#1d1d1d', grid = dark ? '#555' : '#ccc';
  if (CAT_KINDS.has(spec.kind) || spec.kind === 'ratio' || spec.kind === 'spread') {
    ctx.fillStyle = fg; ctx.font = '12px sans-serif'; ctx.fillText('Pick a numeric product to see a time series here.', 10, 24);
    $('#pointInfo').innerHTML = ''; return;
  }
  let series;
  try { series = await pointSeries(spec, pt.idx); } catch (e) { ctx.fillStyle = fg; ctx.fillText('Could not load series', 10, 24); return; }
  if (S.point !== pt) return;
  const all = [...series.hrrr, ...series.rrfs].filter((v) => v === v);
  if (!all.length) { ctx.fillStyle = fg; ctx.fillText('No data at this point', 10, 24); return; }
  let lo = Math.min(...all), hi = Math.max(...all);
  if (spec.center != null) { lo = Math.min(lo, spec.center); hi = Math.max(hi, spec.center); }
  if (spec.kind === 'precip') lo = 0;
  if (spec.kind === 'snowlik' || spec.kind === 'tsnow' || spec.kind === 'ltgidx') { lo = 0; hi = Math.max(hi, 100); }
  if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
  const padv = (hi - lo) * 0.08; hi += padv; if (spec.kind !== 'precip') lo -= padv;
  const L0 = 40, R0 = 8, T0 = 14, B0 = 28, w = W - L0 - R0, h = H - T0 - B0;
  const t0 = S.times[0], t1 = S.times[S.times.length - 1] || t0 + 1;
  const X = (t) => L0 + (t - t0) / (t1 - t0 || 1) * w, Y = (v) => T0 + (1 - (v - lo) / (hi - lo)) * h;
  ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; ctx.fillStyle = fg; ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4, y = Y(v); ctx.beginPath(); ctx.moveTo(L0, y); ctx.lineTo(W - R0, y); ctx.stroke(); ctx.fillText(tickFmt(spec, v), L0 - 4, y); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const step = (t1 - t0) > 30 * HOUR ? 6 : 3;
  for (let t = Math.ceil(t0 / (step * HOUR)) * step * HOUR; t <= t1; t += step * HOUR) { ctx.fillText(String(new Date(t).getHours()).padStart(2, '0'), X(t), H - B0 + 4); ctx.beginPath(); ctx.moveTo(X(t), T0); ctx.lineTo(X(t), T0 + h); ctx.stroke(); }
  if (spec.center != null) { ctx.setLineDash([4, 3]); ctx.strokeStyle = fg; ctx.globalAlpha = 0.55; ctx.beginPath(); ctx.moveTo(L0, Y(spec.center)); ctx.lineTo(W - R0, Y(spec.center)); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1; }
  const line = (arr, color, lw) => {
    ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.beginPath(); let pen = false;
    arr.forEach((v, i) => { if (v !== v) { pen = false; return; } const x = X(S.times[i]), y = Y(v); if (!pen) { ctx.moveTo(x, y); pen = true; } else ctx.lineTo(x, y); });
    ctx.stroke();
  };
  line(series.hrrr, PCOLORS.hrrr, 1.6); line(series.rrfs, PCOLORS.rrfs, 1.6);
  if (S.mode === 'blend') line(series.blend, fg, 2.6);
  ctx.strokeStyle = fg; ctx.lineWidth = 1; ctx.globalAlpha = 0.8; ctx.beginPath(); ctx.moveTo(X(S.times[S.ti]), T0); ctx.lineTo(X(S.times[S.ti]), T0 + h); ctx.stroke(); ctx.globalAlpha = 1;
  ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillStyle = fg;
  ctx.fillText(spec.label + (spec.kind === 'precip' ? (spec.hrs ? ` (rolling ${spec.hrs} h total)` : ' (cumulative)') : '') + (spec.unit ? ' ' + spec.unit : ''), L0 + 4, 1);
  const cur = (a) => { const v = a[S.ti]; return v === v ? fmtVal(spec, v) : '—'; };
  $('#pointInfo').innerHTML = `<span class="c-hrrr"><b>HRRR</b> ${cur(series.hrrr)}</span> &nbsp; <span class="c-rrfs"><b>RRFS</b> ${cur(series.rrfs)}</span>` + (S.mode === 'blend' ? ` &nbsp; <b>Blend</b> ${cur(series.blend)}` : '') + ' &nbsp; <small>hours are local time</small>';
}

// ================================================================================== UI
function buildProductMenu() {
  const sel = $('#selProduct');
  sel.innerHTML = '';
  const items = S.man.products.filter((p) => !p.hidden).map((p) => Object.assign({}, p));
  for (const v of VIRTUAL) {
    if (v.parts && !v.parts.every((q) => S.pby[q.key])) continue;
    if (v.kind === 'snsq' && !SNSQ_KEYS.every((k) => S.pby[k])) continue;
    if ((v.kind === 'tsnow' || v.kind === 'ltgidx') && !TSNOW_KEYS.every((k) => S.pby[k])) continue;          // data from before this product existed: leave it out rather than fail
    const k = items.findIndex((p) => p.key === v.after);
    if (v.first) { const g = items.findIndex((p) => p.group === v.group); items.splice(g < 0 ? 0 : g, 0, v); }
    else if (k >= 0) items.splice(k + 1, 0, v);
    else items.push(v);
  }
  for (const g of S.man.groups) {
    const list = items.filter((p) => p.group === g.key);
    if (!list.length) continue;
    const og = document.createElement('optgroup'); og.label = g.label;
    for (const p of list) { const o = document.createElement('option'); o.value = p.key; o.textContent = p.label + (p.unit && p.unit !== 'type' ? ` (${p.unit})` : ''); og.appendChild(o); }
    sel.appendChild(og);
  }
  sel.value = S.pby[S.product] ? S.product : 't2m';
}
function buildLineList() {
  const box = $('#lineList'); box.innerHTML = '';
  for (const k of LINE_KEYS) {
    const sp = S.pby[k]; if (!sp) continue;
    const id = 'ln_' + k, d = document.createElement('div'); d.className = 'chk';
    const st = LINE_STYLE[k] || {};
    d.innerHTML = `<input type="checkbox" id="${id}" ${S.lines[k] ? 'checked' : ''}><label for="${id}"><span style="display:inline-block;width:16px;height:3px;background:${st.color || '#111'};vertical-align:middle;margin-right:6px"></span>${sp.label}</label>`;
    d.querySelector('input').addEventListener('change', (e) => { S.lines[k] = e.target.checked; render(); saveHash(); });
    box.appendChild(d);
  }
}
function updateRunInfo() {
  const man = S.man, parts = [];
  for (const m of MODELS) {
    const mi = man.models[m];
    if (!mi) continue;
    const c = new Date(mi.cycle);
    parts.push(`${MLABEL[m]} ${String(c.getUTCHours()).padStart(2, '0')}Z ${c.getUTCMonth() + 1}/${c.getUTCDate()}`);
  }
  const age = Math.max(0, Math.round((Date.now() - Date.parse(man.generated)) / 60e3));
  const ageTxt = age < 90 ? `${age} min ago` : `${Math.round(age / 60)} h ago`;
  $('#runinfo').innerHTML = `${parts.join(' &middot; ')}<span class="flag">updated ${ageTxt}</span>`;
}
function setMode(m) {
  S.mode = m;
  document.querySelectorAll('#segMode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  $('#wBox').style.visibility = m === 'blend' ? 'visible' : 'hidden';
  render(); saveHash();
}
function setWeightLabel() { const r = Math.round(S.w * 100); $('#wLabel').textContent = `HRRR ${100 - r} / RRFS ${r}`; }
function setProduct(k) {
  if (!S.pby[k]) k = 't2m';
  S.product = k;
  $('#selProduct').value = k;
  render(); saveHash();
}
function setTheme(t) {
  S.theme = t; document.body.classList.toggle('dark', t === 'dark'); $('#btnTheme').textContent = t === 'dark' ? 'Light' : 'Dark';
  if (t === 'dark' && S.base === 'light') setBase('dark'); else if (t === 'light' && S.base === 'dark') setBase('light');
  try { localStorage.setItem('wxb-theme', t); } catch (e) { /* private mode */ }
  render(); saveHash();
}

// state in the URL hash (written at most twice a second: Safari throttles history updates)
let hashTimer = null;
function saveHash() {
  if (hashTimer) return;
  hashTimer = setTimeout(() => {
    hashTimer = null;
    if (!map) return;
    const c = map.getCenter(), p = new URLSearchParams();
    p.set('p', S.product); p.set('m', S.mode); p.set('w', Math.round(S.w * 100)); p.set('b', S.base); p.set('a', S.accum); p.set('r', S.ratio);
    p.set('o', Math.round(S.opacity * 100)); p.set('ll', `${c.lat.toFixed(3)},${c.lng.toFixed(3)},${map.getZoom()}`);
    const l = Object.keys(S.lines).filter((k) => S.lines[k]); if (l.length) p.set('l', l.join(','));
    if (S.times[S.ti] != null) p.set('t', new Date(S.times[S.ti]).toISOString().slice(0, 13));
    if (S.theme === 'dark') p.set('d', '1');
    p.set('ov', (S.states ? 's' : '') + (S.counties ? 'c' : '') + (S.labels ? 'n' : '') + (S.relief ? 'r' : '') + (S.grat ? 'g' : '') + (S.scale ? 'k' : '') + (S.shore ? '' : 'x') + '-');
    try { history.replaceState(null, '', '#' + p.toString()); } catch (e) { /* ignore */ }
  }, 500);
}
function loadHash() {
  const p = new URLSearchParams(location.hash.replace(/^#/, ''));
  const h = {};
  if (p.get('p')) h.product = p.get('p');
  if (['hrrr', 'rrfs', 'blend', 'diff'].includes(p.get('m'))) h.mode = p.get('m');
  if (p.get('w') != null && p.get('w') !== '') h.w = clamp(+p.get('w') / 100, 0, 1);
  if (p.get('b')) h.base = p.get('b');
  if (p.get('a')) h.accum = p.get('a');
  if (p.get('r') && ['12', '13', 'kuchera', 'cobb', 'kakq', 'model'].includes(p.get('r'))) h.ratio = p.get('r');
  if (p.get('o')) h.opacity = clamp(+p.get('o') / 100, 0.2, 1);
  if (p.get('l')) h.lines = p.get('l').split(',');
  if (p.get('t')) h.t = p.get('t');
  if (p.get('ll')) { const a = p.get('ll').split(',').map(Number); if (a.length === 3 && a.every((x) => isFinite(x))) h.view = a; }
  if (p.get('d')) h.dark = true;
  if (p.get('ov')) h.ov = p.get('ov');
  return h;
}

function toast(msg, action) {
  const t = $('#toast');
  t.innerHTML = msg + (action ? '<button id="toastBtn">' + action.label + '</button>' : '');
  t.style.display = 'block';
  if (action) $('#toastBtn').onclick = action.fn;
  else setTimeout(() => { t.style.display = 'none'; }, 5000);
}
async function pollManifest() {
  try {
    const r = await fetch(DATA + 'manifest.json?_=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const m = await r.json();
    if (m.generated !== S.man.generated) toast('New model data is available.', { label: 'Reload', fn: () => location.reload() });
    else updateRunInfo();
  } catch (e) { /* offline */ }
}

// ================================================================================== startup
function initMap(h) {
  map = L.map('map', { zoomControl: true, zoomSnap: 0.5, zoomDelta: 0.5, wheelPxPerZoomLevel: 90, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false,
    minZoom: 5, maxZoom: 10, preferCanvas: true, attributionControl: true, worldCopyJump: false });
  for (const [n, z] of [['base', 200], ['wx', 250], ['bnd', 300]]) { const p = map.createPane(n); p.style.zIndex = z; if (n !== 'base') p.style.pointerEvents = 'none'; }
  map.attributionControl.setPrefix(false);
  BM.init(map);
  setScale(S.scale);
  const v = h.view || [43.4, -71.0, 7];
  map.setView([v[0], v[1]], v[2]);
  map.setMaxBounds([[36.0, -83.0], [50.5, -60.0]]);
  wx = createWxLayer();
  const redraw = () => { render(); saveHash(); };
  map.on('moveend', redraw);
  map.on('resize', redraw);
  let rq = null;
  map.on('mousemove', (e) => { hoverLL = e.latlng; if (rq) return; rq = requestAnimationFrame(() => { rq = null; refreshReadout(); }); });
  map.on('mouseout', () => { hoverLL = null; });
  map.on('click', (e) => {
    const idx = cellAt(e.latlng.lat, e.latlng.lng);
    hoverLL = e.latlng; refreshReadout();
    if (idx < 0) return;
    S.point = { lat: e.latlng.lat, lng: e.latlng.lng, idx };
    drawPoint();
  });
}

async function boot() {
  const h = loadHash();
  let theme = h.dark ? 'dark' : 'light';
  try { theme = h.dark ? 'dark' : (localStorage.getItem('wxb-theme') || 'light'); } catch (e) { /* ignore */ }
  document.body.classList.toggle('dark', theme === 'dark');
  S.theme = theme; $('#btnTheme').textContent = theme === 'dark' ? 'Light' : 'Dark';
  if (h.mode) S.mode = h.mode; if (h.w != null) S.w = h.w; if (h.accum) S.accum = h.accum; if (h.ratio) S.ratio = h.ratio; if (h.opacity) S.opacity = h.opacity;
  if (h.lines) h.lines.forEach((k) => { S.lines[k] = true; });
  if (h.ov) { const o = h.ov; S.states = o.includes('s'); S.counties = o.includes('c'); S.labels = o.includes('n'); S.relief = o.includes('r'); S.grat = o.includes('g'); S.scale = o.includes('k'); S.shore = !o.includes('x'); }
  if (h.product) S.product = h.product;
  // selects that do not depend on data
  const sb = $('#selBase');
  for (const k of Object.keys(BASES)) { const o = document.createElement('option'); o.value = k; o.textContent = BASES[k].name; sb.appendChild(o); }
  initMap(h);
  S.base = BASES[h.base] ? h.base : (theme === 'dark' ? 'dark' : 'light');
  setBase(S.base);
  BM.set({ states: S.states, counties: S.counties, labels: S.labels, relief: S.relief, grat: S.grat, shore: S.shore });
  BM.load('basemap.json?v=' + window.BUILD);

  let man;
  try {
    const r = await fetch(DATA + 'manifest.json?_=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('manifest ' + r.status);
    man = await r.json();
  } catch (e) {
    $('#nodata').style.display = 'flex'; $('#runinfo').textContent = 'No data'; console.warn(e);
    wire(); return;
  }
  S.man = man;
  initGrid(man.grid);
  S.pby = {};
  for (const p of man.products) S.pby[p.key] = p;
  for (const v of VIRTUAL) S.pby[v.key] = v;
  if (!S.pby[S.product]) S.product = 't2m';
  buildTimeline();
  if (!S.times.length) { $('#nodata').style.display = 'flex'; wire(); return; }
  buildProductMenu(); buildLineList(); updateRunInfo();
  $('#selProduct').value = S.product; $('#rngW').value = Math.round(S.w * 100); setWeightLabel();
  $('#rngOpacity').value = Math.round(S.opacity * 100); $('#selAccum').value = S.accum; $('#selRatio').value = S.ratio;
  document.querySelectorAll('#segMode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode));
  $('#wBox').style.visibility = S.mode === 'blend' ? 'visible' : 'hidden';
  wx.raster.style.opacity = S.opacity;
  for (const [id, v] of [['chkStates', S.states], ['chkCounties', S.counties], ['chkLabels', S.labels], ['chkRelief', S.relief], ['chkGrat', S.grat], ['chkScale', S.scale], ['chkShore', S.shore]]) $('#' + id).checked = v;
  S.ti = pickStartTime();
  if (h.t) { const want = Date.parse(h.t + ':00:00Z'); const k = S.times.findIndex((t) => t === want); if (k >= 0) S.ti = k; }
  wire();
  getStack('hrrr', 'terrain').then((st) => { S.terrain = decodeFrame(st, 0); refreshReadout(); if (S.relief) buildShade(); }).catch(() => getStack('rrfs', 'terrain').then((st) => { S.terrain = decodeFrame(st, 0); }).catch(() => {}));
  await render();
  setInterval(pollManifest, 5 * 60e3);
  setInterval(updateRunInfo, 60e3);
}

let wired = false;
function wire() {
  if (wired) return; wired = true;
  $('#selProduct').addEventListener('change', (e) => setProduct(e.target.value));
  document.querySelectorAll('#segMode button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#rngW').addEventListener('input', (e) => { S.w = +e.target.value / 100; setWeightLabel(); render(); saveHash(); });
  $('#selBase').addEventListener('change', (e) => { setBase(e.target.value); render(); saveHash(); });
  $('#btnTheme').addEventListener('click', () => setTheme(S.theme === 'dark' ? 'light' : 'dark'));
  $('#rngOpacity').addEventListener('input', (e) => { S.opacity = +e.target.value / 100; if (wx) wx.raster.style.opacity = S.opacity; saveHash(); });
  $('#chkSmooth').addEventListener('change', (e) => { S.smooth = e.target.checked; render(); });
  $('#selMethod').addEventListener('change', (e) => { S.method = e.target.value; render(); });
  $('#rngThr').addEventListener('input', (e) => { S.thr = +e.target.value / 1000; $('#thrNote').textContent = `Type maps draw only where a model has at least ${S.thr.toFixed(3)} in/h.`; render(); });
  $('#selAccum').addEventListener('change', (e) => { S.accum = e.target.value; render(); saveHash(); });
  $('#selRatio').addEventListener('change', (e) => { S.ratio = e.target.value; render(); saveHash(); });
  $('#chkSelf').addEventListener('change', (e) => { S.self = e.target.checked; render(); });
  $('#chkStates').addEventListener('change', (e) => { S.states = e.target.checked; BM.set({ states: S.states }); saveHash(); });
  $('#chkCounties').addEventListener('change', (e) => { S.counties = e.target.checked; BM.set({ counties: S.counties }); saveHash(); });
  $('#chkLabels').addEventListener('change', (e) => { S.labels = e.target.checked; BM.set({ labels: S.labels }); saveHash(); });
  $('#chkRelief').addEventListener('change', (e) => { setRelief(e.target.checked); saveHash(); });
  $('#chkShore').addEventListener('change', (e) => { S.shore = e.target.checked; BM.set({ shore: S.shore }); saveHash(); });
  $('#chkGrat').addEventListener('change', (e) => { S.grat = e.target.checked; BM.set({ grat: S.grat }); saveHash(); });
  $('#chkScale').addEventListener('change', (e) => { setScale(e.target.checked); saveHash(); });
  $('#btnPrev').addEventListener('click', () => setTime(S.ti - 1, true));
  $('#btnNext').addEventListener('click', () => setTime(S.ti + 1, true));
  $('#btnPlay').addEventListener('click', () => (S.playing ? stopPlay() : startPlay()));
  $('#rngTime').addEventListener('input', (e) => setTime(+e.target.value, true));
  $('#ptSeries').addEventListener('click', () => { S.pmode = 'series'; drawPoint(); });
  $('#ptSnd').addEventListener('click', () => { S.pmode = 'snd'; drawPoint(); });
  $('#pointClose').addEventListener('click', () => { S.point = null; $('#point').style.display = 'none'; });
  $('#btnOpts').addEventListener('click', () => { const o = $('#panel').classList.toggle('open'); $('#btnOpts').setAttribute('aria-expanded', o); });
  document.addEventListener('keydown', (e) => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    if (e.key === 'ArrowLeft') { setTime(S.ti - 1, true); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setTime(S.ti + 1, true); e.preventDefault(); }
    else if (e.key === ' ' && e.target.tagName !== 'BUTTON') { S.playing ? stopPlay() : startPlay(); e.preventDefault(); }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
// exposed for tests and for poking around in the console
window.WX = { S, compose, ll2ij, lamInv, lamFwd, G, render, setTime, setMode, setProduct, getStack };
})();
