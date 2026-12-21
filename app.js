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
  window.BM = { opt: {}, init() {}, set() {}, load: async () => false, setRelief() {}, redraw() {}, ready: () => false, geo: false };
}

const S = {
  man: null, product: 't2m', mode: 'blend', method: 'mean', w: 0.5, ti: 0, times: [], idx: { hrrr: null, rrfs: null },
  opacity: 0.85, smooth: true, accum: '6', ratio: 'kuchera', thr: 0.003,
  base: 'light', theme: 'light', stations: false, states: true, counties: false, labels: true, relief: false, grat: false, scale: true, shore: true, self: false, lines: {},          // self: the product's own contour lines, off until ticked in Layers
  playing: false, cur: null, view: null, point: null,
  sqLines: {},          // snow squall map: the companion lines that are on (none to begin with)
  cryP: 50, cryMix: false, cryOnly: 0, legendMin: !!(window.matchMedia && matchMedia('(max-width: 760px)').matches),          // snow crystal map: P(snow) needed, snow-sleet mix allowed, isolated class code (0 = all), legend collapsed
  legendHide: false,          // the whole legend minimized to a small "Legend" tab (kept between visits)
  stnMin: !!(window.matchMedia && matchMedia('(max-width: 760px)').matches),          // the station-values key shrunk to a one-line chip (a phone starts that way; the choice is kept between visits)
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
  '#6ecdff', '#69c7ff', '#63c2ff', '#5ebcff', '#59b6ff', '#54b1ff', '#4eabff', '#49a6ff', '#44a0ff', '#3f9aff',
  '#3995ff', '#348fff', '#2885ff', '#1a7aff', '#1a7aff', '#005ef5', '#005ef5', '#0058eb', '#0050e1', '#024bd5',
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
  IceRisk: ['#9ecae1', '#3182bd', '#756bb1', '#b10026'],          // frost / black ice risk: low, moderate, high, extreme
  // snow likelihood index 10 / 25 / 40 / 60 / 75 / 90: pale lavender (marginal) through blue to deep purple (snow, good growth support)
  SnowLik: ['#e4e0f0', '#bcc9e8', '#7fa9dc', '#3b78c4', '#1b4b9b', '#3f0f7a'],
  Spread: ['#ffffcc', '#ffeda0', '#fed976', '#feb24c', '#fd8d3c', '#fc4e2a', '#e31a1c', '#bd0026', '#800026'],
  Reflectivity: REFL_RAIN,
};
// exceedance-probability maps: ColorBrewer YlGnBu (liquid) and BuPu (snow), 9-class sequential, less their near-white first class so that 5% still shows on a light map
RAMPS.ProbQPF = RAMPS.YlGnBu.slice(1);
RAMPS.ProbSnow = RAMPS.BuPu.slice(1);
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
  { key: 'v_rb', label: 'Precipitation type (Bourgouin)', group: 'ptype', after: 'ptype', kind: 'type', unit: 'type', source: 'rb',
    why: 'Revised Bourgouin (Birk et al. 2021): melting and refreezing energy of the wet-bulb profile plus an ice-nuclei check, run on each model and blended.' },
  { key: 'v_ptrefl', label: 'Radar by precipitation type', group: 'ptype', after: 'v_rb', kind: 'ptrefl', unit: 'dBZ',
    why: 'Simulated composite reflectivity, colored by the most likely type (Revised Bourgouin): the usual radar colors for rain, blues for snow, pinks for sleet, purples for freezing rain. Shade deepens with dBZ. Mimics what a radar mosaic with a type overlay would show; it is model output, not radar.' },
  { key: 'v_snow', label: 'Snowfall', group: 'precip', first: true, chosen: true, kind: 'precip', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES,
    why: 'Liquid that fell as snow times the snow-to-liquid ratio chosen in the Snow ratio menu, summed over the Window period. The same snowfall for each method has its own entry under Snowfall by method. Ratios amplify QPF errors, so check QPF too.' + NOTE_SETTLE },
  { key: 'v_frozen', label: 'Frozen precipitation (liquid)', group: 'precip', after: 'v_snow', kind: 'precip', unit: 'in', ramp: 'Frozen', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2], decimals: 2,
    parts: [{ key: 'snow_le', mult: 1 }, { key: 'sleet_le', mult: 1 }, { key: 'zr_le', mult: 1 }],
    why: 'Water equivalent of everything that fell as snow, sleet or freezing rain. Compare with QPF to see how much of the total is not rain. Cool colors on purpose.' },
  { key: 'v_zr', label: 'Freezing rain (liquid)', group: 'precip', after: 'v_frozen', kind: 'precip', unit: 'in', ramp: 'Purples', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1], decimals: 2,
    parts: [{ key: 'zr_le', mult: 1 }], contours: ZR_LINES, why: 'Liquid that fell as freezing rain, not ice on the ground: see Freezing rain and ice by period for the flat-ice estimate. About 0.25 in of ice is a damaging ice storm.' },
  { key: 'v_pl', label: 'Sleet (liquid)', group: 'precip', after: 'v_zr', kind: 'precip', unit: 'in', ramp: 'RdPu', breaks: [0.01, 0.05, 0.1, 0.25, 0.5, 1], decimals: 2,
    parts: [{ key: 'sleet_le', mult: 1 }], why: 'Liquid that fell as ice pellets.' },
  // snowfall by method
  mSnow('v_s12', 'Snowfall at 12:1', snowBy(12), 'Liquid that fell as snow times a fixed 12:1.'),
  mSnow('v_s13', 'Snowfall at 13:1', snowBy(13), 'Liquid that fell as snow times a fixed 13:1.', 'v_s12'),
  mSnow('v_skuch', 'Snowfall, Kuchera ratio', snowBy('slr'), 'Hourly Kuchera ratio (warmest temperature from the surface to 500 hPa) times the snow liquid equivalent, summed.', 'v_s13'),
  mSnow('v_scobb', 'Snowfall, Cobb ratio', snowBy('slr_cobb'), 'Hourly Cobb-style ratio (ice-saturated layers weighted by ascent cubed over the strongest ascent, times depth, as in the published algorithm) times the snow liquid equivalent, summed. In a 2026 study of Northeast storms it had one of the larger errors of ten methods, so treat it as one view, not the best. Uses 25 hPa model levels, so it approximates the operational Cobb algorithm.', 'v_skuch'),
  mSnow('v_skakq', 'Snowfall, KAKQ thickness ratio', snowBy('slr_kakq'), 'Hourly ratio from the 850-700 hPa thickness (linear fit from the NWS Wakefield study) times the snow liquid equivalent. It had the lowest error of ten ratio methods in a 2026 study of Northeast storms, though it tended to underestimate totals over about 20 in. Where 850 hPa is below ground the Kuchera ratio is used.', 'v_scobb'),
  mSnow('v_sasnow', 'Snowfall, model ASNOW', [{ key: 'asnow', mult: 1 }], 'The model\'s own variable-density snowfall (grib ASNOW), differenced to hourly and summed. Its ratio comes from the temperature of the lowest model level only (the LLT method, which started in the HRRR). The WPC-HMT experiment found LLT tends to overforecast when a surface inversion sits under near-freezing air in the snow-growth layer, and in marginal, near-freezing events.', 'v_skakq'),
  { key: 'v_smax', label: 'Snowfall, highest method', group: 'snowm', after: 'v_sasnow', kind: 'spread', stat: 'max', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES, methods: SNOW_METHODS,
    why: 'The largest snowfall among 12:1, 13:1, Kuchera, Cobb, KAKQ and ASNOW at each point: a worst-case style scenario for impact messaging. Not a probability. Forecasters in the WPC-HMT experiment found such high-end guidance useful for decision support, with the caution that it can overstate the area of heavy snow.' + NOTE_SETTLE },
  { key: 'v_smin', label: 'Snowfall, lowest method', group: 'snowm', after: 'v_smax', kind: 'spread', stat: 'min', unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES, methods: SNOW_METHODS,
    why: 'The smallest snowfall among the same six methods: the low-end scenario.' },
  { key: 'v_sspread', label: 'Snowfall method spread', group: 'snowm', after: 'v_smin', kind: 'spread', unit: 'in', ramp: 'Spread', breaks: [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6], decimals: 1, methods: SNOW_METHODS,
    why: 'Largest minus smallest snowfall among 12:1, 13:1, Kuchera, Cobb, KAKQ and the model\'s own. Big values mark where the ratio assumption matters most. Shown only where at least 0.1 in falls.' },
  // snow-to-liquid ratio over the window (snow-weighted, so it is the ratio of the snow that fell)
  mRatio('v_rkuch', 'Kuchera ratio (window)', snowBy('slr'), 'Total Kuchera snowfall divided by total snow liquid equivalent in the window: the ratio the snow actually fell with. Blank where under 0.01 in fell as snow.'),
  mRatio('v_rcobb', 'Cobb ratio (window)', snowBy('slr_cobb'), 'Same for the Cobb-style ratio. Higher where lift and saturation sit in the dendritic growth zone.', 'v_rkuch'),
  mRatio('v_rkakq', 'KAKQ ratio (window)', snowBy('slr_kakq'), 'Same for the 850-700 hPa thickness relation. Warm thickness gives low ratios, and it bottoms out at 3.', 'v_rcobb'),
  mRatio('v_rmodel', 'Model ratio (ASNOW)', [{ key: 'asnow', mult: 1 }], 'The model\'s own ASNOW snowfall divided by the liquid it reports as snow: the lowest-level-temperature ratio in effect. Noisy for light snow because the model rounds its accumulations.', 'v_rkakq'),
  { key: 'v_snowlik', label: 'Snow likelihood index (0-100)', group: 'ptype', first: true, kind: 'snowlik', part: 'score', unit: '', ramp: 'SnowLik', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 rain or mix favored · 25-60 marginal · 60-75 snow likely · 75+ snow likely with good growth support',
    why: 'Where snow is likely falling at the valid time, from several signals at once. Phase: 70% Revised Bourgouin P(snow) plus 30% a 2 m wet-bulb score (30°F or colder counts fully, 36°F or warmer not at all). That phase score is then scaled from 60% to 100% by snow growth support: cloud top colder than -10°C (ice present), saturated dendritic-growth-zone depth up to 3000 ft, DGZ omega down to -10 µb/s, and 850-700 hPa frontogenesis up to 5. Drawn only where the model has precipitation. The weights and cutoffs are judgment calls, not fitted to observations, so read it as where the signals agree and not as a probability.' },
  { key: 'v_snowsup', label: 'Snow growth support index (0-100)', group: 'growth', after: 'dgz_oprh', kind: 'snowlik', part: 'support', unit: '', ramp: 'YlGnBu', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Higher means better odds of efficient, fluffy snow growth',
    why: 'The growth half of the snow likelihood index on its own: how well the column supports efficient snow growth. It averages cloud top colder than -10°C, saturated DGZ depth (3000 ft is full marks), DGZ upward motion (-10 µb/s is full marks) and 850-700 hPa frontogenesis (5 is full marks). Shown where precipitation is falling and the phase score is 25 or more. Same caveat: judgment calls, not fitted.' },
  { key: 'v_crystal', label: 'Dominant Snow Crystal Type', group: 'crystal', first: true, kind: 'crystal', unit: 'type',
    legendNote: 'Habit grown in the cloud, not the flake on the ground: crystals often clump and rime on the way down',
    why: 'Which of twelve crystal shapes the cloud column would grow (or graupel, where the model rimes heavily), from the temperature and ice supersaturation of every layer on the habit diagram (Nakaya; Kobayashi; Magono and Lee; Libbrecht; Bailey and Hallett). Layers are weighted by the excess vapor they hold over ice saturation, their depth and how fast crystals grow at that temperature, which is why a saturated dendritic growth zone (-12 to -18°C) outweighs deeper but slower layers. Plates grow warmer than -4°C and from -8 to -40°C (the Takahashi cloud-tunnel and Bailey and Hallett chamber and field results; the polycrystals of -22 to -40°C are shown as plates), side-branched dendrites in the -12 to -18°C range need air near water saturation, columns and needles grow at -4 to -8°C, and columns, hollow columns and rosettes take over only colder than -40°C. Some laboratory diagrams (Takahashi 1991; Libbrecht) put columns below -22 to -30°C instead; that is contested, and I followed Bailey and Hallett and Hueholt et al. (2022). Drawn only where snow is falling or nearly so: a model has precipitation at or above the minimum precip rate (Display menu) and the Revised Bourgouin P(snow) reaches the level chosen in the Snow chance menu (50% unless changed), or, with the snow or snow/sleet mix choice, snow and sleet make up most of a mix. Rain and freezing rain are left blank. The class boundaries are my reading of the published diagrams and have not been checked against observed crystals; the true dendrite requirement is slightly above water saturation, which a model column cannot show, so high supersaturation here means at or near water saturation; capped columns are a history class and the rarest call; graupel comes from the model graupel field, not the diagram. Aggregation and riming change what lands on the ground.' },
  { key: 'v_lpidx', label: 'Lightning production index (0-100)', group: 'thunder', first: true, kind: 'ltgidx', unit: '', ramp: 'Thunder', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 unlikely · 25-60 some charging ingredients · 60+ ingredients together',
    why: 'Screening index for lightning in any precipitation, built from what the literature says mixed-phase charging needs. Weighted ingredients: charging-layer potential (eps times updraft squared between -10 and -20°C, 22%), upward graupel flux (12%), supercooled cloud water (8%), depth of ice and liquid together (8%), hourly maximum updraft (14%), hourly maximum reflectivity at the -10°C level (14%), elevated CAPE (12%), theta-e falling with height (6%) and a cold cloud top (4%). Ingredients are averaged over those the model provides, then multiplied by a gate that needs an echo at -10°C (10 to 20 dBZ). If the model itself makes lightning (0.1 to 1 on its threat scale) the index is at least 90% of that. Weights and cutoffs are my judgment from published studies. One check against satellite lightning (HRRR, the January 29, 2022 nor\'easter, 19 lightning blocks, all offshore convection, none in snow) gave AUC about 0.9 after I removed a depth gate and cut the cloud-top weight, so those two choices are fitted to that case. It has not been verified on thundersnow. Needs the -10 to -20°C layer to lie between 900 and 500 hPa, so it suits the cool season.' },
  // pressure change over the last 3 hours (hPa), for the isallobar lines on the snow squall map: the rise/fall couplet that marks the leading edge of a squall line
  { key: 'v_dmslp', label: '3 h sea-level pressure change', group: 'sfc', aux: true, kind: 'tchange', src: 'mslp', hrs: 3, unit: 'hPa', ramp: 'Diff', center: 0, vmin: -6, vmax: 6, decimals: 1,
    contours: [[-4, '-4'], [-2, '-2'], [-1, '-1'], [1, '+1'], [2, '+2'], [4, '+4']] },
  { key: 'v_snsq', label: 'Snow squall parameter (SNSQ)', group: 'squall', first: true, kind: 'snsq', unit: '', ramp: 'Squall', breaks: [0.1, 0.5, 1, 2, 3, 4], decimals: 1, clear_below: 0.1,
    legendNote: 'Under 0.1 unlikely · about 1 a typical squall day · 2+ strong signal. Needs lift (a front or trough) to act on it',
    why: 'The NWS Burlington snow squall parameter (Banacos, Loconto and DeVoir 2014): (0-2 km mean RH - 60%) / 15%, times (4 - theta-e change from the surface to 2 km AGL) / 4, times (0-2 km mean wind / 9 m/s). Moist air, low-level potential instability and strong low-level wind together. Zero where either of the first two terms is negative or the 2 m wet-bulb is above 1°C (33.8°F). In their 36-case study nearly every squall had a value of 0.1 or more, but many non-squall days do too: false alarms ran 40-50% for values under 1, so treat it as where squalls are possible, not where they are. It does not measure lift; check the 925 hPa frontogenesis and the wind gust and visibility products for a boundary. Not drawn where the parameter is under 0.1. Computed here with 3 km HRRR or RRFS fields; the authors note that finer-resolution input gives larger values, so do not compare with NWS Burlington maps value-for-value, and it has not been checked here against observed squalls.' },
  { key: 'v_tsnow', label: 'Thundersnow potential index (0-100)', group: 'thunder', after: 'v_lpidx', kind: 'tsnow', unit: '', ramp: 'Thunder', breaks: [10, 25, 40, 60, 75, 90], decimals: 0, mask_precip: true,
    legendNote: 'Under 25 unlikely · 25-60 some charging ingredients · 60+ ingredients together',
    why: 'The lightning production index, drawn only where the model has snow at the surface: Revised Bourgouin P(snow) from 30% to 70% opens the gate. Everything about the ingredients and weights is in the lightning production index description. Most winter storms score under 10 and draw nothing; read it alongside the ingredient maps in the same group.' },
  { key: 'v_blizz', label: 'Blizzard criteria met (model)', group: 'wind', after: 'vis', kind: 'vfield', unit: '%', ramp: 'Purples', vmin: 0, vmax: 100, decimals: 0, clear_below: 1,
    why: 'Visibility at or below a quarter mile with gusts of 35 mph or more in the model. A real blizzard warning needs this to last three hours; this shows one instant.' },
  // the highest gust each cell has had from the start of the run up to the valid time: it only ever rises as you step forward, so the map keeps the peak after the gust itself has passed
  { key: 'v_gustmax', label: 'Max wind gust (run to date)', group: 'wind', after: 'gust', kind: 'runmax', src: 'gust', like: 'gust', unit: 'mph', decimals: 0,
    why: 'The highest wind gust the model has produced at each point from the first forecast hour of the run through the valid time. Step forward and the map only ever grows: a gust that has passed is kept, so the last hour shows the peak of the whole run (it is the "run total" of gusts). Uses the hourly gust field of each model and the same NWS Portland/Gray gust classes as the Wind gust map; the line is at 35 mph. A gust that peaks between two forecast hours is not seen, so the true maximum can be a little higher than this.' },
];
// totals over fixed periods ending at the valid time; the Window menu does not apply to these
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
    why: `Snowfall over the ${h} hour${h > 1 ? 's' : ''} ending at the valid time, using the snow-to-liquid ratio chosen in the Snow ratio menu (the Kuchera ratio by default; 12:1 and 13:1 are there for the Northeast).` + NOTE_SETTLE + (h >= 24 ? ' Later hours depend on the run: HRRR reaches 18 h in most cycles and RRFS about 36 h.' : '') });
});
// ---- exceedance probabilities: the chance that the total over the Window period reaches a threshold, from a small pseudo-ensemble (see probField)
const PROB_QPF = [0.01, 0.1, 0.25, 0.5, 1, 2, 4, 6, 8, 10, 12];
const PROB_SNOW = [0.1, 0.5, 1, 2, 4, 6, 8, 10, 12, 18, 24, 36, 48];
const PROB_BREAKS = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90];
const PROB_NOTE = ' This is not a calibrated forecast: it counts agreement among a handful of model-derived members, so it says how widely the guidance agrees and not how often an event of that size really happens.';
PROB_QPF.forEach((t, n) => VIRTUAL.push({ key: 'v_pq_' + String(t).replace('.', 'p'), label: `Probability of QPF \u2265 ${t} in`, group: 'qpfprob', first: n === 0, after: n ? 'v_pq_' + String(PROB_QPF[n - 1]).replace('.', 'p') : null,
  kind: 'prob', thr: t, members: [[{ key: 'qpf', mult: 1 }]], need: ['qpf'], unit: '%', ramp: 'ProbQPF', breaks: PROB_BREAKS, decimals: 0,
  why: `Chance that the liquid precipitation (QPF) over the Window period reaches ${t} in or more at a grid cell. Each model supplies one member, its own QPF, so each says 0 or 100% and the blend weights decide the rest.` + PROB_NOTE }));
PROB_SNOW.forEach((t, n) => VIRTUAL.push({ key: 'v_ps_' + String(t).replace('.', 'p'), label: `Probability of snowfall \u2265 ${t} in`, group: 'snowprob', first: n === 0, after: n ? 'v_ps_' + String(PROB_SNOW[n - 1]).replace('.', 'p') : null,
  kind: 'prob', thr: t, members: SNOW_METHODS, need: ['snow_le', 'slr'], unit: '%', ramp: 'ProbSnow', breaks: PROB_BREAKS, decimals: 0,
  why: `Chance that snowfall over the Window period reaches ${t} in or more at a grid cell. Each model supplies six members: its snow liquid equivalent times 12:1, 13:1, Kuchera, Cobb, KAKQ and its own ASNOW ratio, so the spread is the ratio uncertainty only; QPF and precipitation type are the same in all six. The Snow ratio menu does not apply.` + PROB_NOTE }));
// ---- minimum, mean and maximum of the same members: QPF has one per model (so these pool HRRR and RRFS), snowfall has six per model (the ratio methods)
const ENS_NOTE = ' Blend mode pools the two models: the minimum is the lower of the two models\' minimums, the maximum the higher of their maximums, and the mean is weighted by the Blend weight. The Blend method menu does not apply. One model alone shows that model\'s own statistic, which for QPF is just its total.';
const ENS_STATS = [['min', 'Minimum', 'Lowest'], ['mean', 'Mean', 'Average'], ['max', 'Maximum', 'Highest']];
ENS_STATS.forEach(([stat, name, what], n) => VIRTUAL.push({ key: 'v_eq_' + stat, label: `QPF, ${name}`, group: 'ensstat', first: n === 0, after: n ? 'v_eq_' + ENS_STATS[n - 1][0] : null, kind: 'ens', stat, members: [[{ key: 'qpf', mult: 1 }]], need: ['qpf'],
  unit: 'in', ramp: 'QPF', breaks: QPF_BREAKS, decimals: 2, why: `${what} liquid precipitation (QPF) over the Window period among the members: one per model, its own total.` + ENS_NOTE }));
ENS_STATS.forEach(([stat, name, what], n) => VIRTUAL.push({ key: 'v_es_' + stat, label: `Snowfall, ${name}`, group: 'ensstat', after: n ? 'v_es_' + ENS_STATS[n - 1][0] : 'v_eq_max', kind: 'ens', stat, members: SNOW_METHODS, need: ['snow_le', 'slr'],
  unit: 'in', ramp: 'Snow', breaks: SNOW_BREAKS, decimals: 1, contours: SNOW_LINES,
  why: `${what} snowfall over the Window period among the members: each model\'s snow liquid equivalent times 12:1, 13:1, Kuchera, Cobb, KAKQ and its own ASNOW ratio. The spread is ratio uncertainty only; QPF and precipitation type are the same in all six.` + ENS_NOTE + NOTE_SETTLE }));
const NEW_GROUPS = [['qpfprob', 'Probability: QPF at or above', 'snoww'], ['snowprob', 'Probability: snowfall at or above', 'qpfprob'], ['ensstat', 'Minimum, mean and maximum: QPF and snowfall', 'snowprob']];          // added to the menu when an older manifest does not list them
const CAT_KINDS = new Set(['type', 'cat', 'ptrefl', 'crystal']);
const TOTAL_KINDS = new Set(['precip', 'ratio', 'spread', 'prob', 'ens', 'runmax']);          // maps built from a sum over the Window period: they carry on after a forecast ends, and the Window menu applies          // maps that are not a single number per cell

// ================================================================================== snow crystal habits
// <crystal-block>
// The twelve habit classes of the temperature / ice-supersaturation diagram plus graupel, in class-code order (code = index + 1, 0 = none). key, label and color repeat products.CRYSTAL_CLASSES and
// test_blender.py checks that the two agree. Colors are the 12 classes of ColorBrewer's qualitative "Paired" scheme (six light/dark pairs), and neutral gray for graupel, which is not a diagram class: plate-like habits take the cool pairs, columnar
// habits the warm ones. The icons are drawn here from a few polygons and lines (iconOps), so the legend and the map share one drawing and nothing is copied from a photo or a chart.
const CRYSTALS = [
  { key: 'hex_plate', label: 'Hexagonal plates', color: '#a6cee3', where: 'Flat six-sided plates. They grow warmer than -4°C and from -8 to -22°C when the air is only a little supersaturated, and are the plate-like form that persists to -40°C in cold, not very moist air.' },
  { key: 'sector_plate', label: 'Sectored plates', color: '#1f78b4', where: 'Plates divided into six ridged sectors. -8 to -22°C with moderate supersaturation (about 40-60% of the way from ice to water saturation); also stands in for the plate-like polycrystals of -22 to -40°C.' },
  { key: 'stellar_plate', label: 'Stellar plates', color: '#b2df8a', where: 'Plates with six broad, branching arms. -8 to -22°C with high supersaturation (60-80% of the way to water saturation); outside the dendritic growth zone this is as elaborate as a crystal gets.' },
  { key: 'simple_star', label: 'Simple stars', color: '#33a02c', where: 'Thin six-armed stars without side branches. Warm, 0 to -4°C, with moderate supersaturation.' },
  { key: 'stellar_dendrite', label: 'Stellar dendrites', color: '#cab2d6', where: 'Six arms with side branches: the big, fluffy snowflake. Needs the branching range of -12 to -18°C and air at least 80% of the way to water saturation; also possible at 0 to -4°C in very moist air.' },
  { key: 'fern_dendrite', label: 'Fernlike stellar dendrites', color: '#6a3d9a', where: 'The most elaborate form, densely branched like a fern. Best developed near -14°C (-13.5 to -15°C) with the air at or very close to water saturation (cloud droplets present).' },
  { key: 'simple_prism', label: 'Simple prisms', color: '#fdbf6f', where: 'Short, stubby six-sided columns. -4 to -8°C with low supersaturation.' },
  { key: 'solid_column', label: 'Solid columns', color: '#ff7f00', where: 'Longer solid columns. -4 to -8°C with moderate supersaturation, and colder than -40°C in moderately moist air.' },
  { key: 'hollow_column', label: 'Hollow columns', color: '#fb9a99', where: 'Columns with a hollow end. -6 to -8°C in moist air, and colder than -40°C in very moist air.' },
  { key: 'needle', label: 'Needle clusters', color: '#e31a1c', where: 'Thin needles, often in bundles. -4 to -6°C in air near water saturation, typically a shallow, low, cold cloud.' },
  { key: 'capped_column', label: 'Capped columns', color: '#ffff99', where: 'Columns with a plate on each end. This is a history class, not a spot on the diagram: a column that grew at -4 to -8°C and met the plate-growth range of -8 to -22°C (or the reverse), with neither history clearly winning.' },
  { key: 'bullet_rosette', label: 'Bullet rosettes', color: '#b15928', where: 'Several tapered columns joined at a point. Colder than -40°C in air close to water saturation: common in cirrus, rare in the snow that reaches New England.' },
  { key: 'graupel', label: 'Graupel (heavily rimed)', color: '#6b6b6b', where: 'Soft, rounded pellets of ice crystals coated with frozen cloud droplets (Magono and Lee: graupel-like snow). Not a place on the habit diagram: called where the model itself carries graupel, at least 30% of its graupel plus snow in the column. Needs supercooled cloud water, so it favors lake-effect and convective snow; lightly rimed crystals keep their habit class.' },
];
const CRY_IDX = {};
CRYSTALS.forEach((c, i) => { CRY_IDX[c.key] = i + 1; });

const _mix = (c, to, t) => {
  const a = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)), b = [1, 3, 5].map((i) => parseInt(to.slice(i, i + 2), 16));
  return '#' + a.map((v, k) => Math.round(v + (b[k] - v) * t).toString(16).padStart(2, '0')).join('');
};
const _pol = (r, deg, cx, cy) => [cx + r * Math.cos(deg * Math.PI / 180), cy + r * Math.sin(deg * Math.PI / 180)];
const _at = (deg, pts, cx, cy) => {      // place shape-local points (x along the axis) at (cx, cy), turned by deg
  const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180);
  return pts.map((q) => [cx + q[0] * c - q[1] * s, cy + q[0] * s + q[1] * c]);
};
const _hex = (cx, cy, r, ry) => Array.from({ length: 6 }, (_, k) => [cx + r * Math.cos(k * Math.PI / 3), cy + (ry == null ? r : ry) * Math.sin(k * Math.PI / 3)]);
// ---- icon drawing. Original line-and-tone illustrations built from geometry: crystals are drawn as faceted solids lit from the upper left (hairline outline, three or four
// tones of the class color) in the manner of a textbook figure; nothing is traced from a published image.
const _rad = (d) => d * Math.PI / 180;
const _hexr = (cx, cy, r, rot) => Array.from({ length: 6 }, (_, k) => _pol(r, rot + 60 * k, cx, cy));
const _LIGHT = [-0.5, -0.68, 0.54];                    // toward the light: upper left, and toward the viewer
// tone of a face from its outward normal (screen x, y, and toward the viewer z)
function _tone(nx, ny, nz) {
  const d = nx * _LIGHT[0] + ny * _LIGHT[1] + nz * _LIGHT[2];
  return d > 0.5 ? 'light' : d > 0.12 ? 'mid' : d > -0.3 ? 'base' : 'dark';
}
const _tone2 = (deg) => _tone(Math.cos(_rad(deg)) * 0.83, Math.sin(_rad(deg)) * 0.83, 0.55);   // a face leaning toward the viewer, normal heading deg on the screen
const POLY = (p, f, w, a) => ({ t: 'poly', p, f, w: w == null ? 0.8 : w, a: a == null ? 1 : a });      // filled polygon: tone f ('base', 'mid', 'light', 'dark'), hairline outline width w (0 = none), fill opacity a
const LINES = (s, w, c, a) => ({ t: 'lines', s, w, c: c || 'edge', a: a == null ? 1 : a });            // a batch of segments [x1, y1, x2, y2] in one stroke
// a closed star outline from a half profile [[radius, half-width], ...] running outward along one arm (the last point is the tip), repeated six times
function _star(profile, rot) {
  const pts = [];
  for (let k = 0; k < 6; k++) {
    const a = rot + 60 * k, P = (r, w) => _at(a, [[r, w]], 24, 24)[0];
    for (const [r, w] of profile) pts.push(P(r, -w));
    for (let i = profile.length - 2; i >= 0; i--) pts.push(P(profile[i][0], profile[i][1]));
  }
  return pts;
}
// side-branched dendrite: six arms; rows = [radius, branch length]; twigs = a second order branch on each branch (the fernlike form)
function _dendrite(rows, wMain, wBranch, wTwig, twigs) {
  const m1 = [], m2 = [], br = [], tw = [], R = 22.2;
  for (let k = 0; k < 6; k++) {
    const a = -90 + 60 * k, u = [Math.cos(_rad(a)), Math.sin(_rad(a))], at = (r) => [24 + u[0] * r, 24 + u[1] * r];
    m1.push(at(3.5).concat(at(R * 0.5))); m2.push(at(R * 0.5).concat(at(R)));
    for (const [r, L] of rows) for (const sg of [1, -1]) {
      const d = [Math.cos(_rad(a + sg * 60)), Math.sin(_rad(a + sg * 60))], p0 = at(r), p1 = [p0[0] + d[0] * L, p0[1] + d[1] * L];
      br.push(p0.concat(p1));
      if (twigs) { const q = [p0[0] + d[0] * L * 0.5, p0[1] + d[1] * L * 0.5], T = L * 0.5; tw.push(q.concat([q[0] + u[0] * T, q[1] + u[1] * T])); }
    }
  }
  const env = _star([[3, 3.6], [9, 6.4], [15, 6.2], [20, 2.6], [R, 0]], -90);
  return [POLY(env, 'light', 0, 0.2), LINES(tw, wTwig, 'ink'), LINES(br, wBranch, 'ink'), LINES(m1, wMain, 'ink'), LINES(m2, wMain * 0.8, 'ink'), POLY(_hexr(24, 24, 3.6, -90), 'light', 0.6)];
}
// a stack of hexagonal prisms along one axis, seen at a slant: parts = [{x0, x1, R, pit}] ordered far to near; the end at x0 is the one facing the viewer.
// yaw turns the axis toward the viewer, roll turns the hexagon about the axis, ang turns the picture on the page.  A pit makes a hollow end.
function _solid(parts, yaw, roll, ang, cx, cy) {
  const cp = Math.cos(_rad(yaw)), sp = Math.sin(_rad(yaw)), ca = Math.cos(_rad(ang)), sa = Math.sin(_rad(ang)), out = [];
  const P = (x, y, z) => { const X = x * cp + z * sp; return [cx + X * ca - y * sa, cy + X * sa + y * ca]; };
  const nrm = (n) => { const X = n[0] * cp + n[2] * sp, Z = -n[0] * sp + n[2] * cp; return [X * ca - n[1] * sa, X * sa + n[1] * ca, Z]; };   // outward normal, in screen axes
  for (const p of parts) {
    const ph = (k) => _rad(roll + 60 * k), V = (x, k, R) => P(x, R * Math.cos(ph(k)), R * Math.sin(ph(k)));
    for (let k = 0; k < 6; k++) {
      const m = ph(k) + _rad(30), n = nrm([0, Math.cos(m), Math.sin(m)]);
      if (n[2] <= 0.03) continue;
      out.push(POLY([V(p.x0, k, p.R), V(p.x0, k + 1, p.R), V(p.x1, k + 1, p.R), V(p.x1, k, p.R)], _tone(n[0], n[1], n[2])));
    }
    const nc = nrm([-1, 0, 0]);
    if (nc[2] > 0.03) {
      out.push(POLY(Array.from({ length: 6 }, (_, k) => V(p.x0, k, p.R)), _tone(nc[0], nc[1], nc[2])));
      if (p.pit) {                                                      // hollow end: a dark floor and the lit inner walls
        const r = p.R * 0.6, d = p.pit;
        out.push(POLY(Array.from({ length: 6 }, (_, k) => V(p.x0 + d, k, r)), 'dark', 0.5));
        for (let k = 0; k < 6; k++) {
          const m = ph(k) + _rad(30), n = nrm([0, -Math.cos(m), -Math.sin(m)]);
          const o = nrm([0, Math.cos(m), Math.sin(m)]);
          if (o[2] >= -0.03) continue;
          out.push(POLY([V(p.x0, k, r), V(p.x0, k + 1, r), V(p.x0 + d, k + 1, r), V(p.x0 + d, k, r)], _tone(n[0], n[1], n[2]) === 'light' ? 'mid' : 'base', 0.5));
        }
        out.push(LINES(Array.from({ length: 6 }, (_, k) => V(p.x0, k, r).concat(V(p.x0, k + 1, r))), 0.8, 'edge'));
      }
    }
  }
  return out;
}
// a slender hexagonal needle, pointed at both ends, lit on its upper side
function _needle(cx, cy, len, w, deg) {
  const h = len / 2, t = Math.min(4.5, len * 0.14), up = _at(deg, [[-h, 0], [-h + t, -w], [h - t, -w], [h, 0]], cx, cy), dn = _at(deg, [[-h, 0], [-h + t, w], [h - t, w], [h, 0]], cx, cy);
  const ny = Math.sin(_rad(deg - 90)), nx = Math.cos(_rad(deg - 90));
  const td = _tone(-nx, -ny, 0.5), tu = _tone(nx, ny, 0.5);
  return [POLY(dn, td === 'dark' ? 'base' : td, 0.5), POLY(up, tu === 'dark' ? 'base' : tu, 0.5), LINES([_at(deg, [[-h + 1, 0], [h - 1, 0]], cx, cy).flat()], 0.45, 'edge', 0.7)];
}
// a bullet: a hexagonal shaft capped by a pyramid, pointing out of the hub along deg
function _bullet(deg, r0, len, w) {
  const tip = w * 2.2, a = r0, b = len - tip, c = len, up = [[a, 0], [a, -w], [b, -w], [c, 0]], dn = [[a, 0], [a, w], [b, w], [c, 0]];
  const nu = deg - 90, nd = deg + 90;
  return [POLY(_at(deg, dn, 24, 24), _tone2(nd)), POLY(_at(deg, up, 24, 24), _tone2(nu)),
          POLY(_at(deg, [[b, -w], [c, 0], [b, 0]], 24, 24), 'light', 0.5, 0.55), LINES([_at(deg, [[b, -w], [b, w]], 24, 24).flat(), _at(deg, [[a, 0], [c, 0]], 24, 24).flat()], 0.55, 'edge', 0.75)];
}
const ICONS = {
  hex_plate: () => {                                           // a thin hexagonal plate: bevelled rim around a flat face with faint growth rings
    const O = _hexr(24, 24, 20.5, -90), I = _hexr(24, 24, 15.4, -90), o = [];
    for (let k = 0; k < 6; k++) o.push(POLY([O[k], O[(k + 1) % 6], I[(k + 1) % 6], I[k]], _tone2(-60 + 60 * k)));
    o.push(POLY(I, 'light', 0.7));
    o.push(LINES(_hexr(24, 24, 9.6, -90).map((p, k, v) => p.concat(v[(k + 1) % 6])), 0.5, 'edge', 0.45));
    return o;
  },
  sector_plate: () => {                                        // six lobes parted by shallow notches, a ridge down each
    const C = (k) => _pol(20.8, -90 + 60 * k, 24, 24), N = (k) => _pol(15.6, -60 + 60 * k, 24, 24), o = [], ridge = [];
    for (let k = 0; k < 6; k++) {
      o.push(POLY([[24, 24], N(k - 1), C(k), N(k)], k % 2 ? 'base' : 'light'));
      const m = _pol(18.6, -90 + 60 * k, 24, 24); ridge.push(_pol(5, -90 + 60 * k, 24, 24).concat(m));
    }
    o.push(LINES(ridge, 0.55, 'edge', 0.6), POLY(_hexr(24, 24, 4.4, -90), 'light', 0.6));
    return o;
  },
  stellar_plate: () => {                                       // a plate with six broad, tapering branches and a faint rib in each
    const prof = [[6.5, 3.4], [10.5, 3.9], [13.2, 5.6], [17, 5.0], [20, 2.7], [22.4, 0.5]], o = [POLY(_star(prof, -90), 'base')];
    for (let k = 0; k < 6; k++) { const a = -90 + 60 * k; o.push(LINES([_pol(7, a, 24, 24).concat(_pol(20.5, a, 24, 24))], 0.55, 'edge', 0.6)); o.push(POLY(_at(a, [[6.8, -3.2], [10.3, -3.7], [12.8, -5.2], [14.2, -4.6], [11.2, -2.6], [7, -1.6]], 24, 24), 'light', 0, 0.55)); }
    o.push(POLY(_hexr(24, 24, 6.2, -90), 'light', 0.6));
    return o;
  },
  simple_star: () => [POLY(_star([[3.6, 1.9], [12, 1.5], [21, 0.9], [22.6, 0]], -90), 'base'),
    POLY(_hexr(24, 24, 3.9, -90), 'light', 0.6)],
  stellar_dendrite: () => _dendrite([[8.5, 6.4], [13.5, 5.2], [18, 3.4]], 1.7, 1.15, 0, false),
  fern_dendrite: () => _dendrite([[6, 4.4], [9, 6], [12, 6], [15, 5], [18, 3.6], [20.4, 2]], 1.4, 0.95, 0.7, true),
  simple_prism: () => _solid([{ x0: -8, x1: 8, R: 10.5 }], 30, 14, -18, 24, 24),
  solid_column: () => _solid([{ x0: -17.5, x1: 17.5, R: 5.6 }], 30, 14, -34, 24, 24),
  hollow_column: () => _solid([{ x0: -17.5, x1: 17.5, R: 6.2, pit: 13 }], 32, 14, -34, 24, 24),
  needle: () => [].concat(_needle(24, 24.5, 44, 1.35, -64), _needle(24, 24, 42, 1.35, -30), _needle(24, 24.5, 45, 1.35, 4), _needle(24, 24, 40, 1.35, 38)),
  capped_column: () => _solid([{ x0: 10, x1: 14.5, R: 12.5 }, { x0: -11, x1: 11, R: 4.2 }, { x0: -15, x1: -10.5, R: 12.5 }], 28, 14, -30, 24, 24),
  bullet_rosette: () => {
    const o = [], spec = [[-82, 20.5], [-12, 18.5], [58, 21], [128, 17.5], [196, 19.5]];
    spec.map((s) => s).sort((p, q) => Math.sin(_rad(p[0])) - Math.sin(_rad(q[0]))).forEach((s) => o.push(..._bullet(s[0], 2.5, s[1], 3.3)));
    o.push(POLY(_hexr(24, 24, 3, -90), 'light', 0.6));
    return o;
  },
  graupel: () => {                                             // a rounded, slightly conical lump studded with rime
    const o = [], N = 30, pts = [], cx = 24, cy = 25.5;
    for (let k = 0; k < N; k++) { const a = 2 * Math.PI * k / N, r = 14.2 + 1.1 * Math.sin(5 * a + 1) + 0.8 * Math.sin(8 * a + 2) + 1.6 * Math.max(0, Math.sin(a - Math.PI / 2 + 0.2)); pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a) * 0.96]); }
    o.push(POLY(pts, 'light', 0.8));
    o.push(POLY(pts.map((q) => [cx + (q[0] - cx) * 0.9 + 1.6, cy + (q[1] - cy) * 0.9 + 1.8]), 'base', 0, 0.45));
    const dots = [[-6, -7], [0, -9.5], [6.5, -6], [-10, -1], [-3, -3], [4, -1.5], [10, 1.5], [-7, 5], [0, 4], [6, 7], [-2, 10], [-11, 7], [11, 8], [2, 0]];
    o.push(LINES(dots.map((d) => [cx + d[0], cy + d[1], cx + d[0] + 0.01, cy + d[1]]), 2.3, 'edge', 0.55));
    o.push(LINES(dots.map((d) => [cx + d[0] - 0.7, cy + d[1] - 0.8, cx + d[0] - 0.69, cy + d[1] - 0.8]), 0.9, 'light'));
    return o;
  },
};
const _opsCache = {};
const iconOps = (key) => _opsCache[key] || (_opsCache[key] = ICONS[key]());
// every icon is white line art and shading on a rounded tile of its class color: tones run from white through faint tints of the class color, outlines are a deep shade of it
const _TILE = { r: 7, k: 0.84 };                       // tile corner radius (of 48) and the scale the 48 x 48 drawing is shrunk to inside it
function iconPalette(color) {
  return { light: '#ffffff', mid: _mix('#ffffff', color, 0.1), base: _mix('#ffffff', color, 0.22), dark: _mix('#ffffff', color, 0.4), edge: _mix(color, '#000000', 0.5), ink: '#ffffff' };
}
const _f1 = (x) => (Math.round(x * 10) / 10);
function iconSvg(key, color, px) {
  const pal = iconPalette(color), m = 24 * (1 - _TILE.k);
  let s = `<svg class="cico" viewBox="0 0 48 48" width="${px}" height="${px}" aria-hidden="true" focusable="false"><rect width="48" height="48" rx="${_TILE.r}" fill="${color}"/><g transform="translate(${_f1(m)} ${_f1(m)}) scale(${_TILE.k})">`;
  for (const o of iconOps(key)) {
    if (o.t === 'poly') s += `<polygon points="${o.p.map((q) => _f1(q[0]) + ',' + _f1(q[1])).join(' ')}" fill="${pal[o.f]}"${o.a < 1 ? ` fill-opacity="${o.a}"` : ''}${o.w ? ` stroke="${pal.edge}" stroke-width="${o.w}" stroke-linejoin="round"` : ''}/>`;
    else s += `<path d="${o.s.map((q) => `M${_f1(q[0])} ${_f1(q[1])}L${_f1(q[2])} ${_f1(q[3])}`).join('')}" stroke="${pal[o.c]}" stroke-width="${o.w}" stroke-linecap="round" fill="none"${o.a < 1 ? ` stroke-opacity="${o.a}"` : ''}/>`;
  }
  return s + '</g></svg>';
}
// Blend two models' class codes (0 = no snow there). In the blend the model with the larger weight names the class where they differ; an exact tie goes to the model in `tie`
// (0 = HRRR, 1 = RRFS), which the page sets to the one with the newer cycle. A model with weight 0 is ignored, and a cell only one model calls snow takes that model's class.
function crystalVote(a, b, wa, wb, tie) {
  if (!(wa > 0)) a = 0;
  if (!(wb > 0)) b = 0;
  if (!a || !b || a === b) return a || b;
  return wa > wb ? a : wb > wa ? b : (tie ? b : a);
}
// </crystal-block>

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
const stackCache = new Map(), frameCache = new Map(), stackBytes = new Map();
const trim = (m, max) => { while (m.size > max) m.delete(m.keys().next().value); };
// A phone has far less memory than a laptop: one decoded stack is 7-13 MB, a frame 0.5 MB. Caches are LRU (a hit moves the entry to the back) and the stacks are limited by size, not by count.
const LOWMEM = !!((window.matchMedia && matchMedia('(pointer: coarse)').matches) || (navigator.deviceMemory && navigator.deviceMemory <= 4));
const LIM = { stack: (LOWMEM ? 150 : 400) * 1048576, frame: LOWMEM ? 40 : 90 };
const touch = (m, k) => { const v = m.get(k); m.delete(k); m.set(k, v); return v; };
function trimStacks() {
  let tot = 0;
  for (const b of stackBytes.values()) tot += b;
  for (const ck of stackCache.keys()) {
    if (tot <= LIM.stack) break;
    if (!stackBytes.has(ck)) continue;                       // still downloading
    tot -= stackBytes.get(ck); stackBytes.delete(ck); stackCache.delete(ck);
  }
}

async function inflate(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
function productSpec(key) { return S.pby[key]; }
// Product and group names are shown in title case: every word capitalized except the short joining words (of, and, at ...) in the middle; acronyms and names that already carry a capital
// (QPF, hPa, dBZ, KAKQ) and anything starting with a digit (12:1, 3 h) are left as they are, and a lone h, m or ft is a unit and stays lowercase.
const TC_SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'of', 'on', 'or', 'per', 'the', 'to', 'vs', 'via']);
const TC_UNIT = new Set(['h', 'hr', 'hrs', 'm', 'km', 'ft', 'kt', 'mph', 'mb']);
function titleCase(str) {
  let first = true;
  return String(str).replace(/[A-Za-z][A-Za-z0-9']*/g, (w, at, all) => {
    const start = first; first = false;
    if (/[A-Z]/.test(w.slice(1)) || /^[A-Z]/.test(w) || /[0-9]/.test(all[at - 1] || '') || (/[0-9]/.test(w))) return w;
    const lw = w.toLowerCase();
    if (TC_UNIT.has(lw) && /[0-9)]\s*$/.test(all.slice(0, at))) return w;
    if (!start && TC_SMALL.has(lw)) return lw;
    return lw[0].toUpperCase() + lw.slice(1);
  });
}

// A product is stored as one file per CHUNK forecast hours of a run ({run}.{key}.{c}.bin, run = model + cycle, e.g. hrrr2026120212), so the page downloads only the days it is
// showing; a static product (terrain) is one file of the model's newest run. A model's timeline (manifest frames) is stitched by valid time from up to a few runs: frame i is valid
// i hours after the newest run's start and comes from that run once it has built the hour, else from the run before it (frame.run).  A finished file never changes; the file of a run
// still being built grows and gets a new version token (?v=) each time, so the browser and the service worker keep every file for as long as it is the same one.
const srcOf = (model, fi) => { const mi = S.man.models[model], f = mi && mi.frames[fi]; return f ? { rid: f.run || mi.base, fh: f.fh } : null; };
const runInfo = (rid) => S.man.models[rid.replace(/\d+$/, '')].runs[rid];
const chunkOf = (spec, fh) => (spec.static ? 0 : Math.floor(fh / (S.man.chunk || 24)));
const fileToken = (rid, key, c) => { const r = runInfo(rid), sp = key === 'snd' ? null : productSpec(key); return (!sp || sp.static ? r.created : r.cv[c]) || S.man.generated; };
const stackKey = (rid, key, c) => rid + '.' + key + '.' + c;
// Download and decode one chunk file. getStack keeps the result in the LRU cache below; the hazard scan calls this directly so reading every hour of a dozen products does not push out what the map is showing.
async function loadStack(rid, key, c) {
  const spec = productSpec(key), CH = S.man.chunk || 24, run = runInfo(rid);
  const r = await fetch(DATA + stackKey(rid, key, c) + '.bin?v=' + encodeURIComponent(fileToken(rid, key, c)));
  if (!r.ok) throw new Error(stackKey(rid, key, c) + ' ' + r.status);
  const bytes = await inflate(await r.arrayBuffer());
  const nf = spec.static ? 1 : Math.min(CH, run.n - c * CH), n = G.N, nx = G.nx;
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
  return { raw, nf, spec, mx: spec.dtype === 'u8' ? 255 : 65535, base: c * CH, tok: fileToken(rid, key, c) };
}
const stackTok = new Map();
function getStack(model, key, fi = 0) {
  const spec = productSpec(key), mi = S.man.models[model];
  if (!mi) return Promise.reject(new Error('no ' + model));
  const src = spec.static ? { rid: mi.base, fh: 0 } : srcOf(model, fi);
  if (!src) return Promise.reject(new Error('no frame ' + fi + ' of ' + model));
  const c = chunkOf(spec, src.fh), ck = stackKey(src.rid, key, c), tok = fileToken(src.rid, key, c);
  if (stackCache.has(ck) && stackTok.get(ck) === tok) return touch(stackCache, ck);
  const pr = loadStack(src.rid, key, c).then((st) => { stackBytes.set(ck, st.raw.byteLength); return st; });          // a chunk that has grown since is read again
  stackCache.set(ck, pr); stackTok.set(ck, tok); stackBytes.delete(ck);
  pr.then(trimStacks, () => { if (stackCache.get(ck) === pr) { stackCache.delete(ck); stackBytes.delete(ck); stackTok.delete(ck); } });
  return pr;
}
const slot = (st, fh) => (st.spec.static ? 0 : fh - st.base);          // frame number within its chunk
function decodeFrame(st, fh) {
  const n = G.N, out = new Float32Array(n), base = slot(st, fh) * n, { raw, mx, spec } = st, sc = spec.scale, off = spec.offset;
  for (let i = 0; i < n; i++) { const c = raw[base + i]; out[i] = c === mx ? NaN : c * sc + off; }
  return out;
}
async function getFrame(model, key, fi) {
  const src = srcOf(model, fi), ck = src.rid + '.' + key + '.' + src.fh;          // an hour of a run never changes, so its decoded frame stays valid while the timeline is re-stitched
  if (frameCache.has(ck)) return touch(frameCache, ck);
  const f = decodeFrame(await getStack(model, key, fi), src.fh);
  frameCache.set(ck, f);
  trim(frameCache, LIM.frame);
  return f;
}
async function cellValue(model, key, fi, idx) {
  const st = await getStack(model, key, fi), c = st.raw[slot(st, srcOf(model, fi).fh) * G.N + idx];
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
// Where a model's accumulation window ends at valid time ti: its own frame, or, once its forecast has run out, its last frame with the number of hours since.
function endFrame(model, ti) {
  const fe = frameAt(model, ti);
  if (fe !== undefined) return { fe, lag: 0 };
  const mi = S.man.models[model];
  if (!mi || !mi.frames.length) return null;
  const last = mi.frames.length - 1, lag = Math.round((S.times[ti] - Date.parse(mi.frames[last].valid)) / 3600e3);
  return lag > 0 ? { fe: last, lag } : null;               // before the model's first hour there is nothing to add
}
// The two models may be on different cycles (say HRRR 06Z and RRFS 12Z, as happens for a while after each synoptic time when one model publishes first).  Their frames
// are blended by valid time, so a total has to cover the same valid hours in both or the blend would add a longer window of one model to a shorter one of the other.
// This is the first forecast hour a total may include for `model` at valid time ti: with both models in play and both runs under way, the total starts at the later
// cycle.  1 (no limit) in the single-model views, and before the later run has begun, when only the earlier model has data and shows its own total.
function firstTotalHour(model, ti) {
  if (S.mode !== 'blend' && S.mode !== 'diff') return 1;
  const cyc = MODELS.map((m) => { const mi = S.man.models[m]; return mi && mi.frames.length ? Date.parse(mi.cycle) : NaN; });
  if (cyc.some((c) => c !== c)) return 1;
  const later = Math.max(cyc[0], cyc[1]), own = cyc[MODELS.indexOf(model)];
  if (!(S.times[ti] >= later)) return 1;
  return Math.max(1, Math.round((later - own) / 3600e3) + 1);
}
// Frames of the accumulation window ending at ti.  After a model's forecast ends its earlier hours still count: the run total is held at its final value,
// and a fixed window keeps the hours it still overlaps (and goes blank for that model only once none are left).  `aligned` says the window was shortened
// at the front so that both models cover the same valid hours (firstTotalHour).
function windowFrames(model, ti, hrs) {
  const e = endFrame(model, ti);
  if (!e) return null;
  const { fe, lag } = e, run = hrs === 'run' || (hrs == null && S.accum === 'run'), n = hrs != null && hrs !== 'run' ? hrs : run ? fe : +S.accum;          // hrs 'run': from the start of the run whatever the Window menu says
  if (!run && n - lag < 1) return null;
  const want = run ? 1 : Math.max(1, fe - (n - lag) + 1), start = Math.max(want, firstTotalHour(model, ti));
  if (lag > 0 && start > fe) return null;                   // this model's forecast ended before the common start: nothing of it falls in the window
  const out = [];
  for (let f = start; f <= fe; f++) out.push(f);
  return { frames: out, truncated: !run && lag === 0 && fe - n + 1 < 1 && fe >= 1 && n > fe, ended: lag > 0, aligned: start > want, fe };
}
// every file a sum over these frames needs, requested together
const stacksOf = (model, parts, frames) => {
  const keys = new Set(parts.flatMap((p) => [p.key].concat(typeof p.mult === 'string' ? [p.mult, 'slr'] : [])));
  const reqs = [];
  for (const k of keys) for (const f of new Map(frames.map((x) => { const q = srcOf(model, x); return [q.rid + chunkOf(productSpec(k), q.fh), x]; })).values()) reqs.push(getStack(model, k, f));
  return Promise.all(reqs);
};
async function accumulate(model, parts, ti, hrs) {
  const win = windowFrames(model, ti, hrs);
  if (!win) return null;
  await stacksOf(model, parts, win.frames);                      // every file the sum needs is requested at once, not one after another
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
  out.ended = win.ended;
  out.aligned = win.aligned;
  return out;
}
// the highest value of a stored field over the run so far (hours 1 to the valid time), cell by cell; held at its final value once the model's forecast ends
async function runMax(model, key, ti) {
  const win = windowFrames(model, ti, 'run');
  if (!win) return null;
  await stacksOf(model, [{ key }], win.frames);
  const out = new Float32Array(G.N).fill(NaN);
  for (const f of win.frames) {
    const a = await getFrame(model, key, f);
    for (let i = 0; i < G.N; i++) { const v = a[i]; if (v === v && !(out[i] >= v)) out[i] = v; }
  }
  out.truncated = win.truncated;
  out.ended = win.ended;
  out.aligned = win.aligned;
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
// The totals over the Window period of every member of a product at one model, handed one at a time to fn(array); null when the model has no window or no usable member.  A member needs
// the products it is built from, so a ratio product missing from older data drops that member.
async function eachMember(spec, model, ti, fn) {
  const members = spec.members.filter((m) => m.every((p) => S.pby[p.key] && (typeof p.mult !== 'string' || S.pby[p.mult])));
  const win = windowFrames(model, ti);
  if (!win || !members.length) return null;
  await stacksOf(model, members.flat(), win.frames);
  const flags = { truncated: false, ended: false, aligned: false };
  for (const parts of members) {
    const a = await accumulate(model, parts, ti);
    flags.truncated = flags.truncated || !!a.truncated; flags.ended = flags.ended || !!a.ended; flags.aligned = flags.aligned || !!a.aligned;
    fn(a);
  }
  return { n: members.length, flags };
}
// Probability that a model's total over the Window period reaches spec.thr, at each grid cell: each member (one QPF total, or the snowfall by one ratio method) votes yes or no, and
// the share of yes votes is the probability.  The two models' fields are then blended like any other product.
async function probField(spec, model, ti) {
  const o = new Float32Array(G.N), t = spec.thr - 1e-4;          // 1e-4 in is below the stored precision, so a total of exactly the threshold counts
  const r = await eachMember(spec, model, ti, (a) => { for (let i = 0; i < G.N; i++) if (a[i] >= t) o[i] += 1; });
  if (!r) return null;
  for (let i = 0; i < G.N; i++) o[i] *= 100 / r.n;
  return Object.assign(o, r.flags);
}
// The lowest, mean or highest total among a model's members at each grid cell (spec.stat).  compose pools the two models: min of mins, max of maxes, weighted mean of means.
async function ensField(spec, model, ti) {
  const lo = new Float32Array(G.N).fill(Infinity), hi = new Float32Array(G.N).fill(-Infinity), sum = new Float32Array(G.N);
  const r = await eachMember(spec, model, ti, (a) => { for (let i = 0; i < G.N; i++) { const v = a[i]; if (v < lo[i]) lo[i] = v; if (v > hi[i]) hi[i] = v; sum[i] += v; } });
  if (!r) return null;
  const o = spec.stat === 'min' ? lo : spec.stat === 'max' ? hi : sum;
  if (spec.stat === 'mean') for (let i = 0; i < G.N; i++) o[i] /= r.n;
  return Object.assign(o, r.flags);
}
async function modelField(spec, model, ti) {
  const fi = frameAt(model, ti);
  if (fi === undefined && !TOTAL_KINDS.has(spec.kind)) return null;     // totals carry on after a forecast ends; everything else needs a frame
  if (spec.kind === 'prob') return probField(spec, model, ti);
  if (spec.kind === 'ens') return ensField(spec, model, ti);
  if (spec.kind === 'precip') return accumulate(model, partsOf(spec), ti, spec.hrs);
  if (spec.kind === 'runmax') return runMax(model, spec.src, ti);
  if (spec.kind === 'ratio') {
    const [n, d] = [await accumulate(model, spec.num, ti), await accumulate(model, spec.den, ti)], o = new Float32Array(G.N);
    if (!n || !d) return null;
    for (let i = 0; i < G.N; i++) o[i] = d[i] >= 0.01 ? n[i] / d[i] : NaN;
    o.truncated = n.truncated;
    o.ended = n.ended;
    o.aligned = n.aligned;
    return o;
  }
  if (spec.kind === 'spread') {
    const mx = new Float32Array(G.N).fill(-Infinity), mn = new Float32Array(G.N).fill(Infinity), o = new Float32Array(G.N);
    let trunc = false, ended = false, aligned = false;
    const win = windowFrames(model, ti);
    if (!win) return null;
    await stacksOf(model, spec.methods.flat(), win.frames);
    for (const parts of spec.methods) {
      const a = await accumulate(model, parts, ti);
      trunc = trunc || !!a.truncated;
      ended = ended || !!a.ended;
      aligned = aligned || !!a.aligned;
      for (let i = 0; i < G.N; i++) { const v = a[i]; if (v > mx[i]) mx[i] = v; if (v < mn[i]) mn[i] = v; }
    }
    for (let i = 0; i < G.N; i++) o[i] = mx[i] < 0.1 ? NaN : spec.stat === 'max' ? mx[i] : spec.stat === 'min' ? mn[i] : mx[i] - mn[i];
    o.truncated = trunc;
    o.ended = ended;
    o.aligned = aligned;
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
  if (spec.kind === 'tchange') {          // this hour's field minus the one spec.hrs hours earlier; nothing where the earlier hour is not in the run
    const t0 = S.times[ti] - spec.hrs * 3600e3, tj = S.times.indexOf(t0), fj = tj < 0 ? undefined : frameAt(model, tj);
    if (fj === undefined) return null;
    const [a, c] = await Promise.all([getFrame(model, spec.src, fi), getFrame(model, spec.src, fj)]), o = new Float32Array(G.N);
    for (let i = 0; i < G.N; i++) o[i] = a[i] - c[i];
    let sm = o;
    for (let k = 0; k < 4; k++) sm = smooth3(sm);          // the stored pressure steps by 0.5 hPa, so the raw difference is stair-stepped: about 4 cells (12 km) of smoothing makes clean isallobars
    return sm;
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
  if (spec.mask_precip || spec.mask_snow) {
    const [f, m] = await Promise.all([getFrame(model, spec.key, fi), spec.mask_snow ? snowGate(model, fi) : precipMask(model, fi)]), o = new Float32Array(f);
    for (let i = 0; i < G.N; i++) if (!m[i]) o[i] = NaN;
    return o;
  }
  return getFrame(model, spec.key, fi);
}
async function composeType(spec, ti) {
  const w = weights(), P = [new Float32Array(G.N), new Float32Array(G.N), new Float32Array(G.N), new Float32Array(G.N)], den = new Float32Array(G.N), avail = {};
  const keys = spec.source === 'rb' ? ['rb_ra', 'rb_sn', 'rb_pl', 'rb_zr'] : ['ptype'];
  // both models and every file they need are requested together
  const got = await Promise.all(MODELS.map(async (model, mi) => {
    const fi = frameAt(model, ti);
    avail[model] = fi !== undefined;
    if (fi === undefined || w[mi] <= 0) return null;
    const [mask, ...F] = await Promise.all([precipMask(model, fi), ...keys.map((k) => getFrame(model, k, fi))]);
    return { wm: w[mi], mask, F };
  }));
  for (const g of got) {
    if (!g) continue;
    const { wm, mask, F } = g;
    if (spec.source === 'rb') {
      const [ra, sn, pl, zr] = F;
      for (let i = 0; i < G.N; i++) if (mask[i]) { den[i] += wm; P[0][i] += wm * ra[i] / 100; P[1][i] += wm * sn[i] / 100; P[2][i] += wm * pl[i] / 100; P[3][i] += wm * zr[i] / 100; }
    } else {
      const b = F[0];
      for (let i = 0; i < G.N; i++) {
        const c = b[i] | 0;
        if (mask[i] || c) { den[i] += wm; if (c & 1) P[0][i] += wm; if (c & 2) P[1][i] += wm; if (c & 4) P[2][i] += wm; if (c & 8) P[3][i] += wm; }
      }
    }
  }
  for (let i = 0; i < G.N; i++) { const d = den[i]; if (d > 0) { P[0][i] /= d; P[1][i] /= d; P[2][i] /= d; P[3][i] /= d; } }
  return { kind: 'type', spec, P, avail };
}
// Snow crystal habit: each model's own class code (from the profile, see thermo.snow_crystal) where it has precipitation at the cutoff and P(snow) reaches the chosen level; the blend then
// lets the heavier-weighted model name the class (crystalVote). Class shares are of the cells with snow, over the whole model domain.
// The crystal products exist only where snow is falling or nearly so: precipitation at the cutoff, and Revised Bourgouin P(snow) at least cryP (50% unless changed), or, if
// asked, a snow-sleet mix (P(snow) 25% or more and P(snow) + P(sleet) 60% or more). Rain, freezing rain and mostly-sleet cells are left blank: the crystals melt or refreeze before they land.
const snowOK = (sn, pl) => sn >= S.cryP - 1e-6 || (S.cryMix && sn >= 25 && sn + pl >= 60);
async function snowGate(model, fi) {
  const [mask, sn, pl] = await Promise.all([precipMask(model, fi), getFrame(model, 'rb_sn', fi), S.cryMix ? getFrame(model, 'rb_pl', fi) : null]);
  for (let i = 0; i < G.N; i++) mask[i] = mask[i] && snowOK(sn[i], pl ? pl[i] : 0) ? 1 : 0;
  return mask;
}
async function crystalCodes(model, fi) {
  const [cry, gate] = await Promise.all([getFrame(model, 'cry', fi), snowGate(model, fi)]);
  const o = new Uint8Array(G.N);
  for (let i = 0; i < G.N; i++) { const c = Math.round(cry[i]); if (c > 0 && c <= CRYSTALS.length && gate[i]) o[i] = c; }
  return o;
}
async function composeCrystal(spec, ti) {
  const w = weights(), codes = [null, null], avail = {}, cyc = MODELS.map((m) => { const mi = S.man.models[m]; return mi ? Date.parse(mi.cycle) || 0 : 0; });
  await Promise.all(MODELS.map(async (model, mi) => {
    const fi = frameAt(model, ti);
    avail[model] = fi !== undefined;
    if (fi !== undefined && w[mi] > 0) codes[mi] = await crystalCodes(model, fi);
  }));
  const C = new Uint8Array(G.N), count = new Float64Array(CRYSTALS.length + 1), tie = cyc[1] > cyc[0] ? 1 : 0, a = codes[0], b = codes[1];
  let n = 0;
  for (let i = 0; i < G.N; i++) {
    const c = crystalVote(a ? a[i] : 0, b ? b[i] : 0, w[0], w[1], tie);
    C[i] = c;
    if (c) { count[c]++; n++; }
  }
  return { kind: 'crystal', spec, C, Hc: a, Rc: b, count, n, avail };
}
const _composeCache = new Map();
async function compose(key, ti, opts = {}) {
  const spec = productSpec(key), mode = opts.mode || S.mode;
  const ck = [key, ti, mode, S.method, S.w, S.accum, S.ratio, S.thr, S.cryP, S.cryMix, S.man.generated].join('|');
  if (_composeCache.has(ck)) return _composeCache.get(ck);
  let res;
  if (spec.kind === 'type' || spec.kind === 'cat') {
    res = await composeType(spec, ti);
  } else if (spec.kind === 'crystal') {
    res = await composeCrystal(spec, ti);
  } else if (spec.kind === 'ptrefl') {
    const T = await composeType({ source: 'rb' }, ti);
    const [zh, zr] = await Promise.all(MODELS.map((m) => modelField({ key: 'refc' }, m, ti).catch(() => null)));
    res = { kind: 'ptrefl', spec, P: T.P, Z: combine(zh, zr, mode === 'diff' ? 'blend' : mode, S.method, S.w), avail: T.avail };
  } else {
    const [H, R] = await Promise.all(MODELS.map((m) => modelField(spec, m, ti).catch(() => null)));
    const B = combine(H, R, mode, spec.kind === 'ens' ? spec.stat : S.method, S.w), totals = TOTAL_KINDS.has(spec.kind);
    if (mode === 'diff' && B && H && R && (spec.kind === 'precip' || spec.mask_precip || spec.mask_snow)) for (let i = 0; i < G.N; i++) if (H[i] === 0 && R[i] === 0) B[i] = NaN;   // nothing to compare where both are dry
    res = { kind: 'scalar', spec, H, R, B, avail: totals ? { hrrr: !!H, rrfs: !!R } : { hrrr: frameAt('hrrr', ti) !== undefined, rrfs: frameAt('rrfs', ti) !== undefined } };
  }
  _composeCache.set(ck, res);
  trim(_composeCache, 8);
  return res;
}

// ================================================================================== map layer: raster, contours
let map, wx, nodeUV = null;
function createWxLayer() {
  const pane = map.getPane('wx');
  const mk = (cls) => { const c = document.createElement('canvas'); c.className = cls; c.style.position = 'absolute'; c.style.pointerEvents = 'none'; pane.appendChild(c); return c; };
  const raster = mk('wx-raster'), lines = mk('wx-lines');
  const L2 = { raster, lines, geom: null };

  L2.reset = function () {
    const size = map.getSize(), pad = 0.2, px = Math.round(size.x * pad), py = Math.round(size.y * pad);
    const cssW = size.x + 2 * px, cssH = size.y + 2 * py;
    let res = 1;
    const maxPx = LOWMEM ? 0.9e6 : 1.5e6;                  // fewer canvas pixels to fill on a phone
    if (cssW * cssH > maxPx) res = Math.sqrt(maxPx / (cssW * cssH));
    if (BM.exp) res = Math.min(BM.exp.dens, Math.sqrt(4e6 / (cssW * cssH)));          // a GIF: as many pixels as the picture has (4 megapixels at most)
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
    L2.geom = { W, H, res, sty: res * (BM.exp ? BM.exp.sty : 1), tl, Sx, org, colSin, colCos, rowRho, nodes: null };
  };

  // screen position (canvas pixels) of every grid node, made once per geometry and only when lines are drawn
  L2.nodes = function () {
    const g = L2.geom;
    if (g.nodes) return g.nodes;
    const nx = G.nx, ny = G.ny, X = new Float32Array(G.N), Y = new Float32Array(G.N);
    if (!nodeUV || nodeUV.n !== G.N) {                      // the Mercator position of every grid node as a fraction of the world, found once (Lambert inverse x 136k is not free)
      const U = new Float64Array(G.N), V = new Float64Array(G.N);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const ll = lamInv(G.x0 + i * G.dx, G.y0 + j * G.dx), lat = ll[0] * Math.PI / 180;
        U[j * nx + i] = (ll[1] + 180) / 360; V[j * nx + i] = (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2;
      }
      nodeUV = { n: G.N, U, V };
    }
    const { U, V } = nodeUV, ox = g.org.x + g.tl.x, oy = g.org.y + g.tl.y;
    for (let k = 0; k < G.N; k++) { X[k] = (U[k] * g.Sx - ox) * g.res; Y[k] = (V[k] * g.Sx - oy) * g.res; }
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

  // snow crystal classes: nearest cell, the class color; with a class isolated the others turn to a neutral grey so the snow area stays readable
  L2.paintClass = function (C, only) {
    const g = L2.geom, ctx = raster.getContext('2d'), img = ctx.createImageData(g.W, g.H), buf = new Uint32Array(img.data.buffer);
    const nx = G.nx, ny = G.ny, dx = G.dx, x0 = G.x0, y0 = G.y0, rho0 = G.rho0, tab = [0];
    for (const c of CRYSTALS) { const h = hex(c.color); tab.push(pack(h[0], h[1], h[2], 238)); }
    const grey = pack(128, 128, 128, 120);
    for (let cy = 0; cy < g.H; cy++) {
      const rho = g.rowRho[cy];
      let o = cy * g.W;
      for (let cx = 0; cx < g.W; cx++, o++) {
        const fi = (rho * g.colSin[cx] - x0) / dx, fj = (rho0 - rho * g.colCos[cx] - y0) / dx;
        if (fi < -0.5 || fj < -0.5 || fi > nx - 0.5 || fj > ny - 0.5) continue;
        let i = (fi + 0.5) | 0, j = (fj + 0.5) | 0;
        if (i > nx - 1) i = nx - 1; if (j > ny - 1) j = ny - 1;
        const c = C[j * nx + i];
        if (c) buf[o] = only && c !== only ? grey : tab[c];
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
      const lw = (style.width || 2) * g.sty;
      ctx.strokeStyle = style.halo || 'rgba(255,255,255,.7)'; ctx.lineWidth = lw + 2 * g.sty; ctx.beginPath();
      for (let s = 0; s < segs.length; s += 4) { ctx.moveTo(segs[s], segs[s + 1]); ctx.lineTo(segs[s + 2], segs[s + 3]); }
      ctx.stroke();
      ctx.strokeStyle = style.color; ctx.lineWidth = lw; ctx.beginPath();
      for (let s = 0; s < segs.length; s += 4) { ctx.moveTo(segs[s], segs[s + 1]); ctx.lineTo(segs[s + 2], segs[s + 3]); }
      if (style.dash && style.dash.length) ctx.setLineDash(style.dash.map((d) => d * g.sty));          // the dash pattern runs along each little segment, so it reads as a texture rather than exact dashes
      ctx.stroke(); ctx.setLineDash([]);
      // labels: a few well-spaced segment midpoints
      if (style.labels !== false && lv[1]) {
        const taken = [], minD = 230 * g.sty, W = g.W, H = g.H;
        ctx.font = `bold ${Math.round(11 * g.sty)}px "DejaVu Sans", Arial, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        let placed = 0;
        for (let s = 0; s < segs.length && placed < 12; s += 4) {
          const mx = (segs[s] + segs[s + 2]) / 2, my = (segs[s + 1] + segs[s + 3]) / 2;
          if (mx < 20 * g.sty || my < 20 * g.sty || mx > W - 20 * g.sty || my > H - 20 * g.sty) continue;
          if (taken.some((t) => Math.hypot(t[0] - mx, t[1] - my) < minD)) continue;
          taken.push([mx, my]); placed++;
          ctx.lineWidth = 3 * g.sty; ctx.strokeStyle = style.halo || 'rgba(255,255,255,.85)'; ctx.strokeText(lv[1], mx, my);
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
const VECTOR_ATTR = '<a href="https://www.naturalearthdata.com/">Natural Earth</a>, US Census Bureau, <a href="https://www.geonames.org/">GeoNames</a>';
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
// Snow squall companions: black contour lines of the fields that show what the SNSQ number cannot, the lift, the boundary and the instability. Each has its own dash pattern so several can be read at once.
const SQUALL_LINES = [
  { key: 'sq_conv', short: 'Convergence', name: 'Low-level convergence', width: 2.6, dash: [] },
  { key: 'om700', short: '700 hPa lift', name: '700 hPa lift (\u03c9)', width: 1.9, dash: [6, 2, 1.5, 2] },
  { key: 'maxuvv', short: 'Max updraft', name: 'Hourly max updraft', width: 1.9, dash: [14, 4] },
  { key: 'sbcape', short: 'Surface CAPE', name: 'Surface CAPE', width: 1.9, dash: [2, 3] },
  { key: 'sq_dthe', short: '\u03b8e drop', name: '\u03b8e change, surface to 2 km', width: 1.9, dash: [4, 4] },
  { key: 'lr_s7', short: 'Steep lapse', name: 'Surface\u2013700 hPa lapse rate', width: 1.9, dash: [9, 3, 2, 3] },
  { key: 'mslp', short: 'Pressure', name: 'Sea-level pressure', width: 1.4, dash: [8, 3] },
  { key: 'v_dmslp', short: '3 h pressure change', name: '3 h pressure change (isallobars)', width: 1.6, dash: [3, 3] },
  { key: 'fgen925', short: '925 fgen', name: '925 hPa frontogenesis', width: 1.9, dash: [10, 3, 3, 3] },
  { key: 'fgen', short: '850\u2013700 fgen', name: '850\u2013700 hPa frontogenesis', width: 1.9, dash: [12, 5] },
];
const SQUALL_BY = Object.fromEntries(SQUALL_LINES.map((o) => [o.key, o]));
function overlayStyle(k) {          // how an overlay line is drawn; on the squall map the companions are black
  const sq = S.product === 'v_snsq' && SQUALL_BY[k];
  return sq ? { color: '#000', width: sq.width, dash: sq.dash } : (LINE_STYLE[k] || {});
}
function overlayKeys(spec) {          // the overlay lines on now: those ticked in Layers, and on the squall map the companions
  const ks = Object.keys(S.lines).filter((k) => S.lines[k]);
  if (S.product === 'v_snsq') for (const o of SQUALL_LINES) if (S.sqLines[o.key] && !ks.includes(o.key)) ks.push(o.key);
  return ks.filter((k) => productSpec(k) && productSpec(k).contours && !(S.self && k === S.product && !CAT_KINDS.has(spec.kind)));
}

// ================================================================================== rendering
let renderToken = 0;
function setLoading(on) { $('#loading').style.display = on ? 'block' : 'none'; $('#mapwrap').classList.toggle('busy', on); }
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
function productTitle(spec) { return spec.label + (spec.hrs || spec.kind === 'runmax' ? '' : TOTAL_KINDS.has(spec.kind) ? ` – ${windowLabel()}` : ''); }

// The new map is composed first and swapped in at once, so changing the hour or the product never shows an empty map in between (the old one stays, greyed after a moment).
let renderTimer = 0;
function renderSoon() { if (renderTimer) return; renderTimer = requestAnimationFrame(() => { renderTimer = 0; render(); }); }
async function render() {
  if (!S.man || !S.times.length) return;
  const token = ++renderToken, spec = productSpec(S.product), ti = S.ti;
  setLoading(true);
  try {
    const lineKeys = overlayKeys(spec);
    const lineP = lineKeys.map((k) => compose(k, ti, { mode: S.mode === 'diff' ? 'blend' : S.mode }).catch((e) => { console.warn('overlay ' + k, e); return null; }));       // started now, in parallel with the map itself; a line that cannot load is left out, the map is not
    const res = await compose(S.product, ti);
    const lres = await Promise.all(lineP);
    if (token !== renderToken) return;
    S.cur = res;
    wx.reset();
    wx.clear();
    if (res.kind === 'type') {
      wx.paintType(res.P);
      drawLegend(spec, null, res);
    } else if (res.kind === 'ptrefl') {
      wx.paintTypeRefl(res.P, res.Z);
      drawLegend(spec, null, res);
    } else if (res.kind === 'crystal') {
      wx.paintClass(res.C, S.cryOnly);
      drawLegend(spec, null, res);
    } else {
      const sv = specView(spec, res);
      if (res.B) wx.paintScalar(res.B, sv.info, S.smooth, sv.clo, sv.chi);
      drawLegend(spec, sv, res);
      if (S.self && res.B && spec.contours && spec.contours.length && !sv.diff) {
        wx.drawContours(res.B, spec.contours, Object.assign({ color: mapDark() ? '#ffffff' : '#111111', width: 1.6, halo: mapDark() ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.75)' }, LINE_STYLE[spec.key] || {}));
      }
    }
    lineKeys.forEach((k, n) => {
      const r2 = lres[n];
      if (r2 && r2.B) wx.drawContours(r2.B, productSpec(k).contours, Object.assign({ color: '#111', width: 1.6, halo: mapDark() ? 'rgba(255,255,255,.8)' : 'rgba(255,255,255,.75)' }, overlayStyle(k)));
    });
    syncControls();
    updateTimeLabel();
    updateAbout(spec);
    drawStations();
    refreshTip();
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
// Round tick values for an axis: about maxN of them, a step of 1, 2 or 5 times a power of ten, every one inside [lo, hi]. step tells how many decimals a label needs.
function niceTicks(lo, hi, maxN) {
  const span = hi - lo;
  if (!(span > 0) || maxN < 2) return { vs: [lo], step: 1 };
  const raw = span / maxN, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((x) => x >= raw - 1e-12), vs = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) vs.push(+v.toFixed(10));
  return { vs, step };
}
const tickLabel = (v, step) => { const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)); return String(+v.toFixed(Math.min(d, 4))); };
let _lgCx = null;
function lgTextW(str, px) {          // how wide a legend label is, in CSS px
  if (!_lgCx) _lgCx = document.createElement('canvas').getContext('2d');
  _lgCx.font = `${px}px ${getComputedStyle(document.body).fontFamily}`;
  return _lgCx.measureText(str).width;
}
const lgAvail = () => {          // room for a color bar inside the legend box: its max width (as the stylesheet sets it, a phone gets a share of the map) less padding and border
  const wrap = $('#mapwrap').clientWidth, mw = getComputedStyle($('#legend')).maxWidth;
  const cap = /%$/.test(mw) ? parseFloat(mw) / 100 * wrap : parseFloat(mw);
  return Math.min(380, wrap - 20, cap > 0 ? cap : 380) - 24;
};
// Ticks for a continuous color bar W px wide: as many round values as fit without touching, then the two ends if there is room for them too.
function lgTicks(vmin, vmax, W) {
  const px = (v) => (v - vmin) / (vmax - vmin) * W;
  let out = null;
  for (let maxN = 16; maxN >= 2 && !out; maxN--) {
    const { vs, step } = niceTicks(vmin, vmax, maxN), labs = vs.map((v) => tickLabel(v, step)), need = Math.max(...labs.map((t) => lgTextW(t, 11))) + 9;
    if (vs.length < 2 || vs.every((v, i) => !i || px(v) - px(vs[i - 1]) >= need)) out = { vs, labs, step, need };
  }
  if (!out) { const st = (vmax - vmin) / 4; out = { vs: [vmin, vmax], labs: [tickLabel(vmin, st), tickLabel(vmax, st)], step: st, need: 40 }; }
  const st = out.step;
  const end = (v) => { if (out.vs.some((q) => Math.abs(px(q) - px(v)) < out.need)) return; out.vs.push(v); out.labs.push(tickLabel(v, st / 10)); };
  end(vmin); end(vmax);
  return out.vs.map((v, i) => ({ v, t: out.labs[i] })).sort((x, y) => x.v - y.v);
}
// ---- minimize the legend and the station-values key. The legend shrinks to a small "Legend" tab and the key to a one-line chip; each stays on the map to bring the full thing back, and the choice is kept between visits.
// A GIF export always carries its legend, so the legend is shown for as long as one is being made (and the minimize button is left off the redrawn legend, so the title lays out as it will in the picture).
const lgHideBtn = () => GF.busy ? '' : '<button type="button" class="lmin lhide noexport" aria-label="Minimize legend" title="Minimize legend">&minus;</button>';
function syncLegendVis() {
  const gone = S.legendHide && !GF.busy;
  $('#legend').classList.toggle('gone', gone);
  $('#lgTab').hidden = !gone;
  const c = $('#chkLegend'); if (c) c.checked = !S.legendHide;
}
function setLegendHide(v) {
  S.legendHide = !!v;
  try { localStorage.setItem('wxb-legend-hide', S.legendHide ? '1' : '0'); } catch (e) { /* private mode */ }
  syncLegendVis();
}
function syncStnNote() {
  const n = $('#stnNote'), b = n.querySelector('.nbtn');
  n.classList.toggle('min', S.stnMin);
  if (b) { b.innerHTML = S.stnMin ? '+' : '&minus;'; b.setAttribute('aria-expanded', String(!S.stnMin)); b.setAttribute('aria-label', S.stnMin ? 'Show the station values key' : 'Minimize the station values key'); }
}
function setStnMin(v) {
  S.stnMin = !!v;
  try { localStorage.setItem('wxb-stnnote-min', S.stnMin ? '1' : '0'); } catch (e) { /* private mode */ }
  syncStnNote();
}
function drawLegend(spec, sv, res) {
  const box = $('#legend');
  box.classList.toggle('interactive', S.product === 'v_snsq');
  if (res.kind === 'crystal') { drawCrystalLegend(spec, res); return; }
  // on a phone the legend is the title and the color bar; the notes, the data warning, the overlay key and the squall chips sit behind the little button (a dot on it means there is a warning)
  const cov = coverageNote(res, spec), more = legendNote(spec) + cov + legendExtras(spec), min = S.legendMin && !GF.busy;
  box.classList.toggle('min', min); box.classList.toggle('phoneint', !!more);          // taps are taken only on a phone, where the button is
  const title = `<div class="lt"><span>${productTitle(spec)} <span class="lu">${spec.unit && spec.unit !== 'type' ? '(' + spec.unit + ')' : ''}</span></span><span class="lbtns noexport">` +
    (more ? `<button class="lmin pm noexport${cov ? ' warn' : ''}" id="lgMin" aria-label="${S.legendMin ? 'Show notes' : 'Hide notes'}" aria-expanded="${!S.legendMin}">${S.legendMin ? '&#9652;' : '&#9662;'}</button>` : '') + lgHideBtn() + '</span></div>';
  let body = '';
  if (res.kind === 'type') {
    const items = [['rain', 'Rain'], ['snow', 'Snow'], ['sleet', 'Sleet'], ['zr', 'Freezing rain'], ['rain+snow', 'Rain/snow'], ['snow+sleet', 'Snow/sleet'], ['rain+sleet', 'Rain/sleet'], ['sleet+zr', 'Sleet/frz rain'], ['rain+zr', 'Rain/frz rain'], ['snow+zr', 'Snow/frz rain']];
    body = '<div class="sw">' + items.map((it) => `<span><i style="background:${TYPE_COLORS[it[0]]}"></i>${it[1]}</span>`).join('') + '</div>';
  } else if (res.kind === 'ptrefl') {
    const dz = []; for (let v = 10; v <= 70; v += 2) dz.push(v);            // 31 cells, 10 to 70 dBZ
    const ph = matchMedia('(max-width: 760px)').matches;          // a phone gets shorter bars and a narrower label column, so the four-row key takes less of the map
    const rw = Math.max(ph ? 120 : 150, Math.min(ph ? 140 : 240, lgAvail() - (ph ? 52 : 62))), tst = rw * 5 / 60 >= 17 ? 5 : 10;          // bar width; a label every 5 dBZ when that leaves room, else every 10
    const tk = Array.from({ length: 60 / tst + 1 }, (_, i) => 10 + i * tst).map((v) => `<span style="left:${((v - 10) / 2 + 0.5) / dz.length * 100}%">${v}</span>`).join('');
    body = `<div class="rl" style="--rw:${rw}px">` + [['rain', 'Rain'], ['snow', 'Snow'], ['sleet', 'Sleet'], ['zr', 'Frz rain']].map((t) => `<div class="rr"><b>${t[1]}</b><span class="rbar">` + dz.map((v) => `<i style="background:${REFL_BY_TYPE[t[0]][v - REFL_MIN]}"></i>`).join('') + '</span></div>').join('') +
      `<div class="rr"><b></b><span class="rtk">${tk}</span></div></div>`;
  } else if (sv.info.discrete) {
    const br = spec.breaks, list = RAMPS[spec.ramp] || RAMPS.Blues;
    const n = br.length, txt = br.map((x) => String((spec.kind === 'precip' || spec.kind === 'ens') && spec.decimals != null ? x.toFixed(spec.decimals) : x));
    const need = Math.max(...txt.map((t) => lgTextW(t, 10.5))) + 6, avail = lgAvail();
    // every step gets its label when the bar is wide enough; otherwise the labels alternate between two lines (with a small tick to the swatch), and only if even that is too tight does it label every 2nd, 3rd... step
    let cw = Math.max(need, 24), two = false, stride = 1, pad = 0;
    if (n * cw > avail) {
      pad = Math.ceil(need / 2); cw = Math.max(8, (avail - 2 * pad) / n);
      const k1 = Math.ceil(need / cw), k2 = Math.ceil(need / (2 * cw));
      if (k2 < k1) { two = true; stride = k2; } else stride = k1;
    }
    let j = 0;
    body = `<div class="bk${two ? ' two' : ''}" style="--cw:${cw.toFixed(2)}px;--pad:${pad}px">` + br.map((x, k) => {
      const c = lerpList(list, k / (n - 1)), on = (n - 1 - k) % stride === 0 || (k === 0 && (n - 1) % stride >= stride * 0.6);
      return `<div><i style="background:rgb(${c.map(Math.round)})"></i>${on ? `<span class="bl${two && j++ % 2 ? ' lo' : ''}">${txt[k]}</span>` : ''}</div>`;
    }).join('') + '</div>';
  } else {
    const cv = document.createElement('canvas'); cv.width = 256; cv.height = 1;
    const cx = cv.getContext('2d'), im = cx.createImageData(256, 1), b32 = new Uint32Array(im.data.buffer);
    for (let i = 0; i < 256; i++) b32[i] = sv.info.lut[Math.round(i / 255 * (LUT_N - 1))];
    cx.putImageData(im, 0, 0);
    const W = Math.max(200, Math.min(lgAvail(), 340)), tk = lgTicks(sv.vmin, sv.vmax, W), px = (v) => (v - sv.vmin) / (sv.vmax - sv.vmin) * W;
    const ticks = tk.map((o) => { const w = lgTextW(o.t, 11), x = Math.max(w / 2, Math.min(W - w / 2, px(o.v))); return `<i class="tk" style="left:${px(o.v).toFixed(1)}px"></i><span style="left:${x.toFixed(1)}px">${o.t}</span>`; });
    body = `<div class="lgbar" style="width:${W}px"><canvas id="lgCanvas" width="256" height="1"></canvas><div class="ticks abs">${ticks.join('')}</div></div>`;
    box.innerHTML = title + body + (more ? `<div class="lmore">${more}</div>` : '');
    box.querySelector('#lgCanvas').getContext('2d').putImageData(im, 0, 0);
    return;
  }
  box.innerHTML = title + body + (more ? `<div class="lmore">${more}</div>` : '');
}
// Crystal legend: one row per class (drawn icon, name, share of the snow cells). Click a row to isolate that class on the map and click again to clear it. Classes with no cell on the map
// are dimmed. The little button at the right collapses the list to a strip of the classes that are present, which is what a phone wants.
function drawCrystalLegend(spec, res) {
  const box = $('#legend'), n = res.n, only = S.cryOnly, min = S.legendMin;
  const share = (c) => { const f = n ? res.count[c] / n : 0; return f <= 0 ? '' : f < 0.01 ? '<1%' : Math.round(f * 100) + '%'; };
  const present = (c) => res.count[c] > 0;
  let body;
  if (min) {
    body = '<div class="cry min">' + CRYSTALS.map((c, i) => present(i + 1) ? `<button class="cr${only === i + 1 ? ' sel' : ''}" data-c="${i + 1}" title="${c.label}" aria-label="${c.label}" aria-pressed="${only === i + 1}">${iconSvg(c.key, c.color, 26)}</button>` : '').join('') + (n ? '' : '<span class="cnone">No snow at this time</span>') + '</div>';
  } else {
    body = '<div class="cry">' + CRYSTALS.map((c, i) => {
      const k = i + 1;
      return `<button class="cr${present(k) ? '' : ' absent'}${only === k ? ' sel' : ''}" data-c="${k}" title="${c.label}: ${c.where.replace(/"/g, '&quot;')}" aria-pressed="${only === k}">${iconSvg(c.key, c.color, 24)}<span class="cn">${c.label}</span><span class="cp">${share(k)}</span></button>`;
    }).join('') + '</div>';
  }
  const head = `<div class="lt"><span>${spec.label}</span><span class="lbtns noexport"><button class="lmin noexport" id="lgMin" aria-label="${min ? 'Expand legend' : 'Collapse legend'}" aria-expanded="${!min}">${min ? '&#9652;' : '&#9662;'}</button>${lgHideBtn()}</span></div>`;
  const hint = min ? '' : `<div class="lnote">${n ? 'Share of snow cells. Click a class to show only it.' : 'No snow at this time.'}</div>`;
  box.innerHTML = head + body + hint + coverageNote(res, spec) + legendExtras(spec);
  box.classList.add('interactive');
}
// Under every legend: a key for the overlay lines that are on and, on the squall map, the chips that switch the companion lines on and off (the chips are for the screen; the GIF export leaves them out).
function legendExtras(spec) {
  let h = '';
  const keys = overlayKeys(spec);
  if (keys.length) {
    h += '<div class="lkey">' + keys.map((k) => {
      const sp = productSpec(k), st = overlayStyle(k), sq = S.product === 'v_snsq' && SQUALL_BY[k], lv = sp.contours.map((c) => c[1]);
      const sw = Math.max(2, st.width || 1.6), da = st.dash && st.dash.length ? ` stroke-dasharray="${st.dash.map((d) => Math.max(1, d * 0.9)).join(' ')}"` : '';
      return `<div><svg class="lksw" width="30" height="8" viewBox="0 0 30 8" aria-hidden="true"><line x1="0" y1="4" x2="30" y2="4" stroke="${st.color || '#111'}" stroke-width="${sw}"${da}/></svg><span>${sq ? sq.name : sp.label}${sp.unit && sp.unit !== 'type' ? ' (' + sp.unit + ')' : ''}${lv.length && lv.length <= 4 ? ': ' + lv.join(' · ') : ''}</span></div>`;
    }).join('') + '</div>';
  }
  if (S.product === 'v_snsq') {
    h += '<div class="lgchips noexport"><span>Overlay lines</span>' + SQUALL_LINES.filter((o) => productSpec(o.key) && productSpec(o.key).contours).map((o) =>
      `<button type="button" class="lgchip${S.sqLines[o.key] ? ' on' : ''}" data-k="${o.key}" aria-pressed="${!!S.sqLines[o.key]}" title="${o.name}">${o.short}</button>`).join('') + '</div>';
  }
  return h;
}
const legendNote = (spec) => spec.kind === 'prob' ? `<div class="lnote">Grid cell · ${spec.members.length > 1 ? spec.members.length + ' ratio methods per model' : 'one QPF member per model'} · not calibrated</div>` : spec.legendNote ? `<div class="lnote">${spec.legendNote}</div>` : '';
function coverageNote(res, spec) {
  const notes = [];
  if (S.mode === 'diff' && !CAT_KINDS.has(res.kind)) notes.push('Positive: RRFS higher than HRRR');
  if ((S.mode === 'diff') && CAT_KINDS.has(res.kind)) notes.push('Difference not defined for type maps; showing the blend');
  const av = res.avail || {};
  for (const m of MODELS) {
    const b = buildState(m), i = frameAt(m, S.ti);
    if (!b || (S.mode === 'hrrr' && m !== 'hrrr') || (S.mode === 'rrfs' && m !== 'rrfs')) continue;
    if (i !== undefined && S.man.models[m].frames[i].run && S.man.models[m].frames[i].run !== S.man.models[m].base) notes.push(`${MLABEL[m]} at this time comes from its ${frameLabel(m, i).replace(MLABEL[m] + ' ', '').replace(/ f\d+$/, '')} run: the newer run has not published this hour yet`);
    else if (!b.done && i === undefined) notes.push(`${MLABEL[m]} ${cycleLabel(m).split(' ')[1]} run has only reached f${String(b.n - 1).padStart(2, '0')} so far`);
  }
  if (S.mode === 'blend' || S.mode === 'diff') {
    if (!av.hrrr && av.rrfs) notes.push('HRRR has no data at this time: showing RRFS only');
    if (!av.rrfs && av.hrrr) notes.push('RRFS has no data at this time: showing HRRR only');
  } else if (!av[S.mode]) notes.push(MLABEL[S.mode] + ' has no data at this time');
  if (res.kind === 'scalar' && TOTAL_KINDS.has(spec.kind)) {
    const tr = [];
    for (const m of MODELS) if (res[m === 'hrrr' ? 'H' : 'R'] && res[m === 'hrrr' ? 'H' : 'R'].truncated) tr.push(MLABEL[m]);
    const en = [];
    for (const m of MODELS) { const f = res[m === 'hrrr' ? 'H' : 'R']; if (f && f.ended) en.push(frameLabel(m, S.man.models[m].frames.length - 1).replace(MLABEL[m] + ' ', MLABEL[m] + ' (') + ')'); }
    if (en.length) notes.push(en.join(' and ') + (en.length > 1 ? ' forecasts end' : ' forecast ends') + ' before this time: ' + (spec.kind !== 'runmax' && (spec.hrs || S.accum !== 'run') ? 'its total counts only the hours of the window it has' : 'its run total stays at the final value'));
    if (tr.length) notes.push(tr.join(' and ') + (tr.length > 1 ? ' have' : ' has') + (spec.hrs ? ` fewer than ${spec.hrs} h of forecast at this time` : ' fewer forecast hours than the window') + ': total covers the hours it has');
    if (MODELS.some((m) => { const f = res[m === 'hrrr' ? 'H' : 'R']; return f && f.aligned; })) {
      const later = MODELS.map((m) => S.man.models[m]).filter(Boolean).reduce((a, b) => (Date.parse(a.cycle) >= Date.parse(b.cycle) ? a : b));
      notes.push(`Different runs (${MODELS.map(cycleLabel).join(', ')}): both totals count from the later run's start, ${zhour(Date.parse(later.cycle))} ${new Date(later.cycle).getUTCMonth() + 1}/${new Date(later.cycle).getUTCDate()}, so they cover the same hours`);
    }
  }
  return notes.length ? `<div class="cov">${notes.join('<br>')}</div>` : '';
}
function crystalTable() {
  return '<details class="ctab"><summary>Where each class forms</summary>' + CRYSTALS.map((c) => `<div class="crow">${iconSvg(c.key, c.color, 30)}<div><b>${c.label}</b><br>${c.where}</div></div>`).join('') + '</details>';
}
function updateAbout(spec) {
  const kindNote = {
    runmax: 'Computed for each model from its own hourly gusts, then blended like any other map (the weighted mean of the two highest gusts, or the higher or lower of them with the blend method). It does not use the Window menu: it always runs from the start of the forecast. If the two models are on different cycles, both start from the later run so they cover the same hours.',
    precip: spec.hrs ? `Sum of the hourly model output for the ${spec.hrs} hours ending at the valid time. The Window menu does not apply to this product.` : 'Totals are the sum of hourly model output over the period set in the Window menu.',
    snsq: 'Computed for each model at the valid time from its 0-2 km humidity, theta-e and wind, then blended. Not limited to precipitation, as in the NWS Burlington maps, and hidden below 0.1. It has no lift term in it: it says where the air is moist, unstable and fast, not where something is lifting it. The black lines (switch them under the legend) add that: the low-level convergence line, where the wind near the ground piles together, is the one to read first (on by default; contours at 4, 8 and 12); 700 hPa lift and the hourly maximum updraft show how much of it reaches up, and surface CAPE, the theta-e fall and the surface-700 hPa lapse rate show the instability. Sea-level pressure and its 3 h change (isallobars, off by default) show the pressure rise/fall couplet that NWS Burlington looks for along a squall line. The original index was calibrated on a coarser reanalysis, and high-resolution models give higher values. The frontogenesis lines are at the end of the list: the model\'s frontogenesis is a broader, mid-level signal, and on the test hours it did not line up with the high-SNSQ areas.',
    ltgidx: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the minimum precip rate (Display menu). An uncalibrated screening index: it ranks where lightning is more or less plausible and is not a probability or a flash rate.',
    tsnow: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the minimum precip rate (Display menu) and the type is snow. An uncalibrated screening index: it ranks where thundersnow is more or less plausible and is not a probability.',
    snowlik: 'Computed for each model at the valid time, then blended. Drawn only where the model has precipitation at or above the minimum precip rate (Display menu).',
    type: 'Each model votes with its own precipitation type; the blend weights the votes. Drawn only where a model has precipitation.',
    cat: 'Each model votes with its own precipitation flags; the blend weights the votes. Drawn only where a model has precipitation.',
    ratio: 'Computed over the period set in the Window menu, then blended. Blank where less than 0.01 in fell as snow.',
    spread: 'Computed over the period set in the Window menu, from each method separately, then blended.',
    ens: 'Computed for each model over the period set in the Window menu from its members, then pooled for the blend. Drawn at the same steps as the totals.',
    prob: 'Computed for each model over the period set in the Window menu: each member says yes or no at each grid cell, the share of yes votes is the probability, and the two models are blended. Drawn from 5%. Difference mode shows RRFS minus HRRR in percentage points.',
    crystal: 'Each model classifies its own column; where they differ the model with the larger blend weight names the class (a tie goes to the newer run). Difference mode shows the blend. Shares in the legend count the cells with snow over the whole model domain.',
    ptrefl: 'Reflectivity is blended like any scalar; the type is the blended Revised Bourgouin vote. Drawn at 9 dBZ and above, with the WeatherBELL-style color tables.',
  }[spec.kind] || '';
  $('#about').innerHTML = `<p class="why"><b>${spec.label}</b>${spec.unit && spec.unit !== 'type' ? ' (' + spec.unit + ')' : ''}</p>` +
    (spec.why ? `<p class="why">${spec.why}</p>` : '') + (kindNote ? `<p class="note">${kindNote}</p>` : '') + (spec.kind === 'crystal' ? crystalTable() : '');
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
// "HRRR f09" for an hour of the model's newest run, "HRRR 06Z f09" for one filled in from the run before it
function frameLabel(m, i) {
  const mi = S.man.models[m], f = mi.frames[i], pad = String(f.fh).padStart(2, '0');
  return f.run && f.run !== mi.base ? `${MLABEL[m]} ${String(runInfo(f.run).cycle.slice(11, 13))}Z f${pad}` : `${MLABEL[m]} f${pad}`;
}
// the model's newest run has built `n` of its `planned + 1` hours; later hours of the page come from the run before it
const buildState = (m) => { const mi = S.man.models[m], r = mi && mi.runs && mi.runs[mi.base]; return r ? { n: r.n, last: r.planned, done: r.n >= r.planned + 1, filler: mi.frames.some((f) => f.run && f.run !== mi.base) } : null; };
function zhour(t) { return String(new Date(t).getUTCHours()).padStart(2, '0') + 'Z'; }
function updateTimeLabel() {
  const t = S.times[S.ti];
  if (t == null) return;
  const d = new Date(t);
  const loc = d.toLocaleString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', timeZoneName: 'short' });
  const fh = (m) => { const i = frameAt(m, S.ti); return i === undefined ? '' : frameLabel(m, i); };
  $('#timelabel').innerHTML = `<b>${loc}</b> <span class="zt">(${d.toISOString().slice(5, 10)} ${zhour(t)})</span><small>${[fh('hrrr'), fh('rrfs')].filter(Boolean).join(' · ')}</small>`;
  $('#rngTime').value = S.ti;
  hzMarkTime();
}
function setTime(i, fromUser) {
  S.ti = clamp(i | 0, 0, S.times.length - 1);
  $('#rngTime').value = S.ti;
  if (fromUser) stopPlay();
  renderSoon();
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
function posText(lat, lon, idx) {
  return `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}` + (S.terrain && idx >= 0 ? ` · ${Math.round(S.terrain[idx])} ft` : '');
}
// The text of the tooltip that follows the cursor: the value of the grid cell under it, for the model(s) the map is showing.
function tipHTML(lat, lon, idx) {
  const spec = productSpec(S.product), res = S.cur, pos = `<div class="tp">${posText(lat, lon, idx)}</div>`;
  if (idx < 0) return '<div class="tv">Outside the model area</div>' + pos;
  if (!res) return '<div class="tv">Loading…</div>' + pos;
  const both = S.mode === 'blend' || S.mode === 'diff', head = `<div class="tt">${productTitle(spec)}</div>`;
  const row = (cls, name, val) => `<div class="tr"><span class="${cls}">${name}</span><span>${val}</span></div>`;
  let body = '';
  if (res.kind === 'type' || res.kind === 'ptrefl') {
    const parts = ['Rain', 'Snow', 'Sleet', 'Freezing rain'].map((n, k) => [n, res.P[k][idx]]).filter((p) => p[1] >= 0.05).sort((a, b) => b[1] - a[1]);
    body = parts.length ? `<div class="tv">${parts[0][0]} ${Math.round(parts[0][1] * 100)}%</div>` + parts.slice(1).map((p) => `<div class="tr"><span>${p[0]}</span><span>${Math.round(p[1] * 100)}%</span></div>`).join('') : '<div class="tv">No precipitation</div>';
    if (res.kind === 'ptrefl' && res.Z && res.Z[idx] === res.Z[idx]) body += `<div class="tr"><span>Reflectivity</span><span>${Math.round(res.Z[idx])} dBZ</span></div>`;
  } else if (res.kind === 'crystal') {
    const nm = (c) => (c ? CRYSTALS[c - 1].label : 'No snow'), dot = (c) => `<i style="background:${c ? CRYSTALS[c - 1].color : 'transparent'}"></i>`, b = res.C[idx];
    body = `<div class="tv">${dot(b)}${nm(b)}</div>`;
    if (both) body += row('th', 'HRRR', res.Hc ? nm(res.Hc[idx]) : '—') + row('tq', 'RRFS', res.Rc ? nm(res.Rc[idx]) : '—');
  } else {
    const h = res.H ? res.H[idx] : NaN, r = res.R ? res.R[idx] : NaN, b = res.B ? res.B[idx] : NaN;
    body = `<div class="tv">${S.mode === 'diff' && b > 0 ? '+' : ''}${fmtVal(spec, b)}</div>`;
    if (both) body += row('th', 'HRRR', fmtVal(spec, h)) + row('tq', 'RRFS', fmtVal(spec, r));
    if (S.mode === 'diff') body += '<div class="tr"><small>RRFS minus HRRR</small></div>';
  }
  return head + body + pos;
}
let hoverLL = null, hoverPt = null, tipTouch = false, tipTimer = 0;
function placeTip() {
  const tip = $('#tip'), wrap = $('#mapwrap'), W = wrap.clientWidth, H = wrap.clientHeight, w = tip.offsetWidth, h = tip.offsetHeight, p = hoverPt;
  let x, y;
  if (tipTouch) { x = p.x - w / 2; y = p.y - h - 24; if (y < 8) y = p.y + 26; }           // a finger covers what is under it: show the card above the tap
  else { x = p.x + 16; y = p.y + 18; if (x + w > W - 8) x = p.x - 16 - w; if (y + h > H - 8) y = p.y - 14 - h; }
  x = clamp(x, 8, Math.max(8, W - w - 8)); y = clamp(y, 8, Math.max(8, H - h - 8));
  tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}
function refreshTip() {
  const tip = $('#tip');
  if (!hoverLL || !hoverPt) { tip.style.display = 'none'; return; }
  tip.innerHTML = tipHTML(hoverLL.lat, hoverLL.lng, cellAt(hoverLL.lat, hoverLL.lng));
  tip.style.display = 'block';
  placeTip();
}
function hideTip() { hoverLL = hoverPt = null; $('#tip').style.display = 'none'; }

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
    if (spec.kind === 'runmax') return cellValue(m, spec.src, fi, idx);
    return cellValue(m, spec.key, fi, idx);
  };
  const series = { hrrr: [], rrfs: [], blend: [] };
  for (const m of MODELS) {
    let cum = 0, peak = NaN;
    const hourly = [];                                   // [forecast hour, liquid or snow in that hour], for rolling totals
    for (let ti = 0; ti < S.times.length; ti++) {
      const fi = out[m][ti];
      if (fi !== fi) { series[m].push(NaN); continue; }
      let v = await val(m, fi);
      if (spec.kind === 'precip') {
        if (spec.hrs) { if (fi >= 1) hourly.push([fi, v]); v = hourly.reduce((s, h) => (h[0] > fi - spec.hrs && h[0] <= fi ? s + h[1] : s), 0); }
        else { if (fi >= 1) cum += v; v = cum; }
      } else if (spec.kind === 'runmax') {          // the highest value so far; nothing before the first forecast hour
        if (fi >= 1 && v === v && !(peak >= v)) peak = v;
        v = peak;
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
function getSounding(rid, fh) {
  const ck = rid + '.' + fh;
  if (sndCache.has(ck)) return sndCache.get(ck);
  const pr = (async () => {
    const sm = S.man.sounding;
    if (!sm) throw new Error('no sounding data');
    const r = await fetch(DATA + rid + '.snd.' + String(fh).padStart(2, '0') + '.bin?v=' + encodeURIComponent(fileToken(rid, 'snd', 0)));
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
// Time axis for the point charts, in the viewer's local time: the hour under a gridline at a step that keeps the labels apart, then a second row with the day and date under the span of each
// day, and a stronger line at every midnight.
function drawTimeAxis(ctx, o) {
  const w = o.x1 - o.x0, span = (o.t1 - o.t0) || 1, hrs = span / HOUR, X = (t) => o.x0 + (t - o.t0) / span * w;
  const step = [1, 2, 3, 6, 12, 24].find((q) => q * w / hrs >= 24) || 24;
  ctx.save();
  ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; ctx.textBaseline = 'top'; ctx.textAlign = 'center'; ctx.lineWidth = 1;
  const h0 = new Date(o.t0); h0.setMinutes(0, 0, 0);
  for (let t = h0.getTime(); t <= o.t1; t += HOUR) {
    if (t < o.t0) continue;
    const hr = new Date(t).getHours();
    if (hr % step) continue;
    ctx.strokeStyle = o.grid; ctx.globalAlpha = 1; ctx.beginPath(); ctx.moveTo(X(t), o.yTop); ctx.lineTo(X(t), o.yBot); ctx.stroke();
    ctx.fillStyle = o.fg; ctx.globalAlpha = 0.85; ctx.fillText(String(hr).padStart(2, '0'), X(t), o.yLab);
  }
  const rowY = o.yLab + 14;
  const day = new Date(o.t0); day.setHours(0, 0, 0, 0);
  ctx.globalAlpha = 1;
  for (; day.getTime() <= o.t1; day.setDate(day.getDate() + 1)) {
    const nx = new Date(day); nx.setDate(nx.getDate() + 1);
    const a = Math.max(day.getTime(), o.t0), b = Math.min(nx.getTime(), o.t1);
    if (day.getTime() > o.t0) { ctx.strokeStyle = o.fg; ctx.globalAlpha = 0.55; ctx.beginPath(); ctx.moveTo(X(day.getTime()), o.yTop); ctx.lineTo(X(day.getTime()), rowY + 12); ctx.stroke(); ctx.globalAlpha = 1; }
    const full = `${GIF_DOW[day.getDay()]} ${day.getMonth() + 1}/${day.getDate()}`, short = `${day.getMonth() + 1}/${day.getDate()}`, room = X(b) - X(a) - 6;
    const txt = ctx.measureText(full).width <= room ? full : ctx.measureText(short).width <= room ? short : '';
    if (txt) { ctx.fillStyle = o.fg; ctx.font = 'bold 10.5px "DejaVu Sans", Arial, sans-serif'; ctx.fillText(txt, (X(a) + X(b)) / 2, rowY); ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; }
  }
  ctx.restore();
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
    try { const q = srcOf(m, i), pr = sndProfile(await getSounding(q.rid, q.fh), pt.idx); if (pr) profs.push({ m, pr }); } catch (e) { /* model has no sounding at this time */ }
  }
  if (S.point !== pt) return;
  if (!profs.length) { msg('No model sounding at this point and time.'); return; }
  const pbot = 1050, ptop = 500, SK = 45, TX0 = -32, TX1 = 28, L0 = 30, R0 = profs.length > 1 ? 58 : 34, BH = 25, T0 = 10 + profs.length * (BH + 3), B0 = 40, w = W - L0 - R0, h = H - T0 - B0;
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
  for (const p of [1000, 925, 850, 800, 750, 700, 650, 600, 550]) { ctx.beginPath(); ctx.moveTo(L0, Y(p)); ctx.lineTo(L0 + w, Y(p)); ctx.stroke(); }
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
  for (const p of [1000, 925, 850, 800, 750, 700, 650, 600, 550, 500]) ctx.fillText(String(p), L0 - 3, Y(p));
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let t = -30; t <= 30; t += 5) { const x = X(t, pbot); if (x > L0 + 4 && x < L0 + w - 4) { ctx.globalAlpha = t % 10 ? 0.7 : 1; ctx.fillText(t === 0 ? '0°C' : String(t), x, H - B0 + 4); } }
  ctx.globalAlpha = 1; ctx.textAlign = 'right'; ctx.fillText('\u00b0C at 1050 hPa', L0 + w, H - B0 + 15); ctx.textAlign = 'center';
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
// crystal class at the clicked point for every hour: one row per model and one for the blend, each hour a box in the class color with the icon in it when the box is wide enough
async function drawCrystalStrip(pt, ctx, W, H, fg, grid) {
  const nT = S.times.length, w = weights(), cyc = MODELS.map((m) => { const mi = S.man.models[m]; return mi ? Date.parse(mi.cycle) || 0 : 0; }), tie = cyc[1] > cyc[0] ? 1 : 0;
  const rows = { hrrr: new Uint8Array(nT), rrfs: new Uint8Array(nT), blend: new Uint8Array(nT) }, has = { hrrr: false, rrfs: false };
  ctx.fillStyle = fg; ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; ctx.fillText('Loading…', 10, 16);
  try {
    for (const m of MODELS) {
      if (!S.man.models[m]) continue;
      const jobs = [];
      for (let ti = 0; ti < nT; ti++) {
        const fi = frameAt(m, ti);
        if (fi === undefined) continue;
        has[m] = true;
        jobs.push(Promise.all([cellValue(m, 'cry', fi, pt.idx), cellValue(m, 'qpf', fi, pt.idx), cellValue(m, 'rb_sn', fi, pt.idx), S.cryMix ? cellValue(m, 'rb_pl', fi, pt.idx) : 0]).then(([c, q, s, l]) => {
          c = Math.round(c);
          rows[m][ti] = c > 0 && q >= S.thr - 1e-6 && snowOK(s, l) ? c : 0;
        }));
      }
      await Promise.all(jobs);
    }
  } catch (e) { ctx.clearRect(0, 0, W, H); ctx.fillText('Could not load the crystal series', 10, 16); return; }
  if (S.point !== pt) return;
  for (let ti = 0; ti < nT; ti++) rows.blend[ti] = crystalVote(has.hrrr ? rows.hrrr[ti] : 0, has.rrfs ? rows.rrfs[ti] : 0, w[0], w[1], tie);
  ctx.clearRect(0, 0, W, H);
  const L0 = 46, R0 = 8, T0 = 14, B0 = 44, gw = W - L0 - R0, names = S.mode === 'blend' || S.mode === 'diff' ? ['hrrr', 'rrfs', 'blend'] : [S.mode], rh = Math.min(38, (H - T0 - B0) / names.length - 4);
  const t0 = S.times[0], t1 = S.times[nT - 1] || t0 + 1, bw = Math.max(1, gw / nT), X = (ti) => L0 + (nT > 1 ? ti / nT * gw : 0);
  ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
  names.forEach((m, r) => {
    const y = T0 + r * (rh + 4);
    ctx.fillStyle = fg; ctx.fillText(m === 'blend' ? 'Blend' : MLABEL[m], L0 - 5, y + rh / 2);
    for (let ti = 0; ti < nT; ti++) {
      const c = rows[m][ti];
      if (m !== 'blend' && !has[m]) continue;
      if (!c) { ctx.fillStyle = 'rgba(128,128,128,.18)'; ctx.fillRect(X(ti), y, bw, rh); continue; }
      ctx.fillStyle = CRYSTALS[c - 1].color; ctx.fillRect(X(ti), y, bw, rh);
    }
  });
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  drawTimeAxis(ctx, { x0: L0, x1: L0 + gw, t0, t1, yTop: T0, yBot: T0 + names.length * (rh + 4), yLab: T0 + names.length * (rh + 4) + 3, fg, grid });
  ctx.strokeStyle = fg; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(X(S.ti) + bw / 2, T0 - 3); ctx.lineTo(X(S.ti) + bw / 2, T0 + names.length * (rh + 4)); ctx.stroke();
  const nm = (c) => (c ? CRYSTALS[c - 1].label : 'no snow'), ti = S.ti;
  $('#pointInfo').innerHTML = (names.includes('hrrr') ? `<span class="c-hrrr"><b>HRRR</b> ${has.hrrr ? nm(rows.hrrr[ti]) : '—'}</span> &nbsp; ` : '') + (names.includes('rrfs') ? `<span class="c-rrfs"><b>RRFS</b> ${has.rrfs ? nm(rows.rrfs[ti]) : '—'}</span> &nbsp; ` : '') + (names.includes('blend') ? `<b>Blend</b> ${nm(rows.blend[ti])} &nbsp; ` : '') + '<small>hours are local time; grey = no snow</small>';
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
  if (spec.kind === 'crystal') return drawCrystalStrip(pt, ctx, W, H, fg, grid);
  if (CAT_KINDS.has(spec.kind) || spec.kind === 'ratio' || spec.kind === 'spread' || spec.kind === 'prob' || spec.kind === 'ens') {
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
  if (spec.kind === 'precip' || spec.kind === 'runmax') lo = 0;
  if (spec.kind === 'snowlik' || spec.kind === 'tsnow' || spec.kind === 'ltgidx') { lo = 0; hi = Math.max(hi, 100); }
  if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
  const padv = (hi - lo) * 0.08; hi += padv; if (spec.kind !== 'precip' && spec.kind !== 'runmax') lo -= padv;
  const unit = spec.unit && spec.unit !== 'type' ? spec.unit : '', L0 = unit ? 52 : 40, R0 = 8, T0 = 14, B0 = 46, w = W - L0 - R0, h = H - T0 - B0;
  const t0 = S.times[0], t1 = S.times[S.times.length - 1] || t0 + 1;
  const X = (t) => L0 + (t - t0) / (t1 - t0 || 1) * w, Y = (v) => T0 + (1 - (v - lo) / (hi - lo)) * h;
  ctx.font = '10.5px "DejaVu Sans", Arial, sans-serif'; ctx.fillStyle = fg; ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  { const { vs, step } = niceTicks(lo, hi, Math.max(3, Math.floor(h / 22)));          // round values about every 22 px
    for (const v of vs) { const y = Y(v); ctx.beginPath(); ctx.moveTo(L0, y); ctx.lineTo(W - R0, y); ctx.stroke(); ctx.fillText(tickLabel(v, step), L0 - 4, y); }
    if (unit) { ctx.save(); ctx.translate(11, T0 + h / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(unit, 0, 0); ctx.restore(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; } }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  drawTimeAxis(ctx, { x0: L0, x1: W - R0, t0, t1, yTop: T0, yBot: T0 + h, yLab: T0 + h + 4, fg, grid });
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
  ctx.fillText(spec.label + (spec.kind === 'precip' ? (spec.hrs ? ` (rolling ${spec.hrs} h total)` : ' (cumulative)') : spec.kind === 'runmax' ? ' (highest so far)' : '') + (spec.unit ? ' ' + spec.unit : ''), L0 + 4, 1);
  const cur = (a) => { const v = a[S.ti]; return v === v ? fmtVal(spec, v) : '—'; };
  $('#pointInfo').innerHTML = `<span class="c-hrrr"><b>HRRR</b> ${cur(series.hrrr)}</span> &nbsp; <span class="c-rrfs"><b>RRFS</b> ${cur(series.rrfs)}</span>` + (S.mode === 'blend' ? ` &nbsp; <b>Blend</b> ${cur(series.blend)}` : '') + ' &nbsp; <small>hours are local time</small>';
}

// ================================================================================== winter hazard flags
// <hazard-block>
// Flags impactful winter weather that shows up at any hour of the forecast. The page reads every forecast hour of a dozen stored fields once, in the background, and keeps for each hour and each
// 8 x 8 cell block (24 km) the worst value of every hazard metric (highest, or lowest for wind chill and visibility), except the amounts that add up over hours (snowfall, freezing rain, ice),
// where a block's value is the 95th percentile of its cells so that a one-cell spike does not set the flag. Nothing is kept per cell, so the flags follow the map view, the model menu and
// the blend weight with no further downloads. The levels are rules of thumb loosely based on criteria the National Weather Service uses in the Northeast: "worth a look" in a model hour, not a warning.
const HZ_B = 8;
const HZ_PCT = 0.95;         // a block's snowfall, freezing rain and ice is this percentile of its cells: at most (1 - HZ_PCT) of them are higher (the 4th highest of 64), so a narrow band of 4 or more cells still counts but one to three cells do not
const HZ_LEVELS = ['', 'Notable', 'Significant', 'Major', 'Extreme'];
const HZ_GROUPS = [
  { key: 'snow', name: 'Snowfall' }, { key: 'blizz', name: 'Blizzard' }, { key: 'squall', name: 'Snow squall' }, { key: 'ice', name: 'Freezing rain' }, { key: 'flash', name: 'Flash freeze' },
  { key: 'gust', name: 'Wind gusts' }, { key: 'wind', name: 'Strong wind' }, { key: 'chill', name: 'Wind chill' }, { key: 'vis', name: 'Low visibility' }, { key: 'fzdz', name: 'Freezing drizzle' },
];
// tiers: [level, threshold]. A metric reaches a level at or above the threshold (at or below it where low is set). prod is the product the page shows when the flag is clicked.
// ctx metrics have no tiers; they only add context to the flag of their group.
const HZ_METRICS = [
  { key: 'snow12', group: 'snow', label: 'Snowfall in 12 h', tiers: [[1, 3], [2, 6], [3, 12], [4, 18]], fmt: (v) => v.toFixed(1) + ' in/12 h', prod: 'v_sn12', needs: ['snow_le', 'slr'] },
  { key: 'snowrate', group: 'snow', label: 'Snowfall rate', tiers: [[2, 1], [3, 2]], fmt: (v) => v.toFixed(1) + ' in/h', prod: 'v_sn1', needs: ['snow_le', 'slr'] },
  { key: 'snowtot', group: 'snow', label: 'Run total to the end of the forecast', ctx: true, tiers: [], fmt: (v) => v.toFixed(1) + ' in', prod: 'v_snow', needs: ['snow_le', 'slr'] },
  { key: 'blizz', group: 'blizz', label: 'Blizzard conditions in a row', tiers: [[2, 1], [3, 3]], fmt: (v) => Math.round(v) + ' h', prod: 'v_blizz', needs: ['vis', 'gust'] },
  { key: 'snsq', group: 'squall', label: 'Snow squall parameter', tiers: [[1, 1], [2, 2], [3, 3]], fmt: (v) => 'SNSQ ' + v.toFixed(1), prod: 'v_snsq', needs: ['sq_rh', 'sq_dthe', 'sq_wind', 'tw2m', 'qpf'] },
  { key: 'zrl', group: 'ice', label: 'Freezing rain in 24 h (liquid)', tiers: [[1, 0.01]], fmt: (v) => v.toFixed(2) + ' in liquid', prod: 'v_zi24', needs: ['zr_le'] },
  { key: 'ice', group: 'ice', label: 'Flat ice in 24 h (estimate)', tiers: [[2, 0.1], [3, 0.25], [4, 0.5]], fmt: (v) => v.toFixed(2) + ' in ice', prod: 'v_ice24', needs: ['zr_ice'] },
  { key: 'flash', group: 'flash', label: '2 m temperature fall in 3 h', tiers: [[1, 10], [2, 15], [3, 25]], fmt: (v) => Math.round(v) + '°F in 3 h', prod: 't2m', needs: ['t2m', 'qpf'] },
  { key: 'gust', group: 'gust', label: 'Wind gust', beau: true, tiers: [[1, 46], [2, 58], [3, 74]], fmt: (v) => Math.round(v) + ' mph', prod: 'gust', needs: ['gust'] },
  { key: 'wind', group: 'wind', label: 'Sustained wind (10 m)', beau: true, tiers: [[1, 31], [2, 40], [3, 58]], fmt: (v) => Math.round(v) + ' mph', prod: 'wind10', needs: ['wind10'] },
  { key: 'wchill', group: 'chill', label: 'Wind chill', low: true, tiers: [[1, -15], [2, -25], [3, -35]], fmt: (v) => Math.round(v) + '°F', prod: 'wchill', needs: ['t2m', 'wind10'] },
  { key: 'vis', group: 'vis', label: 'Visibility', low: true, tiers: [[2, 0.25], [3, 0.1]], fmt: (v) => v.toFixed(2) + ' mi', prod: 'vis', needs: ['vis'] },
  { key: 'fzdz', group: 'fzdz', label: 'Freezing drizzle rule (2 = met)', tiers: [[1, 2]], fmt: () => '', prod: 'fzdz', needs: ['fzdz'] },
];
// Wind scale tags (Beaufort / NWS marine wording) for the wind and gust hazards: gale force is 34-47 kt, storm force 48-63 kt, hurricane force 64 kt or more. Values are in mph, thresholds in knots.
const HZ_WIND_SCALE = [{ kt: 28, name: 'Near gale' }, { kt: 34, name: 'Gale force' }, { kt: 48, name: 'Storm force' }, { kt: 64, name: 'Hurricane force' }].map((o) => ({ ...o, mph: Math.round(o.kt * 1.15078) }));          // 28 kt = 32 mph, 34 kt = 39, 48 kt = 55, 64 kt = 74
const hzWindTag = (mph) => { let t = null; if (mph === mph) for (const o of HZ_WIND_SCALE) if (mph >= o.mph - 1e-6) t = o; return t; };
const HZ_NEEDS = [...new Set(HZ_METRICS.flatMap((m) => m.needs))];
const hzLevel = (m, v) => {
  if (v !== v) return 0;
  let lv = 0;
  for (const [l, t] of m.tiers) if ((m.low ? v <= t + 1e-6 : v >= t - 1e-6) && l > lv) lv = l;
  return lv;
};

// ---- blocks: every cell belongs to one B x B block; a block's centre decides whether it is in the map view
function hzMakeGeo(nx, ny, B, toLL) {
  const NBX = Math.ceil(nx / B), NBY = Math.ceil(ny / B), NB = NBX * NBY, N = nx * ny, blk = new Uint16Array(N), lat = new Float32Array(NB), lon = new Float32Array(NB);
  for (let j = 0; j < ny; j++) { const bj = Math.floor(j / B) * NBX, o = j * nx; for (let i = 0; i < nx; i++) blk[o + i] = bj + Math.floor(i / B); }
  const start = new Uint32Array(NB + 1), order = new Uint32Array(N);          // the cells of block b are order[start[b] .. start[b + 1]): what a percentile reads
  for (let c = 0; c < N; c++) start[blk[c] + 1]++;
  for (let b = 0; b < NB; b++) start[b + 1] += start[b];
  const fill = start.slice(0, NB);
  for (let c = 0; c < N; c++) order[fill[blk[c]]++] = c;
  for (let by = 0; by < NBY; by++) for (let bx = 0; bx < NBX; bx++) {
    const ci = bx * B + (Math.min(B, nx - bx * B) - 1) / 2, cj = by * B + (Math.min(B, ny - by * B) - 1) / 2, ll = toLL(ci, cj);
    lat[by * NBX + bx] = ll[0]; lon[by * NBX + bx] = ll[1];
  }
  return { nx, ny, B, NBX, NBY, NB, N, blk, lat, lon, order, start };
}
// the blocks in the view (bounds = {s, w, n, e}), padded by half a block so a block that only touches the view still counts; no bounds = the whole domain
function hzRegion(geo, bounds) {
  const out = [], pl = 0.11, po = 0.16;
  for (let b = 0; b < geo.NB; b++) {
    if (!bounds || (geo.lat[b] >= bounds.s - pl && geo.lat[b] <= bounds.n + pl && geo.lon[b] >= bounds.w - po && geo.lon[b] <= bounds.e + po)) out.push(b);
  }
  return Int32Array.from(out);
}

// ---- the CONUS: the flags count only blocks that hold land of the contiguous United States (the Great Lakes on the US side included). Blocks over open ocean or in Canada can still be outlined on the
// map, but they never reach the flags. "land" and "border" are the base map's Natural Earth land polygons and its US-Canada border line, as [lon, lat].
function hzRays(rings, lat0, lat1, n) {          // an even-odd inside test with the edges sorted into latitude bands, so a point only meets the few edges near its latitude
  const bands = Array.from({ length: n }, () => []), h = (lat1 - lat0) / n;
  for (const r of rings) for (let i = 0; i < r.length; i++) {
    const p = r[i], q = r[(i + 1) % r.length];
    if (p[1] === q[1]) continue;
    const lo = Math.max(0, Math.floor((Math.min(p[1], q[1]) - lat0) / h)), hi = Math.min(n - 1, Math.floor((Math.max(p[1], q[1]) - lat0) / h));
    for (let b = lo; b <= hi; b++) bands[b].push(p[0], p[1], q[0], q[1]);
  }
  return { bands, lat0, h, n };
}
function hzInside(ix, lon, lat) {
  const b = Math.floor((lat - ix.lat0) / ix.h);
  if (!(b >= 0 && b < ix.n)) return false;
  const e = ix.bands[b];
  let c = false;
  for (let k = 0; k < e.length; k += 4) {
    const y1 = e[k + 1], y2 = e[k + 3];
    if ((y1 > lat) !== (y2 > lat) && lon < (e[k + 2] - e[k]) * (lat - y1) / (y2 - y1) + e[k]) c = !c;
  }
  return c;
}
// 1 for every block that has US land in it: nine sample points per block must include one on land and on the US side of the border. The side of the border is "south of the border line",
// closed past its eastern end (the St. Croix River) by a line down the Passamaquoddy Bay boundary, so Lubec and Eastport count and Campobello and Grand Manan do not (approximate, to a few km).
function hzConusMask(geo, toLL, land, border) {
  const last = border[border.length - 1], first = border[0];
  const south = hzRays([border.concat([[last[0] + 0.326, last[1] - 0.399], [last[0] + 0.326, 15], [-130, 15], [-130, first[1]]])], 15, 60, 900), ground = hzRays(land, 15, 60, 900);
  const mask = new Uint8Array(geo.NB), F = [0.1, 0.5, 0.9];
  for (let b = 0; b < geo.NB; b++) {
    const bx = b % geo.NBX, by = (b / geo.NBX) | 0, i0 = bx * geo.B - 0.5, i1 = Math.min(geo.nx, bx * geo.B + geo.B) - 0.5, j0 = by * geo.B - 0.5, j1 = Math.min(geo.ny, by * geo.B + geo.B) - 0.5;
    scan: for (const fj of F) for (const fi of F) {
      const ll = toLL(i0 + (i1 - i0) * fi, j0 + (j1 - j0) * fj);
      if (hzInside(south, ll[1], ll[0]) && hzInside(ground, ll[1], ll[0])) { mask[b] = 1; break scan; }
    }
  }
  return mask;
}

// ---- the scan: one forecast hour of one model, every cell, reduced to one number per block per metric
const _hz = {};
const hzScratch = (name, Type, n) => { let a = _hz[name]; if (!a || a.length < n) a = _hz[name] = new Type(n); return a; };
function hzNewState(N) {
  return {
    snowRing: new Uint16Array(12 * N), snowSum: new Int32Array(N), snowCum: new Int32Array(N),          // hourly snow in hundredths of an inch, 12 h window, run total
    zlRing: new Uint8Array(24 * N), zlSum: new Int32Array(N), iceRing: new Uint8Array(24 * N), iceSum: new Int32Array(N),          // 24 h freezing rain and flat ice, in raw codes
    tRing: new Uint8Array(4 * N), qRing: new Uint8Array(6 * N), qSum: new Int32Array(N),          // 2 m temperature of the last 4 hours, liquid precipitation of the last 6
    run: new Uint8Array(N),          // consecutive hours of blizzard conditions
  };
}
function hzReduceRaw(row, f, blk, N, NB, isMax) {          // highest (or lowest) 8-bit code in each block, decoded
  const raw = f.raw, base = f.base, tmp = hzScratch('i16', Int16Array, NB);
  tmp.fill(isMax ? -1 : 32767, 0, NB);
  if (isMax) { for (let i = 0; i < N; i++) { const v = raw[base + i]; if (v !== 255 && v > tmp[blk[i]]) tmp[blk[i]] = v; } }
  else { for (let i = 0; i < N; i++) { const v = raw[base + i]; if (v !== 255 && v < tmp[blk[i]]) tmp[blk[i]] = v; } }
  for (let b = 0; b < NB; b++) { const t = tmp[b]; row[b] = t === -1 || t === 32767 ? NaN : t * f.sc + f.off; }
}
function hzRollRaw(ring, sum, W, f, N, fi) {          // sum of the last W hours of an 8-bit field (a missing value counts as zero)
  const raw = f.raw, base = f.base, so = (fi % W) * N;
  for (let i = 0; i < N; i++) { let v = raw[base + i]; if (v === 255) v = 0; const old = ring[so + i]; ring[so + i] = v; sum[i] += v - old; }
}
// each block's HZ_PCT percentile of a per-cell integer field, times mul / div: the (k + 1)th highest cell, k = the cells that may be higher (none in a block of fewer than 20 cells)
function hzBlockPct(out, vals, geo, mul, div) {
  const { order, start, NB } = geo, top = hzScratch('pctTop', Int32Array, geo.B * geo.B + 1);
  for (let b = 0; b < NB; b++) {
    const s0 = start[b], s1 = start[b + 1], k = Math.floor((1 - HZ_PCT) * (s1 - s0) + 1e-9);
    let m = 0;
    for (let p = s0; p < s1; p++) {          // keep the k + 1 highest values, highest first
      const v = vals[order[p]];
      if (m === k + 1 && v <= top[k]) continue;
      let q = m < k + 1 ? m++ : k;
      while (q > 0 && top[q - 1] < v) { top[q] = top[q - 1]; q--; }
      top[q] = v;
    }
    out[b] = div ? top[k] / div : top[k] * (mul || 1);
  }
}
// F maps a product key to {raw, base, sc, off} for this hour (base = where the hour starts in raw). M[key] holds the block values of every hour; a metric is scanned only if M has it.
// Frames must come in order, one model at a time: the rolling sums depend on it. snsqFn is the snow squall parameter of the map (rh %, theta-e change K, wind mph, 2 m wet-bulb F).
function hzProcessFrame(st, fi, F, M, geo, snsqFn) {
  const { N, NB, blk } = geo, row = (k) => M[k].subarray(fi * NB, (fi + 1) * NB);
  if (M.gust && F.gust) hzReduceRaw(row('gust'), F.gust, blk, N, NB, true);
  if (M.wind && F.wind10) hzReduceRaw(row('wind'), F.wind10, blk, N, NB, true);
  if (M.fzdz && F.fzdz) hzReduceRaw(row('fzdz'), F.fzdz, blk, N, NB, true);
  // snow: liquid that fell as snow times the Kuchera ratio, like the Snowfall map, as hundredths of an inch
  if (M.snow12 && F.snow_le && F.slr) {
    const a = F.snow_le, r = F.slr, ring = st.snowRing, sum = st.snowSum, cum = st.snowCum, so = (fi % 12) * N, ka = a.sc * 100;
    for (let i = 0; i < N; i++) {
      let q = 0;
      const sa = a.raw[a.base + i];
      if (sa !== 255 && sa > 0) { const rv = r.raw[r.base + i]; if (rv !== 255) { q = Math.round(sa * ka * (rv * r.sc + r.off)); if (q > 65535) q = 65535; } }
      const old = ring[so + i]; ring[so + i] = q;
      sum[i] += q - old;
      if (q) cum[i] += q;
    }
    hzBlockPct(row('snowrate'), ring.subarray(so, so + N), geo, 0, 100);
    hzBlockPct(row('snow12'), sum, geo, 0, 100);
    hzBlockPct(row('snowtot'), cum, geo, 0, 100);
  }
  if (M.zrl && F.zr_le) { hzRollRaw(st.zlRing, st.zlSum, 24, F.zr_le, N, fi); hzBlockPct(row('zrl'), st.zlSum, geo, F.zr_le.sc); }
  if (M.ice && F.zr_ice) { hzRollRaw(st.iceRing, st.iceSum, 24, F.zr_ice, N, fi); hzBlockPct(row('ice'), st.iceSum, geo, F.zr_ice.sc); }
  // flash freeze: 2 m temperature 33 F or warmer three hours ago, 30 F or colder now, a fall of at least 10 F, and 0.01 in of liquid in the last six hours to leave the roads wet
  if (M.flash && F.t2m && F.qpf) {
    const t = F.t2m, q = F.qpf, tr = st.tRing, qr = st.qRing, qs = st.qSum, t0 = (fi % 4) * N, tOld = ((fi + 1) % 4) * N, qo = (fi % 6) * N;
    const cold = Math.floor((30 - t.off) / t.sc + 1e-9), warm = Math.ceil((33 - t.off) / t.sc - 1e-9), minDrop = Math.ceil(10 / t.sc - 1e-9), wet = Math.ceil(0.01 / q.sc - 1e-9);
    const tm = hzScratch('i32a', Int32Array, NB);
    tm.fill(0, 0, NB);
    for (let i = 0; i < N; i++) {
      const tv = t.raw[t.base + i];
      let qv = q.raw[q.base + i]; if (qv === 255) qv = 0;
      const qsum = (qs[i] += qv - qr[qo + i]); qr[qo + i] = qv;
      const told = tr[tOld + i]; tr[t0 + i] = tv;
      if (fi >= 3 && tv !== 255 && told !== 255 && tv <= cold && told >= warm && told - tv >= minDrop && qsum >= wet) { const d = told - tv, b = blk[i]; if (d > tm[b]) tm[b] = d; }
    }
    const o = row('flash');
    for (let b = 0; b < NB; b++) o[b] = tm[b] * t.sc;
  }
  // snow squall parameter where the model has precipitation
  if (M.snsq && F.sq_rh && F.sq_dthe && F.sq_wind && F.tw2m && F.qpf) {
    const rh = F.sq_rh, dt = F.sq_dthe, wd = F.sq_wind, tw = F.tw2m, q = F.qpf, tm = hzScratch('f32a', Float32Array, NB);
    tm.fill(0, 0, NB);
    for (let i = 0; i < N; i++) {
      const qv = q.raw[q.base + i];
      if (qv === 0 || qv === 255) continue;
      const a = rh.raw[rh.base + i], d = dt.raw[dt.base + i], c = wd.raw[wd.base + i], w = tw.raw[tw.base + i];
      if (a === 255 || d === 255 || c === 255) continue;
      const v = snsqFn(a * rh.sc + rh.off, d * dt.sc + dt.off, c * wd.sc + wd.off, w === 255 ? NaN : w * tw.sc + tw.off), b = blk[i];
      if (v > tm[b]) tm[b] = v;
    }
    row('snsq').set(tm.subarray(0, NB));
  }
  // blizzard conditions (visibility of a quarter mile or less with gusts of 35 mph or more, the map's rule) counted in consecutive hours, and the lowest visibility
  if ((M.blizz || M.vis) && F.vis) {
    const v = F.vis, g = F.gust, run = st.run, cut = Math.floor(0.25 / v.sc + 1e-9), gmin = g ? Math.ceil((35 - g.off) / g.sc - 1e-9) : 0;
    const tv = hzScratch('i16', Int16Array, NB), tr = hzScratch('i32a', Int32Array, NB);
    tv.fill(32767, 0, NB); tr.fill(0, 0, NB);
    for (let i = 0; i < N; i++) {
      const vr = v.raw[v.base + i];
      if (vr === 255) { run[i] = 0; continue; }
      const b = blk[i];
      if (vr < tv[b]) tv[b] = vr;
      let on = false;
      if (g && vr <= cut) { const gr = g.raw[g.base + i]; on = gr !== 255 && gr >= gmin; }
      const r = on ? (run[i] < 255 ? run[i] + 1 : 255) : 0;
      run[i] = r;
      if (r > tr[b]) tr[b] = r;
    }
    if (M.vis) { const o = row('vis'); for (let b = 0; b < NB; b++) o[b] = tv[b] === 32767 ? NaN : tv[b] * v.sc + v.off; }
    if (M.blizz) { const o = row('blizz'); for (let b = 0; b < NB; b++) o[b] = tr[b]; }
  }
  // wind chill (NWS formula; 50 F or colder and wind of 3 mph or more)
  if (M.wchill && F.t2m && F.wind10) {
    const t = F.t2m, w = F.wind10, p16 = hzScratch('p16', Float32Array, 256), tm = hzScratch('f32a', Float32Array, NB);
    for (let r = 0; r < 256; r++) { const mph = r * w.sc + w.off; p16[r] = r < 255 && mph >= 3 ? Math.pow(mph, 0.16) : NaN; }
    tm.fill(Infinity, 0, NB);
    for (let i = 0; i < N; i++) {
      const tr = t.raw[t.base + i];
      if (tr === 255) continue;
      const T = tr * t.sc + t.off;
      if (T > 50) continue;
      const p = p16[w.raw[w.base + i]];
      if (p !== p) continue;
      const wc = 35.74 + 0.6215 * T - 35.75 * p + 0.4275 * T * p, b = blk[i];
      if (wc < tm[b]) tm[b] = wc;
    }
    const o = row('wchill');
    for (let b = 0; b < NB; b++) o[b] = tm[b] === Infinity ? NaN : tm[b];
  }
}

// ---- the summary: for every time step of the page's timeline, the worst value of each metric in the chosen blocks, blended like the map, then flagged by level.
// ctx = { nT, frameAt(model, ti), D: {hrrr: {M}, rrfs: {M}}, NB, region, mode, w, method }. In the Difference view the blend is used.
// one block's value from the two models, like the map: the weighted mean, or the larger / smaller of the two; a model without a value defers to the other
const hzMix = (a, c, method, w) => (a !== a ? c : c !== c ? a : method === 'max' ? (a > c ? a : c) : method === 'min' ? (a < c ? a : c) : a * (1 - w) + c * w);
// where one metric is flagged at one time step: every block that reaches a level, its blended value, and whether it is in the CONUS. ctx as for hzSummarize, plus regionAll (every block in view, in
// or out of the CONUS; defaults to region) and us (1 per block in the CONUS; none = all). level and the peak count only CONUS blocks, like the flags; levelAll counts every block drawn.
function hzWhere(ctx, key, ti) {
  const { D, NB, mode, w, method } = ctx, region = ctx.regionAll || ctx.region, m = HZ_METRICS.find((x) => x.key === key);
  const out = { m, blocks: [], levels: [], vals: [], inUs: [], level: 0, levelAll: 0, nUs: 0, peakB: -1, peakV: NaN };
  if (!m) return out;
  const useH = mode !== 'rrfs' && D.hrrr, useR = mode !== 'hrrr' && D.rrfs;
  const fh = useH ? ctx.frameAt('hrrr', ti) : undefined, fr = useR ? ctx.frameAt('rrfs', ti) : undefined;
  const A = fh !== undefined ? D.hrrr.M[key] : null, B = fr !== undefined ? D.rrfs.M[key] : null;
  if (!A && !B) return out;
  for (let r = 0; r < region.length; r++) {
    const b = region[r], v = hzMix(A ? A[fh * NB + b] : NaN, B ? B[fr * NB + b] : NaN, method, w), l = hzLevel(m, v);
    if (!l) continue;
    const us = !ctx.us || ctx.us[b] === 1;
    out.blocks.push(b); out.levels.push(l); out.vals.push(v); out.inUs.push(us ? 1 : 0);
    if (l > out.levelAll) out.levelAll = l;
    if (!us) continue;
    out.nUs++;
    if (l > out.level) out.level = l;
    if (out.peakB < 0 || (m.low ? v < out.peakV : v > out.peakV)) { out.peakB = b; out.peakV = v; }
  }
  return out;
}
function hzSummarize(ctx) {
  const { nT, D, NB, region, mode, w, method } = ctx, useH = mode !== 'rrfs' && D.hrrr, useR = mode !== 'hrrr' && D.rrfs;
  const have = HZ_METRICS.filter((m) => (D.hrrr && D.hrrr.M[m.key]) || (D.rrfs && D.rrfs.M[m.key]));
  const series = {};
  for (const m of have) series[m.key] = new Float32Array(nT).fill(NaN);
  for (let ti = 0; ti < nT; ti++) {
    const fh = useH ? ctx.frameAt('hrrr', ti) : undefined, fr = useR ? ctx.frameAt('rrfs', ti) : undefined;
    if (fh === undefined && fr === undefined) continue;
    for (const m of have) {
      const A = fh !== undefined ? D.hrrr.M[m.key] : null, B = fr !== undefined ? D.rrfs.M[m.key] : null;
      if (!A && !B) continue;
      let best = NaN;
      for (let r = 0; r < region.length; r++) {
        const b = region[r], a = A ? A[fh * NB + b] : NaN, c = B ? B[fr * NB + b] : NaN;
        const v = hzMix(a, c, method, w);
        if (v === v && (best !== best || (m.low ? v < best : v > best))) best = v;
      }
      series[m.key][ti] = best;
    }
  }
  const groups = [];
  HZ_GROUPS.forEach((g, order) => {
    const ms = have.filter((m) => m.group === g.key);
    if (!ms.length) return;
    const lv = new Uint8Array(nT), rows = ms.map((m) => {
      const s = series[m.key], o = { m, peak: NaN, peakTi: -1, level: 0, first: -1, last: -1, hours: 0 };
      for (let ti = 0; ti < nT; ti++) {
        const v = s[ti];
        if (v !== v) continue;
        if (o.peak !== o.peak || (m.low ? v < o.peak : v > o.peak)) { o.peak = v; o.peakTi = ti; }
        const l = hzLevel(m, v);
        if (l) { if (o.first < 0) o.first = ti; o.last = ti; o.hours++; if (l > o.level) o.level = l; if (l > lv[ti]) lv[ti] = l; }
      }
      if (m.beau) {          // the scale steps from the one that holds the metric's lowest level up, each with its first and last hour and its hours in the region
        const t0 = hzWindTag(m.tiers[0][1]), i0 = t0 ? HZ_WIND_SCALE.indexOf(t0) : 0;
        o.tags = HZ_WIND_SCALE.slice(i0).map((t) => {
          const x = { name: t.name, kt: t.kt, mph: t.mph, first: -1, last: -1, hours: 0 };
          for (let ti = 0; ti < nT; ti++) if (s[ti] >= t.mph - 1e-6) { if (x.first < 0) x.first = ti; x.last = ti; x.hours++; }
          return x;
        }).filter((x) => x.hours);
      }
      return o;
    });
    const tiered = rows.filter((o) => !o.m.ctx);
    let primary = tiered[0];
    for (const o of tiered) if (o.level > primary.level) primary = o;
    let first = -1, last = -1, hours = 0;
    for (let ti = 0; ti < nT; ti++) if (lv[ti]) { if (first < 0) first = ti; last = ti; hours++; }
    groups.push({ key: g.key, name: g.name, order, level: primary.level, primary, rows, lv, first, last, hours });
  });
  return { nT, groups };
}
// </hazard-block>

// ---- the page side: scan driver, toolbar text and the details panel
const HZ = { geo: null, D: { hrrr: null, rrfs: null }, state: 'idle', token: 0, done: 0, total: 0, failed: 0, res: null, region: null, regionAll: null, us: null, usState: 'wait', area: 'view', ok: false, focus: null };
const hzConn = () => navigator.connection || navigator.mozConnection || null;
const hzTick = () => new Promise((r) => setTimeout(r, 0));
const hzShort = (ti) => new Date(S.times[ti]).toLocaleString(undefined, { weekday: 'short', hour: 'numeric' });
const hzLong = (ti) => new Date(S.times[ti]).toLocaleString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric' });
const hzAvail = (m) => m.needs.every((k) => S.pby[k] && S.pby[k].dtype === 'u8' && S.pby[k].scale != null);

function hzInit() {
  const metrics = HZ_METRICS.filter(hzAvail);
  if (!metrics.some((m) => !m.ctx)) { $('#ctlHaz').hidden = true; return; }          // data from before these fields existed: leave the section out rather than fail
  HZ.ok = true;
  HZ.geo = hzMakeGeo(G.nx, G.ny, HZ_B, (ci, cj) => lamInv(G.x0 + ci * G.dx, G.y0 + cj * G.dx));
  hzUsInit();
  try { const a = localStorage.getItem('wxb-hzarea'); if (a === 'view' || a === 'domain') HZ.area = a; } catch (e) { /* private mode */ }
  $('#selHzArea').value = HZ.area;
  $('#hzNotes').innerHTML = hzNotesHtml(metrics);
  if (window.ResizeObserver) new ResizeObserver(() => hzFit()).observe($('#hzText'));
  const c = hzConn();
  if (c && (c.saveData || /^(slow-2g|2g)$/.test(c.effectiveType || ''))) { HZ.state = 'lean'; hzPaint(); return; }          // a data-saving connection: scan only when asked
  hzPaint();
  setTimeout(hzStart, 700);          // after the first map is on screen
}

async function hzStart() {
  if (!HZ.ok || HZ.state === 'scanning' || HZ.state === 'done') return;
  const token = ++HZ.token;
  HZ.state = 'scanning'; HZ.done = 0; HZ.failed = 0;
  try {
    const metrics = HZ_METRICS.filter(hzAvail), mods = MODELS.filter((m) => S.man.models[m] && S.man.models[m].frames.length), CH = S.man.chunk || 24, geo = HZ.geo, N = geo.N;
    const nF = {}, st = {};
    HZ.D = { hrrr: null, rrfs: null };
    HZ.total = 0;
    for (const m of mods) {
      nF[m] = S.man.models[m].frames.length; HZ.total += nF[m];
      const M = {};
      for (const mt of metrics) M[mt.key] = new Float32Array(nF[m] * geo.NB).fill(NaN);
      HZ.D[m] = { nF: nF[m], M };
      st[m] = hzNewState(N);
    }
    const keys = HZ_NEEDS.filter((k) => S.pby[k] && S.pby[k].dtype === 'u8');
    // a model's hours come from one or more runs; they are read in timeline order, one file (run, chunk) at a time, the models taking turns so both show up early
    const segs = {};
    for (const m of mods) {
      const mi = S.man.models[m]; segs[m] = [];
      mi.frames.forEach((f, i) => {
        const rid = f.run || mi.base, c = Math.floor(f.fh / CH), last = segs[m][segs[m].length - 1];
        if (last && last.rid === rid && last.c === c) last.f.push([i, f.fh]); else segs[m].push({ rid, c, f: [[i, f.fh]] });
      });
    }
    const nSeg = Math.max(...mods.map((m) => segs[m].length));
    for (let q = 0; q < nSeg; q++) {
      for (const m of mods) {
        const seg = segs[m][q];
        if (!seg) continue;
        const stacks = await Promise.all(keys.map((k) => hzLoad(seg.rid, k, seg.c)));
        if (token !== HZ.token) return;
        const have = {};
        keys.forEach((k, n) => { if (stacks[n]) have[k] = stacks[n]; else HZ.failed++; });
        for (const [fi, fh] of seg.f) {
          const F = {};
          for (const k of Object.keys(have)) { const sp = have[k].spec; F[k] = { raw: have[k].raw, base: (fh - seg.c * CH) * N, sc: sp.scale, off: sp.offset }; }
          hzProcessFrame(st[m], fi, F, HZ.D[m].M, geo, snsqValue);
          HZ.done++;
          await hzTick();          // let the map and the controls breathe between hours
          if (token !== HZ.token) return;
        }
        hzUpdate();
      }
    }
    HZ.state = 'done';
    hzUpdate();
  } catch (e) {
    console.error('hazard scan', e);
    if (token === HZ.token) { HZ.state = 'error'; hzPaint(); }
  }
}
// a chunk another part of the page has already decoded is reused; otherwise it is read without entering the page's cache
async function hzLoad(rid, key, c) {
  const ck = stackKey(rid, key, c);
  try { return stackCache.has(ck) && stackTok.get(ck) === fileToken(rid, key, c) ? await stackCache.get(ck) : await loadStack(rid, key, c); } catch (e) { return null; }
}

let hzTimer = 0;
// the CONUS limit needs the base map's land and border; the flags wait for it (it is usually there first), and without it they cover every block
function hzUsInit() {
  const g = window.BM && BM.geo;
  if (g === null) { BM.onGeo = hzUsInit; HZ.usState = 'wait'; return; }
  HZ.us = null; HZ.usState = 'none';
  if (g && g.land && g.border && g.border[0]) {
    try { HZ.us = hzConusMask(HZ.geo, (ci, cj) => lamInv(G.x0 + ci * G.dx, G.y0 + cj * G.dx), g.land, g.border[0]); HZ.usState = 'ok'; } catch (e) { console.warn(e); }
  }
  hzUpdate();
}
function hzUpdateSoon(ms) { clearTimeout(hzTimer); hzTimer = setTimeout(hzUpdate, ms == null ? 150 : ms); }
function hzBounds() {
  if (HZ.area !== 'view' || !map) return null;
  const b = map.getBounds();
  return { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() };
}
const hzCtx = () => ({ nT: S.times.length, frameAt: (m, ti) => frameAt(m, ti), D: HZ.D, NB: HZ.geo.NB, region: HZ.region, regionAll: HZ.regionAll, us: HZ.us, mode: S.mode, w: weights()[1], method: S.method });
function hzUpdate() {
  if (!HZ.ok || !HZ.geo) return;
  clearTimeout(hzTimer);
  if (HZ.done > 0 && S.times.length && HZ.usState !== 'wait') {
    HZ.regionAll = hzRegion(HZ.geo, hzBounds());
    HZ.region = HZ.us ? HZ.regionAll.filter((b) => HZ.us[b] === 1) : HZ.regionAll;          // the flags cover the CONUS part of the view
    HZ.res = hzSummarize(hzCtx());
  }
  hzPaint();
  if (openPop === 'haz') hzRenderPop();
  hzDrawFocus();
}

// ---- toolbar text: one chip per flagged hazard, the worst first, with its peak value and when that peak comes
const hzFlagged = () => (HZ.res ? HZ.res.groups.filter((g) => g.level > 0).sort((a, b) => b.level - a.level || a.order - b.order) : []);
const hzPeakText = (g) => (g.primary.peak === g.primary.peak ? g.primary.m.fmt(g.primary.peak) : '');
const hzTagName = (g) => { const t = g.primary.m.beau ? hzWindTag(g.primary.peak) : null; return t ? t.name : ''; };
function hzPaint() {
  const box = $('#hzText'), btn = $('#btnHaz');
  if (!box) return;
  const scanning = HZ.state === 'scanning', pct = HZ.total ? Math.round(100 * HZ.done / HZ.total) : 0;
  let html = '', summary = '';
  if (HZ.state === 'lean') { html = '<span class="hzmsg">Tap to scan the forecast for winter hazards</span>'; summary = 'Scan not started'; }
  else if (HZ.state === 'error') { html = '<span class="hzmsg">The hazard scan could not finish</span>'; summary = 'Scan failed'; }
  else {
    const pending = scanning || HZ.state === 'idle';          // idle: the scan starts in a moment, once the first map is up
    if (pending) html += `<span class="hzprog">${pct ? 'Scanning ' + pct + '%' : 'Scanning forecast\u2026'}</span>`;
    const res = HZ.res;
    if (res && HZ.regionAll && !HZ.regionAll.length) { html += '<span class="hzmsg">No model data in this view</span>'; summary = 'No model data in this view'; }
    else if (res && HZ.region && !HZ.region.length) { html += '<span class="hzmsg">This view is outside the CONUS, so nothing is flagged</span>'; summary = 'Outside the CONUS'; }
    else if (res) {
      const fl = hzFlagged();
      if (fl.length) {
        html += fl.map((g) => `<span class="hzchip l${g.level}">${g.name}${hzPeakText(g) ? ` <b>${hzPeakText(g)}</b>` : ''}${hzTagName(g) ? ` <em class="hztag">${hzTagName(g)}</em>` : ''} <small>${hzShort(g.primary.peakTi)}</small></span>`).join('');
        summary = fl.map((g) => `${g.name}: ${HZ_LEVELS[g.level]}${hzPeakText(g) ? ', peak ' + hzPeakText(g) : ''}${hzTagName(g) ? ' (' + hzTagName(g).toLowerCase() + ')' : ''}, ${hzLong(g.primary.peakTi)}`).join('\n');
      } else if (!pending) {
        html += `<span class="hzmsg">No impactful winter weather flagged through ${hzLong(S.times.length - 1)}</span>`;
        summary = 'Nothing flagged';
      } else html += '<span class="hzmsg">nothing flagged so far</span>';
    } else if (!pending) html += `<span class="hzmsg">${HZ.usState === 'wait' ? 'Loading the base map\u2026' : 'Hazard flags need model data'}</span>`;
  }
  html += '<span class="hzchip hzmore" hidden></span>';
  box.innerHTML = html;
  hzFit();
  const area = HZ.area === 'view' ? 'map view' : 'whole domain';
  btn.title = (summary ? summary + '\n' : '') + `(${area}; click for details)`;
  btn.setAttribute('aria-label', 'Winter hazards, ' + area + ': ' + (summary ? summary.replace(/\n/g, '; ') : (scanning ? 'scanning' : 'none')));
}
// chips that do not fit lose their times first, then the last ones are replaced by "+N more"
function hzFit() {
  const box = $('#hzText');
  if (!box) return;
  const chips = [...box.querySelectorAll('.hzchip:not(.hzmore)')], more = box.querySelector('.hzmore');
  if (!more) return;
  const over = () => box.scrollWidth > box.clientWidth + 1;
  box.classList.remove('compact', 'compact2');
  chips.forEach((c) => { c.hidden = false; });
  more.hidden = true;
  if (!over()) return;
  box.classList.add('compact');          // times go first, then the wind scale tags
  if (!over()) return;
  box.classList.add('compact2');
  if (!over()) return;
  more.hidden = false;
  let n = 0;
  for (let i = chips.length - 1; i >= 0 && over(); i--) { chips[i].hidden = true; n++; more.textContent = `+${n} more`; }
  if (!n) more.hidden = true;
}

// ---- details panel
const hzModeText = () => (S.mode === 'hrrr' ? 'HRRR' : S.mode === 'rrfs' ? 'RRFS' : (S.mode === 'diff' ? 'Blend (the difference view uses the blend)' : `Blend, ${wText(Math.round(S.w * 100))}`));
function hzNotesHtml(metrics) {
  const rows = metrics.filter((m) => !m.ctx).map((m) => {
    const cell = (l) => { const t = m.tiers.find((x) => x[0] === l); return t ? `<td>${m.key === 'fzdz' ? 'rule met' : (m.low ? '&le; ' : '&ge; ') + m.fmt(t[1])}</td>` : '<td>&ndash;</td>'; };
    return `<tr><th>${m.label}</th>${cell(1)}${cell(2)}${cell(3)}${cell(4)}</tr>`;
  }).join('');
  return `<table class="hztab"><tr><th></th><th>Notable</th><th>Significant</th><th>Major</th><th>Extreme</th></tr>${rows}</table>
    <p>Levels are rules of thumb loosely modeled on criteria the National Weather Service uses in the Northeast. They mark model hours worth a look; they are not warnings and not calibrated to observed impacts. Each value is the highest (lowest for wind chill and visibility) found in any 24 km block of the area, from the model chosen in the Model menu. Snowfall, freezing rain and ice are the exception: a block's value is the 95th percentile of its 64 cells (the 4th highest), so one to three spiky cells in the model do not set the flag, while a band a few cells wide still does. Mountain summits can flag wind and cold in nearly every storm: zoom in and the flags follow the view.</p>
    <p><b>Wind scale</b> (Beaufort / NWS marine wording) tags the wind and gust hazards: ${HZ_WIND_SCALE.map((t, i) => `${t.name.toLowerCase()} ${t.kt}${HZ_WIND_SCALE[i + 1] ? '&ndash;' + (HZ_WIND_SCALE[i + 1].kt - 1) : '+'} kt (${t.mph}${HZ_WIND_SCALE[i + 1] ? '&ndash;' + (HZ_WIND_SCALE[i + 1].mph - 1) : '+'} mph)`).join(', ')}. The tag follows the peak value of the hazard; it is separate from the flag's level, and a gust is tagged by its speed like a sustained wind.</p>
    <p><b>CONUS only:</b> the flags count only 24 km blocks that hold land of the contiguous United States (the Great Lakes on the US side included). Hazards in Canada or over the open ocean are never flagged, but <b>Show on map</b> still outlines them with dashed lines.</p>
    <p><b>Snowfall</b> uses the Kuchera ratio and ignores the Snow ratio menu. <b>Flash freeze</b>: 2 m temperature 33&deg;F or warmer three hours earlier and 30&deg;F or colder now, a fall of 10&deg;F or more, and at least 0.01 in of liquid precipitation in the previous six hours. <b>Snow squall</b>: the SNSQ parameter, only where the model has precipitation. <b>Blizzard</b>: visibility of a quarter mile or less with gusts of 35 mph or more, counted in consecutive hours (the NWS asks for 3). <b>Freezing rain</b>: model freezing-rain liquid and the flat-surface ice estimate over 24 h. <b>Freezing drizzle</b>: the cloud-top rule of the Freezing drizzle potential map, at its strongest setting.</p>`;
}
function hzRowHtml(g) {
  const p = g.primary, nT = HZ.res.nT;
  const strip = Array.from(g.lv, (l, t) => `<i class="c${l}${t === S.ti ? ' cur' : ''}" data-t="${t}" title="${hzLong(t)}${l ? ' · ' + HZ_LEVELS[l] : ''}"></i>`).join('');
  const lines = g.rows.map((o) => {
    if (o.peakTi < 0) return `<span>${o.m.label} <small>no data</small></span>`;
    const txt = o.m.fmt(o.peak) || (o.level ? 'met' : 'not met'), tag = o.m.beau ? hzWindTag(o.peak) : null;
    const steps = (o.tags && o.level ? o.tags : []).map((t) => `<span class="hzstep"><em class="hztag">${t.name}</em> <small>&ge; ${Math.round(t.mph)} mph (${t.kt} kt)</small> <button type="button" class="lnk" data-t="${t.first}" data-k="${o.m.prod}" data-m="${o.m.key}">first ${hzShort(t.first)}</button> <small>&middot; ${t.hours} h</small></span>`).join('');
    return `<span>${o.m.label} <b class="${o.level ? 'l' + o.level : ''}">${txt}</b>${tag ? ` <em class="hztag">${tag.name}</em>` : ''} <button type="button" class="lnk" data-t="${o.peakTi}" data-k="${o.m.prod}" data-m="${o.m.key}">${hzShort(o.peakTi)}</button></span>${steps}`;
  }).join('');
  const when = g.level ? `<span class="hzwhen"><button type="button" class="lnk" data-t="${g.first}" data-k="${p.m.prod}" data-m="${p.m.key}">first ${hzLong(g.first)}</button> &middot; <button type="button" class="lnk" data-t="${p.peakTi}" data-k="${p.m.prod}" data-m="${p.m.key}">peak ${hzLong(p.peakTi)}</button> &middot; <button type="button" class="lnk" data-t="${g.last}" data-k="${p.m.prod}" data-m="${p.m.key}">last ${hzLong(g.last)}</button> &middot; ${g.hours} h flagged</span>` : '';
  const on = HZ.focus && HZ.focus.group === g.key;
  return `<div class="hzrow l${g.level}" data-k="${p.m.prod}" data-m="${p.m.key}" data-pt="${p.peakTi}"><div class="hzhead"><i class="hzdot"></i><b>${g.name}</b><span class="hzlv">${HZ_LEVELS[g.level]}</span><button type="button" class="hzshow${on ? ' on' : ''}" data-t="${p.peakTi}" data-k="${p.m.prod}" data-m="${p.m.key}" title="Outline where this is flagged at the displayed hour">${on ? 'Showing' : 'Show on map'}</button></div>
    <div class="hzstrip" data-k="${p.m.prod}">${strip}</div><div class="hzlines">${lines}</div>${when}</div>`;
}
function hzAxisHtml() {          // a weekday label at each local midnight (and at the start, unless a midnight follows within a few hours)
  const nT = HZ.res.nT, at = [];
  for (let t = 0; t < nT; t++) if (t === 0 || new Date(S.times[t]).getHours() === 0) at.push(t);
  if (at.length > 1 && at[1] < 6) at.shift();
  return '<div class="hzaxis">' + at.map((t) => `<span style="left:${(t / nT * 100).toFixed(2)}%">${new Date(S.times[t]).toLocaleString(undefined, { weekday: 'short' })}</span>`).join('') + '</div>';
}
function hzRenderPop() {
  const res = HZ.res, meta = $('#hzMeta'), list = $('#hzList');
  const scanning = HZ.state === 'scanning', pct = HZ.total ? Math.round(100 * HZ.done / HZ.total) : 0;
  let m = `${hzModeText()} &middot; ${HZ.area === 'view' ? 'map view' : 'whole domain'}${HZ.us ? ' &middot; CONUS only' : ''}`;
  if (scanning) m += ` &middot; scanning ${pct}%<span class="hzbar"><i style="width:${pct}%"></i></span>`;
  else if (HZ.state === 'lean') m += ' &middot; not scanned yet';
  else if (HZ.state === 'error') m += ' &middot; scan failed';
  else if (S.times.length) m += ` &middot; ${S.times.length} hourly steps to ${hzLong(S.times.length - 1)}`;
  if (HZ.failed) m += `<br><span class="hzwarn">${HZ.failed} data file${HZ.failed > 1 ? 's' : ''} could not be read, so some hours may be missing.</span>`;
  meta.innerHTML = m;
  if (!res) { list.innerHTML = `<p class="note">${scanning ? 'The first hours will appear here in a moment.' : 'Nothing scanned yet.'}</p>`; return; }
  if (HZ.regionAll && !HZ.regionAll.length) { list.innerHTML = '<p class="note">The map view is outside the model area.</p>'; return; }
  if (HZ.region && !HZ.region.length) { list.innerHTML = '<p class="note">The map view has no part of the contiguous United States, so nothing is counted here. Hazards outside the CONUS are only drawn on the map, never flagged. Pan to the US or choose the whole domain.</p>'; return; }
  const fl = hzFlagged(), quiet = res.groups.filter((g) => !g.level);
  let html = fl.length ? hzAxisHtml() + fl.map(hzRowHtml).join('') : `<p class="note">${scanning ? 'Nothing flagged so far.' : 'Nothing flagged: no model hour in this area reaches the lowest level of any hazard.'}</p>`;
  if (quiet.length) html += '<p class="hzquiet"><b>Not flagged:</b> ' + quiet.map((g) => { const p = g.primary; return g.name + (p.peakTi >= 0 && p.m.fmt(p.peak) ? ` <small>(${p.m.low ? 'lowest' : 'peak'} ${p.m.fmt(p.peak)})</small>` : ''); }).join(' &middot; ') + '</p>';
  list.innerHTML = html;
}
function hzMarkTime() {
  if (HZ.focus) hzDrawFocus();
  const box = $('#hzList');
  if (!box || $('#popHaz').hidden) return;
  box.querySelectorAll('.hzstrip i.cur').forEach((e) => e.classList.remove('cur'));
  box.querySelectorAll(`.hzstrip i[data-t="${S.ti}"]`).forEach((e) => e.classList.add('cur'));
}
function hzGo(ti, key, mkey) {
  if (!(ti >= 0)) return;
  stopPlay();
  S.ti = clamp(ti | 0, 0, S.times.length - 1);
  $('#rngTime').value = S.ti;
  const m = mkey && HZ_METRICS.find((x) => x.key === mkey);
  if (m && !m.ctx) { HZ.focus = { group: m.group, pref: m.key }; hzDrawFocus(true); }
  if (key && S.pby[key] && key !== S.product) setProduct(key);          // closes the panel and draws
  else { closePops(); renderSoon(); saveHash(); }
}
// ---- where it is: the blocks that reach a level at the displayed hour, outlined on the map in the level's color, the most extreme one labelled. It follows the time slider, the model menu, the blend
// weight and the area until it is cleared. The blocks are the scan's 24 km squares, so the outline is coarse by design.
let hzLayer = null;
function hzBlockRing(b) {
  const g = HZ.geo, bx = b % g.NBX, by = (b / g.NBX) | 0, i0 = bx * g.B - 0.5, i1 = Math.min(g.nx, bx * g.B + g.B) - 0.5, j0 = by * g.B - 0.5, j1 = Math.min(g.ny, by * g.B + g.B) - 0.5;
  return [[i0, j0], [i1, j0], [i1, j1], [i0, j1]].map(([i, j]) => lamInv(G.x0 + i * G.dx, G.y0 + j * G.dx));
}
function hzFocusPick(f) {          // of the group's metrics, the one to show now: the clicked one if it is flagged at this hour, else the highest level
  f = f || HZ.focus; const ctx = hzCtx(), got = HZ_METRICS.filter((m) => m.group === f.group && !m.ctx).map((m) => hzWhere(ctx, m.key, S.ti));
  const rank = (r) => r.level * 10 + r.levelAll;          // what the flags count first, then anything that is only drawn
  let best = null;
  for (const r of got) if (r.m && (!best || rank(r) > rank(best) || (rank(r) === rank(best) && r.m.key === f.pref))) best = r;
  const pref = got.find((r) => r.m && r.m.key === f.pref);
  return pref && pref.levelAll > 0 && (pref.level > 0 || !best || best.level === 0) ? pref : best || got[0];
}
function hzFocusShapes(f) {          // the outline for a hazard group at the displayed hour: its blocks by level (in the CONUS) and the ones outside, as rings of [lat, lon]
  const r = hzFocusPick(f);
  if (!r || !r.m) return null;
  const rings = [[], [], [], [], []], outside = [];
  r.blocks.forEach((b, k) => (r.inUs[k] ? rings[r.levels[k]] : outside).push(hzBlockRing(b)));
  return { r, rings, outside, name: (HZ_GROUPS.find((x) => x.key === f.group) || {}).name || '' };
}
function hzDrawFocus(fit) {
  const box = $('#hzFocus');
  if (hzLayer) { hzLayer.remove(); hzLayer = null; }
  if (!HZ.focus || !HZ.ok || !HZ.geo || !HZ.region || !map || !S.times.length) { if (box) box.hidden = true; return; }
  const sh = hzFocusShapes(HZ.focus);
  if (!sh) { box.hidden = true; return; }
  const { r, name, rings, outside } = sh, g = HZ.res && HZ.res.groups.find((x) => x.key === HZ.focus.group);
  const css = getComputedStyle(document.body), col = (l) => css.getPropertyValue('--hz' + l).trim() || '#d02a1c', parts = [];
  hzLayer = L.layerGroup();
  if (outside.length) hzLayer.addLayer(L.polygon(outside, { pane: 'hz', interactive: false, color: css.getPropertyValue('--muted').trim() || '#6b7686', weight: 1.4, opacity: 0.9, dashArray: '4 4', fillColor: css.getPropertyValue('--muted').trim() || '#6b7686', fillOpacity: 0.1, lineJoin: 'round' }));          // outside the CONUS: drawn, never flagged
  for (let l = 1; l <= 4; l++) if (rings[l].length) hzLayer.addLayer(L.polygon(rings[l], { pane: 'hz', interactive: false, color: col(l), weight: 1.5, opacity: 0.9, fillColor: col(l), fillOpacity: 0.3, lineJoin: 'round' }));
  if (r.peakB >= 0) {
    const c = HZ.geo, tg = r.m.beau ? hzWindTag(r.peakV) : null, txt = (r.m.fmt(r.peakV) || 'met') + (tg ? ` &middot; ${tg.name}` : '');
    hzLayer.addLayer(L.marker([c.lat[r.peakB], c.lon[r.peakB]], { interactive: false, keyboard: false, icon: L.divIcon({ className: 'hzpeak', html: `<span class="l${hzLevel(r.m, r.peakV)}">${txt}</span>`, iconSize: [0, 0] }) }));
  }
  hzLayer.addTo(map);
  const n = r.nUs, nOut = outside.length, when = hzLong(S.ti), cname = HZ.us ? ' in the CONUS' : '', pl = (k) => `${k} block${k > 1 ? 's' : ''}`;
  const same = r.m.label.toLowerCase().startsWith(name.toLowerCase().replace(/s$/, ''));          // the measure's name is the hazard's name: say it once
  parts.push(`<i class="hzdot l${r.level || 1}"></i><b>${name}</b>${same ? '' : `<span class="hzfm">${r.m.label}</span>`}`);
  parts.push(`<span class="hzfn">${n ? `<b class="hzn">${pl(n)}</b><span class="hzmore"> of 24 km${cname} &middot; ${when}${nOut ? ` &middot; ${pl(nOut)} outside (dashed, not counted)` : ''}</span>` : `<b class="hzn">none flagged</b><span class="hzmore">${cname} at ${when}</span>`}</span>`);
  if (r.m.beau && n) {          // how many of the CONUS blocks are at each step of the wind scale right now, strongest first
    const cnt = {};
    r.vals.forEach((v, k) => { const t = r.inUs[k] ? hzWindTag(v) : null; if (t) cnt[t.name] = (cnt[t.name] || 0) + 1; });
    const txt = HZ_WIND_SCALE.slice().reverse().filter((t) => cnt[t.name]).map((t) => `${t.name} ${cnt[t.name]}`).join(' &middot; ');
    if (txt) parts.push(`<span class="hzfn hzmore">${txt}</span>`);
  }
  const row = g && g.rows.find((o) => o.m.key === r.m.key);
  if (row && row.peakTi >= 0 && row.peakTi !== S.ti) parts.push(`<button type="button" class="lnk" data-act="peak" data-t="${row.peakTi}" data-k="${r.m.prod}" data-m="${r.m.key}">Go to peak</button>`);
  parts.push('<button type="button" class="hzx" data-act="clear" aria-label="Clear the hazard outline" title="Clear">&times;</button>');
  box.innerHTML = parts.join('');
  box.hidden = false;
  if (fit && n) {          // bring the whole hazard into view if some of it is off screen, but never zoom in on it
    const pts = r.blocks.filter((b, k) => r.inUs[k]).flatMap((b) => hzBlockRing(b)), bb = L.latLngBounds(pts);
    if (!map.getBounds().contains(bb)) map.fitBounds(bb, { padding: [60, 60], maxZoom: Math.max(map.getZoom(), 5), animate: false });
  }
}
function hzClearFocus() { HZ.focus = null; hzDrawFocus(); if (openPop === 'haz') hzRenderPop(); }
function hzOpen() {
  if (HZ.state === 'lean') { HZ.state = 'idle'; hzStart(); }
  hzUpdate();
  hzRenderPop();
}
// </hazard-ui>

// <gif-block>
// ---- animated GIF encoder (pure: no DOM). One global palette is made from a few sample frames (median cut on a 15-bit colour histogram, then refined by k-means), every frame is mapped to it
// and stored as the rectangle that changed since the one before (everything inside it that did not change is transparent), and the pixel indexes are LZW compressed. Index 255 is the transparent one.
const GIF_TRANSP = 255;
// weighted RGB distance ("redmean"): close to how different two colours look, and cheap
const gifDist = (r1, g1, b1, r2, g2, b2) => { const rm = (r1 + r2) / 2, dr = r1 - r2, dg = g1 - g2, db = b1 - b2; return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db; };
function gifHistNew() { return { n: new Float64Array(32768), r: new Float64Array(32768), g: new Float64Array(32768), b: new Float64Array(32768) }; }
// count the pixels of an RGBA buffer by 5-bit colour (and keep their exact mean, so a palette entry can be the true colour and not the middle of its bin)
function gifHistAdd(H, rgba, step) {
  const st = 4 * (step || 1);
  for (let i = 0, len = rgba.length; i < len; i += st) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    H.n[k]++; H.r[k] += r; H.g[k] += g; H.b[k] += b;
  }
}
// nCol colours (at most 255) from the histogram. gamma < 1 evens out the weight of big flat areas against small ones, so the thin lines and the ramp of a legend keep their colours.
function gifPalette(H, nCol, gamma) {
  const pal = new Uint8Array(256 * 3), gm = gamma == null ? 0.5 : gamma, ks = [];
  for (let k = 0; k < 32768; k++) if (H.n[k] > 0) ks.push(k);
  const m = ks.length, W = new Float64Array(m), R = new Float64Array(m), G = new Float64Array(m), B = new Float64Array(m);
  ks.forEach((k, i) => { W[i] = Math.pow(H.n[k], gm); R[i] = H.r[k] / H.n[k]; G[i] = H.g[k] / H.n[k]; B[i] = H.b[k] / H.n[k]; });
  const cen = [];
  if (m <= nCol) for (let i = 0; i < m; i++) cen.push([R[i], G[i], B[i]]);
  else {
    const CW = [2, 4, 3], ch = [R, G, B];
    const stat = (items) => {
      let w = 0, mr = 0, mg = 0, mb = 0;
      for (const i of items) { w += W[i]; mr += W[i] * R[i]; mg += W[i] * G[i]; mb += W[i] * B[i]; }
      mr /= w; mg /= w; mb /= w;
      let sse = 0; const lo = [255, 255, 255], hi = [0, 0, 0];
      for (const i of items) {
        sse += W[i] * (CW[0] * (R[i] - mr) ** 2 + CW[1] * (G[i] - mg) ** 2 + CW[2] * (B[i] - mb) ** 2);
        for (let c = 0; c < 3; c++) { const v = ch[c][i]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
      }
      let axis = 0, best = -1;
      for (let c = 0; c < 3; c++) { const s = (hi[c] - lo[c]) * CW[c]; if (s > best) { best = s; axis = c; } }
      return { items, w, sse, axis };
    };
    const boxes = [stat(Array.from({ length: m }, (_, i) => i))];
    while (boxes.length < nCol) {
      let bi = -1, bs = 0;
      boxes.forEach((b, i) => { if (b.items.length > 1 && b.sse > bs) { bs = b.sse; bi = i; } });
      if (bi < 0) break;
      const b = boxes[bi], c = ch[b.axis], items = b.items.slice().sort((p, q) => c[p] - c[q]);
      let acc = 0, cut = 1;
      for (let j = 0; j < items.length - 1; j++) { acc += W[items[j]]; cut = j + 1; if (acc >= b.w / 2) break; }
      boxes[bi] = stat(items.slice(0, cut)); boxes.push(stat(items.slice(cut)));
    }
    for (const b of boxes) { let w = 0, r = 0, g = 0, bl = 0; for (const i of b.items) { w += W[i]; r += W[i] * R[i]; g += W[i] * G[i]; bl += W[i] * B[i]; } cen.push([r / w, g / w, bl / w]); }
    for (let it = 0; it < 4; it++) {          // k-means: move each colour to the weighted mean of the bins nearest to it
      const sw = new Float64Array(cen.length), sr = new Float64Array(cen.length), sg = new Float64Array(cen.length), sb = new Float64Array(cen.length);
      for (let i = 0; i < m; i++) {
        let bj = 0, bd = Infinity;
        for (let j = 0; j < cen.length; j++) { const d = gifDist(R[i], G[i], B[i], cen[j][0], cen[j][1], cen[j][2]); if (d < bd) { bd = d; bj = j; } }
        sw[bj] += W[i]; sr[bj] += W[i] * R[i]; sg[bj] += W[i] * G[i]; sb[bj] += W[i] * B[i];
      }
      for (let j = 0; j < cen.length; j++) if (sw[j] > 0) cen[j] = [sr[j] / sw[j], sg[j] / sw[j], sb[j] / sw[j]];
    }
  }
  cen.forEach((c, j) => { pal[3 * j] = Math.round(c[0]); pal[3 * j + 1] = Math.round(c[1]); pal[3 * j + 2] = Math.round(c[2]); });
  return { pal, n: cen.length };
}
// the nearest palette entry for each of the 32768 colour bins (a bin the samples never saw is judged by its middle)
function gifLut(pal, nCol, H) {
  const lut = new Uint8Array(32768);
  for (let k = 0; k < 32768; k++) {
    let r, g, b;
    if (H && H.n[k] > 0) { r = H.r[k] / H.n[k]; g = H.g[k] / H.n[k]; b = H.b[k] / H.n[k]; } else { r = ((k >> 10) << 3) | 4; g = (((k >> 5) & 31) << 3) | 4; b = ((k & 31) << 3) | 4; }
    let bj = 0, bd = Infinity;
    for (let j = 0; j < nCol; j++) { const d = gifDist(r, g, b, pal[3 * j], pal[3 * j + 1], pal[3 * j + 2]); if (d < bd) { bd = d; bj = j; if (d === 0) break; } }
    lut[k] = bj;
  }
  return lut;
}
function gifIndex(rgba, lut, out) { for (let i = 0, j = 0, n = out.length; j < n; i += 4, j++) out[j] = lut[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)]; }
// which pairs of palette entries differ by no more than d (RGB units): a pixel whose new colour is that close to the one already on screen is left alone, which is what lets a smooth field compress
function gifClose(pal, nCol, d) {
  const t = new Uint8Array(65536), lim = 9 * d * d;
  for (let a = 0; a < nCol; a++) for (let b = 0; b < nCol; b++) if (gifDist(pal[3 * a], pal[3 * a + 1], pal[3 * a + 2], pal[3 * b], pal[3 * b + 1], pal[3 * b + 2]) <= lim) t[(a << 8) | b] = 1;
  return t;
}
// LZW of one image's indexes (minimum code size 8); returns the length written into out
const _lzK = new Int32Array(8192), _lzC = new Int32Array(8192);
function gifLzw(px, n, out) {
  const MIN = 8, CLEAR = 1 << MIN, EOI = CLEAR + 1;
  let free = EOI + 1, bits = MIN + 1, cur = 0, nb = 0, o = 0;
  const put = (code) => { cur |= code << nb; nb += bits; while (nb >= 8) { out[o++] = cur & 255; cur >>>= 8; nb -= 8; } };
  _lzK.fill(-1);
  put(CLEAR);
  let ent = px[0];
  for (let i = 1; i < n; i++) {
    const c = px[i], key = (ent << 8) | c;
    let h = ((c << 4) ^ ent) & 8191;
    while (_lzK[h] !== -1 && _lzK[h] !== key) h = (h + 1) & 8191;
    if (_lzK[h] === key) { ent = _lzC[h]; continue; }
    put(ent);
    if (free >= (1 << bits) && bits < 12) bits++;          // the decoder is one entry behind, so the width grows when the next free code no longer fits
    if (free < 4096) { _lzK[h] = key; _lzC[h] = free++; }
    else { put(CLEAR); _lzK.fill(-1); free = EOI + 1; bits = MIN + 1; }
    ent = c;
  }
  put(ent);
  if (free >= (1 << bits) && bits < 12) bits++;
  put(EOI);
  if (nb > 0) out[o++] = cur & 255;
  return o;
}
// the file: header and palette now, then one add() per frame, then end() gives the chunks (Uint8Array[]) to join. delay is in 1/100 s (browsers treat less than 2 as 10).
function gifWriter(w, h, pal, loops) {
  const parts = [], head = new Uint8Array(13 + 768 + 19);
  head.set([71, 73, 70, 56, 57, 97, w & 255, w >> 8, h & 255, h >> 8, 0xf7, 0, 0]);          // GIF89a, 256-entry global table
  head.set(pal.subarray(0, 768), 13);
  head.set([0x21, 0xff, 11, 78, 69, 84, 83, 67, 65, 80, 69, 50, 46, 48, 3, 1, (loops || 0) & 255, (loops || 0) >> 8, 0], 13 + 768);          // NETSCAPE2.0 loop count (0 = forever)
  parts.push(head);
  let state = null, bytes = head.length;
  const sub = new Uint8Array(w * h), lz = new Uint8Array(Math.ceil(w * h * 1.6) + 2048);
  return {
    get bytes() { return bytes; },
    add(idx, delay, close) {
      let x0 = 0, y0 = 0, fw = w, fh = h, n = w * h;
      if (!state) { sub.set(idx.subarray(0, n)); state = Uint8Array.from(idx); }
      else {
        let mnx = w, mxx = -1, mny = h, mxy = -1;
        for (let y = 0; y < h; y++) {
          const row = y * w;
          for (let x = 0; x < w; x++) {
            const a = idx[row + x], b = state[row + x];
            if (a !== b && !(close && close[(a << 8) | b])) { if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; }
          }
        }
        if (mxx < 0) { fw = 1; fh = 1; n = 1; sub[0] = GIF_TRANSP; }          // nothing moved: a one-pixel frame keeps the timing
        else {
          x0 = mnx; y0 = mny; fw = mxx - mnx + 1; fh = mxy - mny + 1; n = fw * fh;
          let k = 0;
          for (let y = y0; y <= mxy; y++) {
            const row = y * w;
            for (let x = x0; x <= mxx; x++) {
              const a = idx[row + x], b = state[row + x];
              if (a === b || (close && close[(a << 8) | b])) sub[k++] = GIF_TRANSP; else { sub[k++] = a; state[row + x] = a; }
            }
          }
        }
      }
      const d = Math.max(2, Math.round(delay)), len = gifLzw(sub, n, lz), nBlocks = Math.ceil(len / 255);
      const out = new Uint8Array(8 + 10 + 1 + len + nBlocks + 1);
      let p = 0;
      out.set([0x21, 0xf9, 4, 5, d & 255, d >> 8, GIF_TRANSP, 0], p); p += 8;          // do not dispose, transparent index 255
      out.set([0x2c, x0 & 255, x0 >> 8, y0 & 255, y0 >> 8, fw & 255, fw >> 8, fh & 255, fh >> 8, 0], p); p += 10;
      out[p++] = 8;
      for (let s = 0; s < len; s += 255) { const c = Math.min(255, len - s); out[p++] = c; out.set(lz.subarray(s, s + c), p); p += c; }
      out[p++] = 0;
      parts.push(out); bytes += out.length;
    },
    end() { parts.push(Uint8Array.of(0x3b)); bytes += 1; return parts; },
  };
}
// </gif-block>

// <gif-ui>
// ---- animated GIF export. Each hour is rendered by the page itself (render()), then the map layers on screen, the legend, a title band and a credit band are drawn into one canvas and handed to the encoder above.
const GIF_CREDIT = 'aaronperry-dev.github.io (Aaron Perry)';
const GIF_SIZES = { s: 640, m: 960, l: 1280, f: 99999 };          // output width in px; whatever the screen: every layer is drawn again at the picture's own resolution, up to GIF_MAXK times the size it has on screen
const GIF_QUAL = { max: 0, opt: 2, small: 5 };          // how far (in RGB steps) a pixel may drift from what is already on screen before it is rewritten
const GF = { busy: false, cancel: false, url: null, name: '', sizeOpt: 'm' };
const GIF_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], GIF_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const gifZ = (t) => { const d = new Date(t); return { z: String(d.getUTCHours()).padStart(2, '0') + 'Z', md: GIF_MON[d.getUTCMonth()] + ' ' + d.getUTCDate(), dow: GIF_DOW[d.getUTCDay()], y: d.getUTCFullYear() }; };
function gifModeText() { const r = Math.round(S.w * 100); return S.mode === 'hrrr' ? 'HRRR' : S.mode === 'rrfs' ? 'RRFS' : S.mode === 'diff' ? 'RRFS − HRRR difference' : `HRRR/RRFS blend (${100 - r}/${r})`; }
function gifInitText() {
  const parts = [];
  for (const m of MODELS) {
    const mi = S.man.models[m];
    if (!mi || (S.mode === 'hrrr' && m !== 'hrrr') || (S.mode === 'rrfs' && m !== 'rrfs')) continue;
    const z = gifZ(Date.parse(mi.cycle));
    parts.push([MLABEL[m], `${z.z} ${z.md}`]);
  }
  return 'Init: ' + (parts.length > 1 && parts.every((p) => p[1] === parts[0][1]) ? parts[0][1] : parts.map((p) => p.join(' ')).join(', '));          // both on the same cycle: said once
}
function gifFrameText(ti) {
  const spec = productSpec(S.product), t = S.times[ti], z = gifZ(t), d = new Date(t);
  const fh = [];
  for (const m of MODELS) {
    const mi = S.man.models[m], i = mi ? frameAt(m, ti) : undefined;
    if (i !== undefined && !(S.mode === 'hrrr' && m !== 'hrrr') && !(S.mode === 'rrfs' && m !== 'rrfs')) fh.push(frameLabel(m, i));
  }
  const loc = d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', timeZoneName: 'short' }).replace(', ', ' ');
  return {
    title: productTitle(spec) + (spec.unit && spec.unit !== 'type' ? ' (' + spec.unit + ')' : ''),
    mode: gifModeText(), init: gifInitText(),
    valid: `Valid: ${z.z} ${z.dow} ${z.md}, ${z.y}`, local: `${loc}${fh.length ? ' · ' + fh.join(' · ') : ''}`,
  };
}
const gifCss = (name, fb) => (getComputedStyle(document.body).getPropertyValue(name).trim() || fb);
function gifRR(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
// the biggest font size (not above px, not below lo) at which the text fits in maxW
function gifFit(ctx, text, font, px, maxW, lo) {
  let p = px;
  for (; p > lo; p -= 0.5) { ctx.font = font(p); if (ctx.measureText(text).width <= maxW) break; }
  ctx.font = font(p);
  return p;
}
// The sizes of the title band's text, in px of a 960 px wide picture, fitted once to the widest text of the whole loop, so nothing changes size or moves from frame to frame.
const GIF_PAD = 22, GIF_GAP = 26;
function gifHead(list) {
  const fam = getComputedStyle(document.body).fontFamily, ctx = document.createElement('canvas').getContext('2d'), room = 960 - 2 * GIF_PAD;
  const w = (t, wt) => { ctx.font = `${wt} 100px ${fam}`; return ctx.measureText(t).width / 100; };          // width of the text at 1 px
  const tx = list.map(gifFrameText), max = (f) => Math.max(...tx.map(f)), title = max((t) => w(t.title, 700)), valid = max((t) => w(t.valid, 600)), info = max((t) => w(t.mode + ' · ' + t.init, 500)), loc = max((t) => w(t.local, 500));
  const top = Math.min(32, (room - GIF_GAP - valid * 24) / title), low = Math.min(17.5, (room - GIF_GAP) / (info + loc));
  if (top >= 27 && low >= 15.5) return { tall: false, title: top, valid: 24, sub: low };
  return { tall: true, title: Math.min(34, room / title), valid: Math.min(23, (room - GIF_GAP) / (valid + loc * 0.76)), sub: Math.min(17.5, room / info, (room - GIF_GAP - valid * 23) / loc) };
}
const gifPlan = (o) => { const list = gifFrameList(o), head = gifHead(list.length ? list : [S.ti]); return Object.assign(gifGeom(o.width, o.ratio, head.tall), { head }); };
const gifSvgCache = new Map();
async function gifSvgImg(el, w, h) {
  let s = new XMLSerializer().serializeToString(el);
  if (!/^<svg[^>]*xmlns=/.test(s)) s = s.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  if (!/^<svg[^>]*\swidth=/.test(s)) s = s.replace('<svg', `<svg width="${Math.round(w)}" height="${Math.round(h)}"`);
  s = s.replace(/currentColor/g, getComputedStyle(el).color);
  let im = gifSvgCache.get(s);
  if (!im) {
    im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('legend icon')); i.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s); });
    gifSvgCache.set(s, im);
  }
  return im;
}
// The legend is copied onto the canvas by walking its elements and painting what the browser laid out (boxes, borders, colour bars, icons, words), which keeps the page's own legend as the single source and avoids
// the SVG-in-a-foreign-element trick that taints the canvas in Safari. ox is the left edge and oyBottom the bottom edge in canvas pixels.
async function gifDrawLegend(ctx, ox, oyBottom, ls, maxW) {
  const box = $('#legend');
  if (!box || !box.firstElementChild || getComputedStyle(box).display === 'none') return;
  const r0 = box.getBoundingClientRect();
  if (!r0.width || !r0.height) return;
  if (r0.width * ls > maxW) ls = maxW / r0.width;
  let trim = 0;          // room taken by screen-only parts (the squall chips) at the bottom of the card: the exported card is that much shorter
  const skip = [...box.querySelectorAll('.lmore > .noexport')];
  if (skip.length) {
    const padB = parseFloat(getComputedStyle(box).paddingBottom) || 0;
    const keep = [...box.querySelectorAll(':scope > *, .lmore > *')].filter((c) => !c.classList.contains('lmore') && !c.classList.contains('noexport') && c.getBoundingClientRect().height > 0);
    if (keep.length) trim = Math.max(0, r0.bottom - padB - Math.max(...keep.map((c) => c.getBoundingClientRect().bottom)) - 0) - 0;
    if (trim > 0 && skip.every((c) => c.getBoundingClientRect().top >= Math.max(...keep.map((k) => k.getBoundingClientRect().bottom)) - 1)) trim = Math.max(0, r0.bottom - padB - Math.max(...keep.map((c) => c.getBoundingClientRect().bottom)));
    else trim = 0;
  }
  const rb = r0.bottom - trim;
  const X = (x) => ox + (x - r0.left) * ls, Y = (y) => oyBottom - (rb - y) * ls;
  const rng = document.createRange(), els = [box, ...box.querySelectorAll('*')];
  ctx.save();
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  for (const el of els) {
    if (el !== box && el.closest('svg') !== null && el.tagName.toLowerCase() !== 'svg') continue;
    if (el.closest('.noexport')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    let op = 1; for (let e = el; e; e = e === box ? null : e.parentElement) op *= parseFloat(getComputedStyle(e).opacity);
    if (op <= 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    const x = X(r.left), y = Y(r.top), w = r.width * ls, h = (el === box ? r.height - trim : r.height) * ls, rad = (parseFloat(cs.borderTopLeftRadius) || 0) * ls;
    ctx.globalAlpha = op;
    if (el.tagName === 'CANVAS') { ctx.imageSmoothingEnabled = true; ctx.drawImage(el, x, y, w, h); }
    else if (el.tagName.toLowerCase() === 'svg') {
      try { ctx.drawImage(await gifSvgImg(el, r.width, r.height), x, y, w, h); } catch (e) { /* an icon that will not load is left out */ }
      continue;
    }
    const bg = cs.backgroundColor;
    if (bg && bg !== 'transparent' && !/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)/.test(bg)) { ctx.fillStyle = bg; gifRR(ctx, x, y, w, h, rad); ctx.fill(); }
    const bw = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map((v) => (parseFloat(v) || 0) * ls), bc = [cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor];
    if (cs.borderTopStyle !== 'none' || cs.borderLeftStyle !== 'none') {
      if (bw[0] > 0 && bw[0] === bw[1] && bw[1] === bw[2] && bw[2] === bw[3]) { ctx.strokeStyle = bc[0]; ctx.lineWidth = bw[0]; gifRR(ctx, x + bw[0] / 2, y + bw[0] / 2, w - bw[0], h - bw[0], rad); ctx.stroke(); }
      else {
        if (bw[0] > 0) { ctx.fillStyle = bc[0]; ctx.fillRect(x, y, w, bw[0]); }
        if (bw[2] > 0) { ctx.fillStyle = bc[2]; ctx.fillRect(x, y + h - bw[2], w, bw[2]); }
        if (bw[3] > 0) { ctx.fillStyle = bc[3]; ctx.fillRect(x, y, bw[3], h); }
        if (bw[1] > 0) { ctx.fillStyle = bc[1]; ctx.fillRect(x + w - bw[1], y, bw[1], h); }
      }
    }
    for (const nd of el.childNodes) {
      if (nd.nodeType !== 3 || !/\S/.test(nd.nodeValue)) continue;
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${(parseFloat(cs.fontSize) || 12) * ls}px ${cs.fontFamily}`;
      ctx.fillStyle = cs.color;
      const up = cs.textTransform === 'uppercase', re = /\S+/g;
      let m;
      while ((m = re.exec(nd.nodeValue))) {
        rng.setStart(nd, m.index); rng.setEnd(nd, m.index + m[0].length);
        const rc = rng.getClientRects()[0];
        if (rc && rc.width > 0) ctx.fillText(up ? m[0].toUpperCase() : m[0], X(rc.left), Y(rc.top + rc.height / 2));
      }
    }
  }
  ctx.restore();
}
// The map as the page shows it: every canvas (basemap, model field, contours, boundaries) and map tile, in the page's own stacking order. The hazard outline and its labels are left out.
function gifMapLayers() {
  const mapEl = $('#map'), out = [];
  [...mapEl.querySelectorAll('canvas, img.leaflet-tile')].forEach((el, n) => {
    if (el.closest('.leaflet-hz-pane, .leaflet-control-container, .leaflet-marker-pane, .leaflet-tooltip-pane, .leaflet-popup-pane, .leaflet-shadow-pane')) return;
    if (el.tagName === 'CANVAS' ? !(el.width && el.height) : !(el.complete && el.naturalWidth)) return;
    let op = 1, hide = false;
    const z = [];
    for (let e = el; e && e !== mapEl; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden') { hide = true; break; }
      op *= parseFloat(cs.opacity);
      if (e.classList.contains('leaflet-pane')) z.unshift(cs.zIndex === 'auto' ? 0 : +cs.zIndex);
    }
    if (!hide && op > 0) out.push({ el, op, z, n });
  });
  out.sort((a, b) => { for (let i = 0; i < Math.max(a.z.length, b.z.length); i++) { const d = (a.z[i] || 0) - (b.z[i] || 0); if (d) return d; } return a.n - b.n; });
  return out;
}
// geometry shared by every frame of one export
// The picture is header band + map + credit band. With a ratio (4:3, 5:4, 16:9...) the WHOLE picture has that shape, and the map part shows the biggest centered piece of the map view that has the shape the map part needs
// (the dashed frame on the map shows it), so the view is never stretched or padded. Without a ratio the picture follows the map as it is on screen.
const GIF_SHAPES = { '4:3': 4 / 3, '5:4': 5 / 4, '16:9': 16 / 9, '1:1': 1, '3:4': 3 / 4, '4:5': 4 / 5, screen: null };
const GIF_MAXK = 3.2;
// Every size in the picture is a share of its width: u is 1 in a 960 px wide picture. The title band has two lines (title and model on the left, valid time on the right), or three (tall) when the title needs the width.
function gifGeom(wpx, ratio, tall) {
  const mr = $('#map').getBoundingClientRect(), mapW = Math.round(mr.width), mapH = Math.round(mr.height);
  const dims = (W) => { const u = W / 960; return { u, hh: Math.round((tall ? 120 : 86) * u), ft: Math.round(36 * u) }; };
  const dens = typeof devicePixelRatio === 'number' ? clamp(devicePixelRatio, 1, 3) : 1, cap = (w) => w * (wpx >= 9999 ? dens : GIF_MAXK);          // the largest size is the map's own device pixels
  let W = Math.max(240, Math.floor(Math.min(wpx, cap(mapW)))), d = dims(W), crop, H, mh;
  if (!ratio) {
    mh = Math.round(mapH * W / mapW); H = d.hh + mh + d.ft; crop = { x: 0, y: 0, w: mapW, h: mapH };
  } else {
    for (let it = 0; it < 5; it++) {
      d = dims(W); H = Math.round(W / ratio); mh = Math.max(40, H - d.hh - d.ft);
      const a = W / mh;
      let cw, ch; if (mapW / mapH > a) { ch = mapH; cw = mapH * a; } else { cw = mapW; ch = mapW / a; }
      crop = { x: (mapW - cw) / 2, y: (mapH - ch) / 2, w: cw, h: ch };
      let nn = 1; while (nn < 16 && Math.abs(nn / ratio - Math.round(nn / ratio)) > 1e-9) nn++;
      const gcd = (x, y) => (y ? gcd(y, x % y) : x), step = nn * 8 / gcd(nn, 8);          // a width that is a multiple of the ratio's numerator (and of 8), so the height is a whole number of pixels
      const Wn = Math.max(step * 8, Math.floor(Math.min(wpx, cap(cw)) / step) * step);
      if (Wn === W) break;
      W = Wn;
    }
    d = dims(W); H = Math.round(W / ratio); mh = Math.max(40, H - d.hh - d.ft);
  }
  return { W, H, k: W / crop.w, u: d.u, s: d.u * 1.25, tall: !!tall, hh: d.hh, ft: d.ft, mh, mapW, mapH, mr, crop };
}
// Winter hazard areas on a frame: the blocks that reach a level at this frame's hour, filled and outlined in the level's color as on the page, the most extreme one labelled, a caption on the
// map's top left naming the hazard, what is measured and how many blocks. Drawn from the scan's data (not copied from the screen), so it follows each frame's own hour.
function gifDrawHaz(ctx, g, th) {
  if (!GF.haz || !HZ.ok || !HZ.geo || !HZ.region || !map || !S.times.length) return;
  const sh = hzFocusShapes({ group: GF.haz, pref: null });
  if (!sh) return;
  const { r, rings, outside, name } = sh, css = getComputedStyle(document.body), col = (l) => css.getPropertyValue('--hz' + l).trim() || '#d02a1c', s = g.s;
  const xy = (ll) => { const p = map.latLngToContainerPoint(ll); return [(p.x - g.crop.x) * g.k, g.hh + (p.y - g.crop.y) * g.k]; };
  const trace = (list) => { for (const ring of list) ring.forEach((ll, i) => { const [x, y] = xy(ll); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }), ctx.closePath(); };
  const lw = Math.max(1.2, 1.5 * s);
  ctx.save(); ctx.lineJoin = 'round';
  if (outside.length) {          // outside the CONUS: drawn, never counted
    const mu = th.muted; ctx.beginPath(); trace(outside); ctx.fillStyle = mu; ctx.globalAlpha = 0.1; ctx.fill('evenodd');
    ctx.globalAlpha = 0.9; ctx.strokeStyle = mu; ctx.lineWidth = lw * 0.95; ctx.setLineDash([4 * s, 4 * s]); ctx.stroke(); ctx.setLineDash([]);
  }
  for (let l = 1; l <= 4; l++) {
    if (!rings[l].length) continue;
    ctx.beginPath(); trace(rings[l]);
    ctx.fillStyle = col(l); ctx.globalAlpha = 0.3; ctx.fill('evenodd');
    ctx.globalAlpha = 0.9; ctx.strokeStyle = col(l); ctx.lineWidth = lw; ctx.stroke();
  }
  ctx.globalAlpha = 1;
  const fam = getComputedStyle(document.body).fontFamily;
  if (r.peakB >= 0) {          // the peak label
    const tg = r.m.beau ? hzWindTag(r.peakV) : null, txt = (r.m.fmt(r.peakV) || 'met') + (tg ? ` · ${tg.name}` : ''), lv = hzLevel(r.m, r.peakV);
    const [x, y] = xy([HZ.geo.lat[r.peakB], HZ.geo.lon[r.peakB]]), fs = 12 * s;
    ctx.font = `700 ${fs}px ${fam}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText(txt).width, bw = tw + 16 * s, bh = fs + 6 * s;
    ctx.fillStyle = th.bg; gifRR(ctx, x - bw / 2, y - bh / 2, bw, bh, bh / 2); ctx.fill();
    ctx.strokeStyle = col(lv); ctx.lineWidth = Math.max(1.5, 2 * s); ctx.stroke();
    ctx.fillStyle = th.text; ctx.fillText(txt, x, y + 0.5);
  }
  // caption: hazard and measure, what is on the map now, and the level colors that are in use
  const n = r.nUs, lvls = [1, 2, 3, 4].filter((l) => rings[l].length), c1 = r.m.label.toLowerCase().startsWith(name.toLowerCase().replace(/s$/, '')) ? name : `${name} · ${r.m.label}`, c2 = n ? `${n} block${n > 1 ? 's' : ''} of 24 km in the CONUS` : 'none flagged in the CONUS at this hour';
  const f1 = 12 * s, f2 = 11 * s, pd = 7 * s, dot = 4.5 * s, gapK = 10 * s;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = `700 ${f1}px ${fam}`; const w1 = ctx.measureText(c1).width;
  ctx.font = `500 ${f2}px ${fam}`; const w2 = ctx.measureText(c2).width;
  let wk = 0; for (const l of lvls) wk += 2 * dot + 4 * s + ctx.measureText(HZ_LEVELS[l]).width + gapK;
  const cw = Math.min(Math.max(w1, w2 + (lvls.length ? gapK + wk : 0)) + 2 * pd + 10 * s, g.W - 16 * s), ch = f1 + f2 + 3 * pd + 2 * s, cx = 8 * s, cy = g.hh + 8 * s;
  ctx.fillStyle = th.bg; ctx.globalAlpha = 0.93; gifRR(ctx, cx, cy, cw, ch, 6 * s); ctx.fill(); ctx.globalAlpha = 1;
  ctx.strokeStyle = th.line; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = col(r.level || 1); ctx.beginPath(); ctx.arc(cx + pd + dot, cy + pd + f1 / 2, dot, 0, 7); ctx.fill();
  ctx.font = `700 ${f1}px ${fam}`; ctx.fillStyle = th.text; ctx.fillText(c1, cx + pd + 2 * dot + 5 * s, cy + pd + f1 / 2 + 0.5, cw - 2 * pd - 2 * dot - 5 * s);
  ctx.font = `500 ${f2}px ${fam}`; ctx.fillStyle = th.muted; ctx.fillText(c2, cx + pd, cy + 2 * pd + f1 + f2 / 2 + 0.5);
  let kx = cx + pd + w2 + gapK;
  for (const l of lvls) {
    if (kx + 2 * dot + 4 * s + ctx.measureText(HZ_LEVELS[l]).width > cx + cw - pd / 2) break;
    ctx.fillStyle = col(l); ctx.beginPath(); ctx.arc(kx + dot, cy + 2 * pd + f1 + f2 / 2, dot, 0, 7); ctx.fill();
    ctx.fillStyle = th.muted; ctx.fillText(HZ_LEVELS[l], kx + 2 * dot + 4 * s, cy + 2 * pd + f1 + f2 / 2 + 0.5); kx += 2 * dot + 4 * s + ctx.measureText(HZ_LEVELS[l]).width + gapK;
  }
  ctx.restore();
}
// The legend: text a little smaller than the subtitle, at most 30% of the picture's width and 36% of the map's height (but never too small to read), in the bottom left corner. w and h are its size in the picture.
function gifLegendSize(g) {
  const r = $('#legend').getBoundingClientRect(), on = r.width > 0 && r.height > 0;
  const ls = on ? Math.max(0.85 * g.u, Math.min(1.2 * g.u, 0.3 * g.W / r.width, 0.36 * g.mh / r.height)) : g.u;
  return { ls, lm: Math.round(12 * g.u), w: r.width * ls, h: r.height * ls };
}
// The parts of the map view, in screen px, where no name or station value may go: outside the picture, under the legend and under the station key.
function gifAvoid(g) {
  const c = g.crop, m = 6 * g.u / g.k, far = 1e5, L = gifLegendSize(g), out = [[-far, -far, c.x + m, far], [c.x + c.w - m, -far, far, far], [-far, -far, far, c.y + m], [-far, c.y + c.h - m, far, far]];
  if (L.w > 0) out.push([c.x, c.y + c.h - (L.h + 2 * L.lm) / g.k, c.x + (L.w + 2 * L.lm) / g.k, c.y + c.h]);
  if (S.stations) out.push([c.x + c.w - 180 * g.u / g.k, c.y, c.x + c.w, c.y + 46 * g.u / g.k]);
  return out;
}
async function gifCompose(ctx, g, ti, pos, n) {
  const th = { bg: gifCss('--surface', '#fff'), text: gifCss('--text', '#111'), muted: gifCss('--muted', '#667'), line: gifCss('--border', '#ccd'), accent: gifCss('--accent', '#26d'), map: gifCss('--map-bg', '#cdd5da') };
  const { W, H, k, u, s, hh, ft, mh } = g, tx = gifFrameText(ti), fam = getComputedStyle(document.body).fontFamily;
  const F = (w) => (q) => `${w} ${q}px ${fam}`;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = th.map; ctx.fillRect(0, 0, W, H);
  // map
  ctx.save();
  ctx.beginPath(); ctx.rect(0, hh, W, mh); ctx.clip();
  const now = $('#map').getBoundingClientRect();
  if (Math.round(now.width) !== g.mapW || Math.round(now.height) !== g.mapH) throw new Error('The window was resized during the export. Run it again without resizing.');
  for (const L of gifMapLayers()) {
    const r = L.el.getBoundingClientRect();
    ctx.globalAlpha = L.op;
    const x = (r.left - now.left - g.crop.x) * k, y = hh + (r.top - now.top - g.crop.y) * k, w = r.width * k, h = r.height * k;
    if (L.el.tagName === 'CANVAS' && Math.abs(L.el.width - w) < 1.5 && Math.abs(L.el.height - h) < 1.5) ctx.drawImage(L.el, Math.round(x), Math.round(y));          // drawn for this picture: copied pixel for pixel, never resampled
    else ctx.drawImage(L.el, x, y, w, h);
  }
  ctx.globalAlpha = 1;
  gifDrawHaz(ctx, g, th);          // after the map, before the legend and the title band
  const sn = $('#stnNote');
  if (S.stations && sn && !sn.hidden) {          // the station numbers carry their own unit (the legend may be metric): a small chip in the map's top right
    const label = sn.childNodes[0].textContent + sn.childNodes[1].textContent, fs = 12 * s, bh = 22 * s;
    ctx.font = `600 ${fs}px ${fam}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    const bw = ctx.measureText(label).width + 16 * s, bx = W - bw - Math.round(12 * u), by = hh + Math.round(12 * u);
    ctx.globalAlpha = 0.93; ctx.fillStyle = th.bg; gifRR(ctx, bx, by, bw, bh, 7 * u); ctx.fill(); ctx.globalAlpha = 1; ctx.strokeStyle = th.line; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = th.text; ctx.fillText(label, bx + 8 * s, by + bh / 2 + 0.5);
  }
  ctx.restore();
  ctx.globalAlpha = 1;
  const { ls, lm } = gifLegendSize(g);
  await gifDrawLegend(ctx, lm, hh + mh - lm, ls, W - 2 * lm);
  // title band
  ctx.globalAlpha = 1; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillStyle = th.bg; ctx.fillRect(0, 0, W, hh);
  ctx.fillStyle = th.line; ctx.fillRect(0, hh - 1, W, 1);
  const pad = Math.round(GIF_PAD * u), hd = g.head;
  ctx.textBaseline = 'alphabetic';
  const put = (text, weight, px, color, right, base) => { ctx.font = `${weight} ${(px * u).toFixed(2)}px ${fam}`; ctx.fillStyle = color; ctx.textAlign = right ? 'right' : 'left'; ctx.fillText(text, right ? W - pad : pad, Math.round(base * u)); };
  const info = tx.mode + ' \u00b7 ' + tx.init;
  if (hd.tall) {
    put(tx.title, 700, hd.title, th.text, false, 42);
    put(tx.valid, 600, hd.valid, th.text, false, 75); put(tx.local, 500, hd.sub, th.muted, true, 75);
    put(info, 500, hd.sub, th.muted, false, 103);
  } else {
    put(tx.title, 700, hd.title, th.text, false, 42); put(tx.valid, 600, hd.valid, th.text, true, 42);
    put(info, 500, hd.sub, th.muted, false, 69); put(tx.local, 500, hd.sub, th.muted, true, 69);
  }
  ctx.textBaseline = 'middle';
  // credit band with a progress strip along its bottom edge
  const fy = hh + mh;
  ctx.textAlign = 'left';
  ctx.fillStyle = th.bg; ctx.fillRect(0, fy, W, ft);
  ctx.fillStyle = th.line; ctx.fillRect(0, fy, W, 1);
  const bar = Math.max(2, Math.round(4 * u)), ty = fy + (ft - bar) / 2 + 0.5;
  const attr = 'Data: NOAA HRRR, RRFS · ' + (BASES[S.base].vector ? 'Map: Natural Earth, US Census Bureau, GeoNames' : String(BASES[S.base].attr || '').replace(/&copy;/g, '©'));
  ctx.fillStyle = th.text; gifFit(ctx, GIF_CREDIT, F(600), 15 * u, W - 2 * pad, 8 * u);
  const cw = ctx.measureText(GIF_CREDIT).width;
  ctx.fillText(GIF_CREDIT, pad, ty);
  ctx.fillStyle = th.muted; ctx.textAlign = 'right';
  const room = W - 2 * pad - cw - GIF_GAP * u;
  if (room > 80 * u) { gifFit(ctx, attr, F(500), 13 * u, room, 10 * u); if (ctx.measureText(attr).width <= room) ctx.fillText(attr, W - pad, ty); }
  ctx.fillStyle = th.line; ctx.fillRect(0, fy + ft - bar, W, bar);
  ctx.fillStyle = th.accent; ctx.fillRect(0, fy + ft - bar, Math.max(2, W * (pos + 1) / n), bar);
  ctx.textAlign = 'left';
}
async function gifShow(ti) {
  S.ti = ti;
  await render();
  for (let w = 0; w < 400 && $('#mapwrap').classList.contains('busy'); w++) await new Promise((r) => setTimeout(r, 50));          // another render may still be in flight
  if (S.ti !== ti) throw new Error('The time was changed during the export.');
  const lt = $('#legend .lt');
  if (lt && /^Could not load/.test(lt.textContent)) throw new Error(lt.textContent + ': ' + (($('#legend .cov') || {}).textContent || ''));
}
async function gifWaitBase() {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  for (let w = 0; w < 160 && baseLayer && baseLayer._loading; w++) await new Promise((r) => setTimeout(r, 50));
}
async function gifWaitHaz() {          // the hazard areas come from the forecast scan: start it if it has not, and wait until it has read every hour
  if (HZ.state === 'lean' || HZ.state === 'idle') { HZ.state = 'idle'; hzStart(); }
  for (let w = 0; w < 1200 && HZ.state !== 'done' && HZ.state !== 'error'; w++) {
    if (GF.cancel) throw new Error('cancelled');
    gifProgress(0, `Scanning the forecast for hazards (${HZ.total ? Math.round(100 * HZ.done / HZ.total) : 0}%)…`);
    await new Promise((r) => setTimeout(r, 100));
  }
  if (HZ.state !== 'done') throw new Error('The hazard scan did not finish, so the hazard areas cannot be drawn. Choose Off for hazard areas or try again.');
  hzUpdate();
}
const gifTick = () => new Promise((r) => setTimeout(r, 0));          // lets the page paint the progress bar and the cancel button work
function gifProgress(frac, text) { $('#gifBar').style.width = Math.round(clamp(frac, 0, 1) * 100) + '%'; $('#gifBusyText').textContent = text; }
function gifFrameList(o) {
  const a = clamp(o.from | 0, 0, S.times.length - 1), b = clamp(o.to | 0, 0, S.times.length - 1), st = Math.max(1, o.step | 0), L = [];
  for (let i = Math.min(a, b); i <= Math.max(a, b); i += st) L.push(i);
  return L;
}
// opts: from, to (indexes into S.times), step, delay (1/100 s), hold (1/100 s on the last frame), width (px), quality ('max' | 'opt' | 'small')
async function gifExport(opts) {
  if (GF.busy) throw new Error('An export is already running.');
  const o = Object.assign({ from: 0, to: S.times.length - 1, step: 1, delay: 50, hold: 150, width: 960, ratio: 4 / 3, quality: 'opt', haz: '' }, opts || {});
  const list = gifFrameList(o);
  if (list.length < 2) throw new Error('Pick at least two hours.');
  GF.busy = true; GF.cancel = false; syncLegendVis();
  const keepTi = S.ti;
  stopPlay(); closePops();
  $('#gifBusy').hidden = false; $('#gifCancel').disabled = false; $('#gifBusyTitle').textContent = 'Making your GIF';
  let res = null, err = null;
  try {
    const g = gifPlan(o);
    const cv = document.createElement('canvas'); cv.width = g.W; cv.height = g.H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    // From here every layer is drawn at the picture's own resolution, with names, markers and lines at the size that suits the picture instead of the screen (a 12 px name becomes about 16 px in 960).
    BM.exp = { dens: g.k, sty: clamp(1.35 * g.u / g.k, 0.4, 1.8) };
    await gifShow(list[0]);          // the legend as the export draws it, whose size says which part of the map it covers
    BM.exp.avoid = gifAvoid(g);
    BM.redraw();
    await gifWaitBase();
    GF.haz = o.haz && HZ.ok && HZ_GROUPS.some((x) => x.key === o.haz) ? o.haz : '';
    if (GF.haz) await gifWaitHaz();
    // pass 1: a handful of evenly spaced hours give the colour palette that every frame will share
    const ns = Math.min(8, list.length), H = gifHistNew();
    for (let q = 0; q < ns; q++) {
      if (GF.cancel) throw new Error('cancelled');
      const pos = Math.round(q * (list.length - 1) / Math.max(1, ns - 1));
      gifProgress(0.04 * q / ns, `Choosing colors (${q + 1} of ${ns})…`);
      await gifShow(list[pos]); await gifCompose(ctx, g, list[pos], pos, list.length);
      gifHistAdd(H, ctx.getImageData(0, 0, g.W, g.H).data, 2);
      await gifTick();
    }
    const pl = gifPalette(H, 255, 0.5), lut = gifLut(pl.pal, pl.n, H), d = GIF_QUAL[o.quality] != null ? GIF_QUAL[o.quality] : 2, close = d > 0 ? gifClose(pl.pal, pl.n, d) : null;
    const wr = gifWriter(g.W, g.H, pl.pal, 0), idx = new Uint8Array(g.W * g.H), t0 = performance.now();
    // pass 2: every frame, in order
    for (let q = 0; q < list.length; q++) {
      if (GF.cancel) throw new Error('cancelled');
      const eta = q ? Math.round((performance.now() - t0) / q * (list.length - q) / 1000) : 0;
      gifProgress(0.05 + 0.93 * q / list.length, `Frame ${q + 1} of ${list.length} · ${(wr.bytes / 1048576).toFixed(1)} MB so far${eta > 2 ? ` · about ${eta} s left` : ''}`);
      await gifShow(list[q]); await gifCompose(ctx, g, list[q], q, list.length);
      gifIndex(ctx.getImageData(0, 0, g.W, g.H).data, lut, idx);
      wr.add(idx, o.delay + (q === list.length - 1 ? o.hold : 0), close);
      await gifTick();
    }
    gifProgress(0.99, 'Finishing…');
    const blob = new Blob(wr.end(), { type: 'image/gif' });
    res = { blob, frames: list.length, w: g.W, h: g.H, bytes: blob.size, colors: pl.n, list };
  } catch (e) { err = e; }
  finally {
    gifSvgCache.clear();
    GF.busy = false; GF.haz = ''; syncLegendVis();
    $('#gifBusy').hidden = true;
    S.ti = keepTi; BM.exp = null; BM.redraw();
    try { await render(); } catch (e) { /* the page shows its own error */ }
  }
  if (err) throw err;
  return res;
}
const gifTimeLabel = (t) => { const d = new Date(t), z = gifZ(t); return `${d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric' })} · ${z.z} ${z.md}`; };
function gifOptions() {
  return { from: +$('#selGifFrom').value, to: +$('#selGifTo').value, step: +$('#selGifStep').value, delay: +$('#selGifSpeed').value, width: GIF_SIZES[$('#selGifSize').value], ratio: GIF_SHAPES[$('#selGifShape').value], quality: $('#selGifQual').value, haz: $('#selGifHaz').value };
}
function gifSummary() {
  const o = gifOptions(), n = gifFrameList(o).length, g = gifPlan(o);
  const slow = n > 72 || n * g.W * g.H > 120e6;
  $('#gifSummary').innerHTML = `<b>${n} frame${n === 1 ? '' : 's'}</b> &middot; ${g.W}&times;${g.H} px${o.ratio ? ' &middot; ' + $('#selGifShape').value : ''}` +
    (slow ? '<br><span class="gifwarn">That is a lot of picture. Try a larger step or a smaller size to keep the file easy to share.</span>' : '');
  if (o.haz) $('#gifSummary').innerHTML += `<br><small>${HZ.state === 'done' ? 'Hazard areas: ' + (HZ_GROUPS.find((x) => x.key === o.haz) || {}).name + ', outlined at each frame\u2019s hour.' : 'Hazard areas need the forecast scan, which will run first.'}</small>`;
  $('#btnGifMake').disabled = n < 2 || GF.busy;
  gifFrameUpdate();
}
// the dashed frame on the map: the part of the view that goes into the picture
function gifFrameUpdate() {
  const f = $('#gifFrame');
  if (openPop !== 'gif') { f.hidden = true; return; }
  const o = gifOptions(), g = gifPlan(o), wr = $('#mapwrap').getBoundingClientRect();
  if (!o.ratio || (g.crop.w >= g.mapW - 1 && g.crop.h >= g.mapH - 1)) { f.hidden = true; return; }
  f.style.left = (g.mr.left - wr.left + g.crop.x) + 'px'; f.style.top = (g.mr.top - wr.top + g.crop.y) + 'px'; f.style.width = g.crop.w + 'px'; f.style.height = g.crop.h + 'px'; f.hidden = false;
}
function gifHazFill() {          // the hazard choices: off, or one hazard group; the one outlined on the map is offered first time
  const sel = $('#selGifHaz');
  if (!HZ.ok) { sel.innerHTML = '<option value="">Off (not available)</option>'; sel.disabled = true; return; }
  const keep = sel.value, built = sel.options.length > 1;
  if (!built) sel.innerHTML = '<option value="">Off</option>' + HZ_GROUPS.map((x) => `<option value="${x.key}">${x.name}</option>`).join('');
  sel.disabled = false;
  if (!built && HZ.focus && HZ.focus.group) sel.value = HZ.focus.group; else if (keep) sel.value = keep;
}
function gifOpen() {
  const n = S.times.length;
  gifHazFill();
  for (const id of ['#selGifFrom', '#selGifTo']) {
    const sel = $(id), keep = sel.value;
    if (sel.options.length !== n) {
      sel.innerHTML = S.times.map((t, i) => `<option value="${i}">${gifTimeLabel(t)}</option>`).join('');
      sel.value = id === '#selGifFrom' ? String(pickStartTime()) : String(n - 1);
    } else if (keep !== '') sel.value = keep;
  }
  gifSummary();
}
async function gifMake() {
  const o = gifOptions();
  $('#btnGifMake').disabled = true;
  let r;
  try { r = await gifExport(o); }
  catch (e) {
    if (String(e.message) !== 'cancelled') toast(/SecurityError|tainted|insecure/i.test(e.name + e.message) ? 'The browser would not let the page read the basemap tiles. Choose a vector basemap in Display and try again.' : 'GIF export failed: ' + (e.message || e));
    gifSummary(); if (openPop !== 'gif') togglePop('gif');
    return;
  }
  if (GF.url) URL.revokeObjectURL(GF.url);
  GF.url = URL.createObjectURL(r.blob);
  const c = S.man.models[S.mode === 'rrfs' ? 'rrfs' : 'hrrr'] || S.man.models.hrrr || S.man.models.rrfs, cyc = c ? new Date(c.cycle) : new Date();
  const ymdh = `${cyc.getUTCFullYear()}${String(cyc.getUTCMonth() + 1).padStart(2, '0')}${String(cyc.getUTCDate()).padStart(2, '0')}${String(cyc.getUTCHours()).padStart(2, '0')}`;
  GF.name = `winter-wx_${String(S.product).replace(/[^\w-]/g, '')}_${S.mode}_init${ymdh}Z_${r.frames}fr.gif`;
  $('#gifPrev').src = GF.url; $('#gifPrev').width = r.w; $('#gifPrev').height = r.h;
  const dl = $('#gifDl'); dl.href = GF.url; dl.download = GF.name;
  $('#gifMeta').innerHTML = `${r.frames} frames &middot; ${r.w}&times;${r.h} px &middot; <b>${r.bytes >= 1048576 ? (r.bytes / 1048576).toFixed(1) + ' MB' : Math.round(r.bytes / 1024) + ' KB'}</b>`;
  $('#gifResult').hidden = false;
  gifSummary();
  if (openPop !== 'gif') togglePop('gif');
  WX.lastGif = r;
}
// </gif-ui>

// ================================================================================== UI
const POPULAR = ['v_rb', 'v_snow', 'v_crystal', 'v_snowlik', 'v_q6', 't2m', 'v_ptrefl'];          // listed first in the product menu
function buildProductMenu() {
  const items = S.man.products.filter((p) => !p.hidden).map((p) => Object.assign({}, p));
  for (const v of VIRTUAL) {
    if (v.aux) continue;
    if (v.parts && !v.parts.every((q) => S.pby[q.key])) continue;
    if (v.need && !v.need.every((k) => S.pby[k])) continue;
    if (v.kind === 'snsq' && !SNSQ_KEYS.every((k) => S.pby[k])) continue;
    if (v.kind === 'crystal' && !['cry', 'rb_sn', 'rb_pl', 'qpf'].every((k) => S.pby[k])) continue;          // data from before the crystal product: leave it out
    if ((v.kind === 'tsnow' || v.kind === 'ltgidx') && !TSNOW_KEYS.every((k) => S.pby[k])) continue;          // data from before this product existed: leave it out rather than fail
    const k = items.findIndex((p) => p.key === v.after);
    if (v.first) { const g = items.findIndex((p) => p.group === v.group); items.splice(g < 0 ? 0 : g, 0, v); }
    else if (k >= 0) items.splice(k + 1, 0, v);
    else items.push(v);
  }
  S.items = [];
  const groups = S.man.groups.slice();
  for (const [key, label, after] of NEW_GROUPS) if (!groups.some((g) => g.key === key)) groups.splice(groups.findIndex((g) => g.key === after) + 1 || groups.length, 0, { key, label: titleCase(label) });
  for (const g of groups) for (const p of items.filter((q) => q.group === g.key)) S.items.push({ key: p.key, label: p.label, group: g.label, unit: p.unit });
  if (!S.items.some((i) => i.key === S.product)) S.product = 't2m';
  $('#productName').textContent = productSpec(S.product).label;
}
// ---- the product dropdown: a short "Popular" list, then every group; type to filter (a few letters of "crystal", "6 h snow", "wet bulb")
let prodSel = 0;
const itemRow = (i, withGroup) => `<li role="option" data-k="${i.key}"${i.key === S.product ? ' class="cur" aria-selected="true"' : ''}><span>${i.label}</span><small>${withGroup ? i.group : (i.unit && i.unit !== 'type' ? i.unit : '')}</small></li>`;
function fillProducts() {
  const q = $('#prodQ').value.toLowerCase().split(/\s+/).filter(Boolean), items = S.items || [];
  let html = '';
  if (!q.length) {
    const pop = POPULAR.map((k) => items.find((i) => i.key === k)).filter(Boolean);
    html = '<li class="grp" role="presentation">Popular</li>' + pop.map((i) => itemRow(i)).join('');
    let g = null;
    for (const i of items) { if (i.group !== g) { g = i.group; html += `<li class="grp" role="presentation">${g}</li>`; } html += itemRow(i); }
  } else {
    html = items.filter((i) => q.every((t) => (i.label + ' ' + i.group).toLowerCase().includes(t))).slice(0, 60).map((i) => itemRow(i, true)).join('') || '<li class="none">No product matches</li>';
  }
  $('#prodList').innerHTML = html;
  prodSel = 0; markProd(false);
}
function markProd(scroll) {
  const rows = [...document.querySelectorAll('#prodList li[data-k]')];
  rows.forEach((li, n) => li.classList.toggle('sel', n === prodSel));
  if (scroll && rows[prodSel]) rows[prodSel].scrollIntoView({ block: 'nearest' });
}
function moveProd(d) {
  const n = document.querySelectorAll('#prodList li[data-k]').length;
  if (!n) return;
  prodSel = (prodSel + d + n) % n; markProd(true);
}
// ---- dropdown panels. One is open at a time; they close on an outside click, on Escape, and when their choice is made.
const POPS = { product: ['#btnProduct', '#popProduct'], info: ['#btnInfo', '#popInfo'], layers: ['#btnLayers', '#popLayers'], display: ['#btnDisplay', '#popDisplay'], haz: ['#btnHaz', '#popHaz'], gif: ['#btnGif', '#popGif'] };
let openPop = null;
const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
function closePops() {
  for (const k of Object.keys(POPS)) { $(POPS[k][1]).hidden = true; $(POPS[k][0]).setAttribute('aria-expanded', 'false'); }
  $('#scrim').classList.remove('on'); openPop = null;
  $('#gifFrame').hidden = true;
}
function togglePop(name) {
  const was = openPop;
  closePops();
  if (was === name) return;
  const btn = $(POPS[name][0]), pop = $(POPS[name][1]);
  pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); openPop = name;
  if (isPhone()) { pop.style.left = pop.style.right = ''; $('#scrim').classList.add('on'); }
  else {          // under the button that opened it, kept inside the map area
    const wr = $('#mapwrap').getBoundingClientRect(), br = btn.getBoundingClientRect();
    pop.style.right = 'auto';
    pop.style.left = Math.max(8, Math.min(br.left - wr.left, wr.width - pop.offsetWidth - 8)) + 'px';
  }
  if (name === 'haz') hzOpen();
  if (name === 'gif') gifOpen();
  if (name === 'product') {
    $('#prodQ').value = ''; fillProducts();
    if (!matchMedia('(pointer: coarse)').matches) $('#prodQ').focus();
    const cur = $('#prodList li.cur'); if (cur) { prodSel = [...document.querySelectorAll('#prodList li[data-k]')].indexOf(cur); markProd(false); cur.scrollIntoView({ block: 'center' }); }
  }
}
// ---- controls that only matter for some products appear only for those
function syncControls() {
  const spec = productSpec(S.product); if (!spec) return;
  const k = spec.kind, thr = ['type', 'cat', 'ptrefl', 'crystal', 'snowlik', 'ltgidx', 'tsnow'].includes(k) || spec.mask_precip || spec.mask_snow;
  $('#ctlCry').hidden = !(k === 'crystal' || spec.mask_snow);
  $('#ctlAccum').hidden = !((k === 'precip' && !spec.hrs) || (TOTAL_KINDS.has(k) && k !== 'precip' && k !== 'runmax'));
  $('#ctlRatio').hidden = !spec.chosen;
  $('#ctlW').hidden = S.mode !== 'blend';
  $('#rowMethod').hidden = S.mode !== 'blend' || k === 'ens';          // a minimum, mean or maximum product pools the two models its own way
  $('#rowThr').hidden = !thr;
  $('#chkSelf').closest('label').hidden = !(spec.contours && spec.contours.length);          // nothing to switch for a product without contour lines
}
function setSelect(sel, value, text) {          // select a value, adding the option first if a shared link asked for one the list does not have
  value = String(value);
  if (![...sel.options].some((o) => o.value === value)) { const o = document.createElement('option'); o.value = value; o.textContent = text || value; sel.appendChild(o); }
  sel.value = value;
}
const wText = (r) => `HRRR ${100 - r} · RRFS ${r}`;
function buildControls() {
  const w = $('#selW'); w.innerHTML = '';
  for (let r = 10; r <= 90; r += 10) { const o = document.createElement('option'); o.value = r; o.textContent = wText(r); w.appendChild(o); }
  const t = $('#selThr'); t.innerHTML = '';
  for (const v of [0.001, 0.003, 0.005, 0.01, 0.02, 0.05]) { const o = document.createElement('option'); o.value = v; o.textContent = `${v.toFixed(3)} in/h${v === 0.003 ? ' (default)' : ''}`; t.appendChild(o); }
}
function syncValues() {          // put the state into the dropdowns (at startup, from the link)
  const r = Math.round(S.w * 100);
  setSelect($('#selMode'), S.mode); setSelect($('#selW'), r, wText(r));
  $('#selCry').value = S.cryMix ? 'mix' : String(S.cryP);
  setSelect($('#selAccum'), S.accum); setSelect($('#selRatio'), S.ratio); setSelect($('#selMethod'), S.method);
  setSelect($('#selOpacity'), Math.round(S.opacity * 100), Math.round(S.opacity * 100) + '%'); setSelect($('#selThr'), S.thr, S.thr.toFixed(3) + ' in/h');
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
// "HRRR 06Z 12/2": a model and the cycle it is on
function cycleLabel(m) {
  const mi = S.man.models[m];
  if (!mi) return MLABEL[m];
  const c = new Date(mi.cycle);
  return `${MLABEL[m]} ${String(c.getUTCHours()).padStart(2, '0')}Z ${c.getUTCMonth() + 1}/${c.getUTCDate()}`;
}
function updateRunInfo() {
  const man = S.man, parts = [];
  for (const m of MODELS) {
    if (!man.models[m]) continue;
    const b = buildState(m);
    parts.push(cycleLabel(m) + (b && !b.done ? ` <span class="flag live" title="This run is still coming in from NOAA; the hours it has not reached yet are filled in from the run before it">f${String(b.n - 1).padStart(2, '0')}/f${String(b.last).padStart(2, '0')}${b.filler ? ' + earlier run' : ''}</span>` : ''));
  }
  const age = Math.max(0, Math.round((Date.now() - Date.parse(man.generated)) / 60e3));
  const ageTxt = age < 90 ? `${age} min ago` : `${Math.round(age / 60)} h ago`;
  $('#runinfo').innerHTML = `${parts.join(' &middot; ')}<span class="flag">updated ${ageTxt}</span>`;
}
function setMode(m) {
  S.mode = m; $('#selMode').value = m;
  syncControls(); render(); saveHash(); hzUpdateSoon();
}
function setProduct(k) {
  if (!S.pby[k]) k = 't2m';
  S.product = k; S.cryOnly = 0;
  $('#productName').textContent = productSpec(k).label;
  closePops(); syncControls(); render(); saveHash();
}
function setTheme(t) {
  S.theme = t; document.body.classList.toggle('dark', t === 'dark'); $('#btnTheme').textContent = t === 'dark' ? 'Light' : 'Dark';
  if (t === 'dark' && S.base === 'light') setBase('dark'); else if (t === 'light' && S.base === 'dark') setBase('light');
  try { localStorage.setItem('wxb-theme', t); } catch (e) { /* private mode */ }
  render(); saveHash();
}
let hashTimer = null;
// The address after # keeps the view you are looking at, in plain words: #product=v_snow&model=blend&rrfs_weight=50&basemap=light&window=6h&snow_ratio=kuchera&opacity=85&lat=44.570&lon=-70.630&zoom=8&time=2026-12-01T18Z
// (plus contours=, theme=dark, crystal_snow_chance=, crystal_mix=yes and layers=). The older short names (p, m, w, b, a, r, o, ll, l, t, d, cp, cm, ov) are still read, so saved links keep working.
const HASH_LAYERS = [['states', 'states'], ['counties', 'counties'], ['labels', 'labels'], ['relief', 'relief'], ['grat', 'graticule'], ['scale', 'scalebar'], ['shore', 'shoreline']];
const hashEnc = (v) => encodeURIComponent(v).replace(/%2C/g, ',').replace(/%3A/g, ':');
function hashEncode(o) {
  const q = [];
  const add = (k, v) => q.push(k + '=' + hashEnc(v));
  add('product', o.product); add('model', o.mode);
  if (o.mode === 'blend') add('rrfs_weight', Math.round(o.w * 100));
  add('basemap', o.base); add('window', o.accum === 'run' ? 'run' : o.accum + 'h'); add('snow_ratio', o.ratio); add('opacity', Math.round(o.opacity * 100));
  if (o.lat != null) { add('lat', o.lat.toFixed(3)); add('lon', o.lon.toFixed(3)); add('zoom', o.zoom); }
  if (o.lines && o.lines.length) add('contours', o.lines.join(','));
  if (o.time != null) add('time', new Date(o.time).toISOString().slice(0, 13) + 'Z');
  if (o.theme === 'dark') add('theme', 'dark');
  if (o.cryP !== 50) add('crystal_snow_chance', o.cryP);
  if (o.cryMix) add('crystal_mix', 'yes');
  if (o.product === 'v_snsq' && o.sqLines) add('squall_lines', o.sqLines.length ? o.sqLines.join(',') : 'none');          // 'none' so that switching every line off is remembered
  add('layers', HASH_LAYERS.filter((x) => o.layers[x[0]]).map((x) => x[1]).join(','));
  return q.join('&');
}
function hashDecode(str) {
  const p = new URLSearchParams(String(str).replace(/^#/, '')), h = {};
  const get = (n, old) => { const v = p.get(n); return v != null && v !== '' ? v : p.get(old); };
  const product = get('product', 'p'), mode = get('model', 'm'), w = get('rrfs_weight', 'w'), base = get('basemap', 'b'), op = get('opacity', 'o'), t = get('time', 't');
  const acc = (get('window', 'a') || '').replace(/h$/, ''), ratio = get('snow_ratio', 'r'), lines = get('contours', 'l'), cp = get('crystal_snow_chance', 'cp');
  if (product) h.product = product;
  if (['hrrr', 'rrfs', 'blend', 'diff'].includes(mode)) h.mode = mode;
  if (w != null && w !== '' && isFinite(+w)) h.w = clamp(+w / 100, 0, 1);
  if (base) h.base = base;
  if (['1', '3', '6', '12', '24', 'run'].includes(acc)) h.accum = acc;
  if (ratio && ['12', '13', 'kuchera', 'cobb', 'kakq', 'model'].includes(ratio)) h.ratio = ratio;
  if (op && isFinite(+op)) h.opacity = clamp(+op / 100, 0.2, 1);
  if (lines) h.lines = lines.split(',').filter(Boolean);
  const tm = t && /^(\d{4}-\d{2}-\d{2}T\d{2})(?::\d{2})?Z?$/.exec(t);
  if (tm) h.t = tm[1];
  const lat = p.get('lat'), lon = p.get('lon'), zoom = p.get('zoom');
  if (lat != null && lon != null && zoom != null && [lat, lon, zoom].every((x) => x !== '' && isFinite(+x))) h.view = [+lat, +lon, +zoom];
  else if (p.get('ll')) { const a = p.get('ll').split(',').map(Number); if (a.length === 3 && a.every((x) => isFinite(x))) h.view = a; }
  if (p.get('theme') === 'dark' || p.get('d')) h.dark = true;
  if (['30', '50', '70'].includes(cp)) h.cryP = +cp;
  if (p.get('crystal_mix') === 'yes' || p.get('cm') === '1') h.cryMix = true;
  if (p.has('squall_lines')) h.sq = p.get('squall_lines').split(',').filter((k) => k && k !== 'none');
  if (p.has('layers')) {          // kept in the older one-letter form the page applies: s c n r g k, x = no shoreline, - = explicit
    const on = new Set(p.get('layers').split(','));
    h.ov = HASH_LAYERS.filter((x) => x[0] !== 'shore' && on.has(x[1])).map((x) => ({ states: 's', counties: 'c', labels: 'n', relief: 'r', grat: 'g', scale: 'k' })[x[0]]).join('') + (on.has('shoreline') ? '' : 'x') + '-';
  } else if (p.get('ov')) h.ov = p.get('ov');
  return h;
}
function saveHash() {
  if (hashTimer) return;
  hashTimer = setTimeout(() => {
    hashTimer = null;
    if (!map) return;
    const c = map.getCenter();
    try {
      history.replaceState(null, '', '#' + hashEncode({ product: S.product, mode: S.mode, w: S.w, base: S.base, accum: S.accum, ratio: S.ratio, opacity: S.opacity, lat: c.lat, lon: c.lng, zoom: map.getZoom(),
        lines: Object.keys(S.lines).filter((k) => S.lines[k]), time: S.times[S.ti], theme: S.theme, cryP: S.cryP, cryMix: S.cryMix, sqLines: Object.keys(S.sqLines).filter((k) => S.sqLines[k]), layers: S }));
    } catch (e) { /* ignore */ }
  }, 500);
}
function loadHash() { return hashDecode(location.hash); }

function toast(msg, action) {
  const t = $('#toast');
  t.innerHTML = msg + (action ? '<button id="toastBtn">' + action.label + '</button>' : '');
  t.style.display = 'block';
  if (action) $('#toastBtn').onclick = action.fn;
  else setTimeout(() => { t.style.display = 'none'; }, 5000);
}
// A new manifest of the same format is taken in place, so hours appear on the map as the build publishes them; anything else (a new format or grid) asks for a reload.
// The decoded frames of an hour never change, so what is on screen stays; only the files that grew are read again.
function sameShape(a, b) { return a.version === b.version && a.grid.nx === b.grid.nx && a.grid.ny === b.grid.ny && a.products.length === b.products.length; }
function manifestNews(oldMan, man) {
  const out = [];
  for (const m of MODELS) {
    const a = oldMan.models[m], b = man.models[m];
    if (!b) continue;
    if (!a || a.base !== b.base) out.push(`${MLABEL[m]} ${b.cycle.slice(11, 13)}Z run`);
    else if (b.runs[b.base].n > a.runs[a.base].n) out.push(`${MLABEL[m]} f${String(b.runs[b.base].n - 1).padStart(2, '0')}`);
  }
  return out;
}
function applyManifest(man) {
  const oldMan = S.man, tNow = S.times[S.ti];
  S.man = man;
  buildTimeline();
  S.ti = Math.max(0, S.times.indexOf(tNow) >= 0 ? S.times.indexOf(tNow) : S.times.findIndex((t) => t >= tNow));
  if (S.ti < 0 || S.times[S.ti] === undefined) S.ti = S.times.length - 1;
  $('#rngTime').value = S.ti;
  updateRunInfo();
  const news = manifestNews(oldMan, man);
  toast(news.length ? 'New model data: ' + news.join(', ') + '.' : 'Model data updated.');
  HZ.state = 'idle'; HZ.token++;
  if (HZ.ok) setTimeout(hzStart, 400);
  render();
}
let pollTimer = 0;
const anyBuilding = () => MODELS.some((m) => { const b = S.man && S.man.models[m] && buildState(m); return b && !b.done; });
async function pollManifest() {
  clearTimeout(pollTimer);
  try {
    if (document.hidden) return;
    const r = await fetch(DATA + 'manifest.json?_=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const m = await r.json();
    if (m.generated === S.man.generated) updateRunInfo();
    else if (sameShape(S.man, m)) applyManifest(m);
    else toast('New model data is available.', { label: 'Reload', fn: () => location.reload() });
  } catch (e) { /* offline */ }
  finally { pollTimer = setTimeout(pollManifest, anyBuilding() ? 2 * 60e3 : 5 * 60e3); }          // a run still coming in is looked at more often
}

// ================================================================================== station values
// The model's value at each airport weather station, written on the map as numbers for whatever product is showing (Layers > Station values). The stations are the METAR airports in
// basemap.json (see basemap.py); each takes the value of the 3 km cell it sits in, so it is the forecast at the airport, not an observation. The map's own unit and the hover card
// stay as the product has them; the numbers here are in imperial units, so a metric product (850 hPa temperature in °C, sea-level pressure in hPa, thickness in m) is converted.
// Units with no everyday imperial form (J/kg, K, PVU, dBZ, dam, percent) are left as they are.
const STN_IMPERIAL = {
  '°C': { unit: '°F', abs: (v) => v * 1.8 + 32, delta: (v) => v * 1.8, dec: 0 },
  hPa: { unit: 'inHg', abs: (v) => v * 0.029530, dec: 2 },
  m: { unit: 'ft', abs: (v) => v * 3.28084, dec: 0 },
  'm/s': { unit: 'mph', abs: (v) => v * 2.23694, dec: 1 },
  '°C/km': { unit: '°F/1000 ft', abs: (v) => v * 0.54864, dec: 1 },
  'fl/km²/5min': { unit: 'fl/mi²/5min', abs: (v) => v * 2.58999, dec: 2 },
};
// Visibility is written the way an automated station (ASOS/AWOS) reports it in a METAR: only these statute-mile values exist, the nearest one is used, a value halfway between two
// takes the lower (FMH-1), anything under a quarter mile is "less than 1/4" (M1/4SM in the raw report) and 10 is the top. The hover card keeps the model's decimal value.
const METAR_VIS = [[0.25, '1/4'], [0.5, '1/2'], [0.75, '3/4'], [1, '1'], [1.25, '1 1/4'], [1.5, '1 1/2'], [1.75, '1 3/4'], [2, '2'], [2.5, '2 1/2'], [3, '3'], [4, '4'], [5, '5'], [6, '6'], [7, '7'], [8, '8'], [9, '9'], [10, '10']];
function metarVis(v) {
  const e = 1e-4;          // blended values are 32-bit: 0.25 may arrive as 0.24999999
  if (v < 0.25 - e) return '<1/4 mi';
  let k = 0;
  while (k < METAR_VIS.length - 1 && v > (METAR_VIS[k][0] + METAR_VIS[k + 1][0]) / 2 + e) k++;
  return METAR_VIS[k][1].replace(' ', '\u2002') + ' mi';          // a wider space, so that 1 1/4 cannot be read as 11/4 in small type
}
const stnIsVis = (spec) => !!spec && spec.key === 'vis' && S.mode !== 'diff';          // a difference between the models is not a reportable visibility: it stays a signed decimal
const STN_TYPES = ['RA', 'SN', 'PL', 'ZR'];          // in the order of the type maps' four probabilities: rain, snow, sleet, freezing rain
const STN_TYPE_NOTE = 'RA rain · SN snow · PL sleet · ZR freezing rain';
const stnInitials = (label) => { const w = label.split(/\s+/); return w.length > 1 ? w.map((x) => x[0]).join('').toUpperCase() : label.slice(0, 4); };
// how the numbers of this product are written: the converting function, the decimals, the unit shown in the note; a difference map converts differences (no +32)
function stnFormat(spec, res) {
  const cat = res && (res.kind === 'type' || res.kind === 'ptrefl' || res.kind === 'crystal');
  if (cat) return { cat: true, unit: res.kind === 'crystal' ? 'snow crystal habit (initials)' : STN_TYPE_NOTE };
  if (stnIsVis(spec)) return { cat: false, diff: false, vis: true, unit: 'mi' };
  const diff = S.mode === 'diff', c = STN_IMPERIAL[spec.unit];
  const unit = c ? c.unit : (spec.unit && spec.unit !== 'type' ? spec.unit : '');
  return { cat: false, diff, f: c ? (diff && c.delta ? c.delta : c.abs) : (v) => v, dec: c ? c.dec : (spec.decimals != null ? spec.decimals : 1), unit };
}
// the text for one station, or null where the product has no value there
function stnText(res, fm, idx) {
  if (res.kind === 'type' || res.kind === 'ptrefl') {
    let best = 0.05 - 1e-9, bi = -1;
    res.P.forEach((a, k) => { if (a[idx] > best) { best = a[idx]; bi = k; } });
    return bi < 0 ? '–' : STN_TYPES[bi];
  }
  if (res.kind === 'crystal') { const c = res.C ? res.C[idx] : 0; return c ? stnInitials(CRYSTALS[c - 1].label) : '–'; }
  const v = res.B ? res.B[idx] : NaN;
  if (!(v === v)) return null;
  if (fm.vis) return metarVis(v);
  const x = fm.f(v);
  let s = x.toFixed(fm.dec);
  if (/^-0(\.0+)?$/.test(s)) s = s.slice(1);                       // -0.0 is just 0.0
  if (fm.diff && +s > 0) s = '+' + s;
  return s;
}
// Where each station's label goes. items are in priority order, each {x, y, tw, iw}: the dot's screen position and the widths of its number and name. taken holds boxes that are
// not to be covered (the base map's place names and markers). The dot has to sit clear of every box; the label then takes the first side of the dot where it fits (right, left, below
// right, above right, below left, above left). A station with no room is left out and appears when you zoom in. Returns the stations that were placed, with where to draw each part.
const STN_SIDES = [[7, 0, 'left'], [-7, 0, 'right'], [6, 13, 'left'], [6, -13, 'left'], [-6, 13, 'right'], [-6, -13, 'right']];
function stnLayout(items, taken, showId) {
  const used = [], out = [], hit = (r) => taken.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]) || used.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]);
  for (const it of items) {
    const dot = [it.x - 4, it.y - 4, it.x + 4, it.y + 4];
    if (hit(dot)) continue;
    const w = Math.max(it.tw, showId ? it.iw : 0);
    for (const [dx, dy, al] of STN_SIDES) {
      const vx = it.x + dx, vy = it.y + dy, x0 = al === 'left' ? vx : vx - w, r = [x0 - 2, vy - (showId ? 16 : 8), x0 + w + 2, vy + 8];
      if (hit(r)) continue;
      used.push(dot, r);
      out.push({ it, vx, vy, al, box: r });
      break;
    }
  }
  return out;
}
// The value for each town name is its own layer, under the names, and is placed around them. towns are {box} (a name's box on the screen) in priority order, taken the boxes that are
// not to be covered (every name and marker, the airports already placed). A chip of cw x ch goes below its name, aligned with the start of the name, else below and aligned with its end,
// else to the right of the name, else to the left; a town with no room has no value until you zoom in. Returns [{t, x0, y0}].
function stnChipLayout(towns, taken, cw, ch) {
  const used = [], out = [], hit = (r) => taken.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]) || used.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]);
  for (const t of towns) {
    const b = t.box, my = (b[1] + b[3]) / 2 - ch / 2;
    for (const [x0, y0] of [[b[0] + 2, b[3]], [b[2] - 2 - cw, b[3]], [b[2], my], [b[0] - cw, my]]) {
      const r = [x0, y0, x0 + cw, y0 + ch];
      if (hit(r)) continue;
      used.push(r); out.push({ t, x0, y0 });
      break;
    }
  }
  return out;
}
let stnCv = null, stnPts = null, stnPlaced = [];
function stnStations() {          // the stations that fall inside the model grid, with the index of their cell; made once, the grid does not move
  if (stnPts || !BM.stations || !G.nx) return stnPts || [];
  stnPts = BM.stations.map((s) => ({ id: s[0], lat: s[1], lon: s[2], rank: s[3], idx: cellAt(s[1], s[2]) })).filter((s) => s.idx >= 0);
  return stnPts;
}
// The layout does not depend on the numbers (every station reserves the same box), so it stays put as you step through hours or change product.
const STN_W = 36, STN_IDW = 24;
const STN_VIS_W = 50;          // visibility is wider ('1 3/4 mi'), so it has its own box and the names are placed again when it is chosen
const stnW = () => (stnIsVis(productSpec(S.product)) ? STN_VIS_W : STN_W);
const stnZoomRank = (z) => (z <= 6 ? 0 : z <= 7 ? 1 : 2);          // zoomed far out only the airline airports, then the other big ones at zoom 7, every station from zoom 8
const stnSty = () => (BM.exp ? BM.exp.sty : 1);          // screen pixels in a style pixel: 1 but while a GIF is made (see fitCanvas in basemap.js)
let stnFirst = null, stnAsked = '';
function stnViewKey() { const c = map.getCenter(), z = map.getZoom(), sz = map.getSize(); return [z, c.lat.toFixed(5), c.lng.toFixed(5), sz.x, sz.y, !!S.stations, stnW(), stnSty()].join('|'); }
function stnItems(lo, hi) {          // the stations of ranks lo..hi that are on screen, with their screen position, in priority order (the list is sorted by rank)
  const q = stnSty(), sz = map.getSize().divideBy(q), out = [];
  for (const s of stnStations()) {
    if (s.rank < lo || s.rank > hi) continue;
    const p = map.latLngToContainerPoint([s.lat, s.lon]).divideBy(q);
    if (p.x < -40 || p.y < -24 || p.x > sz.x + 40 || p.y > sz.y + 24) continue;
    out.push({ s, x: p.x, y: p.y, tw: stnW(), iw: STN_IDW });
  }
  return out;
}
const stnBoxesOf = (placed) => placed.flatMap((q) => [q.box, [q.it.x - 4, q.it.y - 4, q.it.x + 4, q.it.y + 4]]);
// Pass 1: the airline airports and the other large and medium ones are placed before the place names, around the country, state and water names already down (taken), and the base map
// then places its town names around them. The small stations come after the names (pass 2 in drawStations). Called by the base map in the middle of its own label placement.
function stnPass1(taken) {
  if (!map || !S.stations || !S.cur || !BM.stations) { stnFirst = null; return []; }
  const z = map.getZoom(), placed = stnLayout(stnItems(0, Math.min(1, stnZoomRank(z))), taken, z >= 8);
  stnFirst = { key: stnViewKey(), placed };
  return stnBoxesOf(placed);
}
function drawStations() {
  if (!map) return;
  if (!stnCv) { stnCv = document.createElement('canvas'); stnCv.style.position = 'absolute'; stnCv.style.pointerEvents = 'none'; map.getPane('stn').appendChild(stnCv); }
  const note = $('#stnNote'), res = S.cur, list = S.stations && res ? stnStations() : [];
  if (!list.length) { stnCv.width = stnCv.height = 0; stnPlaced = []; note.hidden = true; return; }
  if (BM.pending && BM.pending()) return;          // the base map is about to redraw its names (and place pass 1); it calls this again when it has
  const spec = productSpec(S.product), fm = stnFormat(spec, res), dark = mapDark(), z = map.getZoom(), showId = z >= 8;
  const key = stnViewKey();
  if (!stnFirst || stnFirst.key !== key) {          // pass 1 was not done by the base map for this view (the first hour was still loading, or the town names are off)
    stnPass1(BM.labelBoxes || []);
    if (S.labels && BM.ready() && stnAsked !== key) { stnAsked = key; BM.redraw(); return; }          // once: the base map places its names again, around the big airports; it calls this when done
  }
  const first = stnFirst ? stnFirst.placed : [];
  // The value for each town name (a small boxed number) is placed around the names, below each one; the chip is the same size for every hour, so the layout does not move as you step through time
  const towns = (BM.towns || []).map((t) => ({ lat: t.lat, lon: t.lon, box: t.box, idx: cellAt(t.lat, t.lon) })).filter((t) => t.idx >= 0);
  const cw = Math.round((fm.vis ? 6.5 : fm.cat ? 2 : fm.dec === 0 ? 2 : fm.dec === 1 ? 3.5 : 4) * 6.8) + 6, ch = 14;
  const chips = stnChipLayout(towns, (BM.labelBoxes || []).concat(stnBoxesOf(first)), cw, ch);
  const rest = stnZoomRank(z) >= 2 ? stnLayout(stnItems(2, 2), (BM.labelBoxes || []).concat(stnBoxesOf(first), chips.map((c) => [c.x0, c.y0, c.x0 + cw, c.y0 + ch])), showId) : [];          // small stations: only where there is room left
  stnPlaced = first.concat(rest);
  const q = stnSty(), size = map.getSize(), cx = Math.round(size.x * 0.15), cy = Math.round(size.y * 0.15), px = cx / q, py = cy / q, dpr = BM.exp ? BM.exp.dens : Math.min(window.devicePixelRatio || 1, 2), W = size.x + 2 * cx, H = size.y + 2 * cy;
  stnCv.width = Math.round(W * dpr); stnCv.height = Math.round(H * dpr); stnCv.style.width = W + 'px'; stnCv.style.height = H + 'px';
  L.DomUtil.setPosition(stnCv, map.containerPointToLayerPoint([-cx, -cy]));
  const ctx = stnCv.getContext('2d'), fam = getComputedStyle(document.body).fontFamily;
  ctx.setTransform(dpr * q, 0, 0, dpr * q, 0, 0); ctx.clearRect(0, 0, W / q, H / q); ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  const ink = dark ? '#f4f6f8' : '#10151a', mute = dark ? '#a9b4bf' : '#5f6b76', halo = dark ? 'rgba(10,14,18,.85)' : 'rgba(255,255,255,.9)';
  for (const q of stnPlaced) {
    const { s, x, y } = q.it, t = stnText(res, fm, s.idx), X = x + px, Y = y + py;
    if (t == null) continue;          // no value in this product: nothing is drawn, the room stays reserved so the others do not move
    const zero = (!fm.cat && +t === 0) || t === '–';
    ctx.lineWidth = 2.2; ctx.strokeStyle = halo; ctx.fillStyle = dark ? '#0b0f13' : '#fff';
    ctx.beginPath(); ctx.arc(X, Y, 2.6, 0, 6.2832); ctx.fill(); ctx.lineWidth = 1.1; ctx.strokeStyle = ink; ctx.stroke();
    ctx.lineWidth = 2.2; ctx.strokeStyle = halo; ctx.textAlign = q.al;
    ctx.font = `600 12px ${fam}`; ctx.strokeText(t, q.vx + px, q.vy + py); ctx.fillStyle = zero ? mute : ink; ctx.fillText(t, q.vx + px, q.vy + py);
    if (showId) { ctx.font = `500 9px ${fam}`; ctx.strokeText(s.id, q.vx + px, q.vy + py - 10); ctx.fillStyle = mute; ctx.fillText(s.id, q.vx + px, q.vy + py - 10); }
  }
  ctx.font = `600 11px ${fam}`; ctx.textAlign = 'left';
  for (const c of chips) {
    const v = stnText(res, fm, c.t.idx);
    if (v == null) continue;          // no value in this product here: nothing is drawn, the room stays reserved
    const X = c.x0 + px, Y = c.y0 + py, zero = (!fm.cat && +v === 0) || v === '–', tw = ctx.measureText(v).width, w = Math.min(cw, tw + 6);
    ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(X, Y, w, ch, 4); else ctx.rect(X, Y, w, ch);
    ctx.fillStyle = dark ? 'rgba(14,19,24,.92)' : 'rgba(255,255,255,.94)'; ctx.fill(); ctx.lineWidth = 0.9; ctx.strokeStyle = dark ? 'rgba(244,246,248,.55)' : 'rgba(16,21,26,.5)'; ctx.stroke();
    ctx.fillStyle = zero ? mute : ink; ctx.fillText(v, X + (w - tw) / 2, Y + ch / 2 + 0.5);
  }
  note.hidden = false;
  // The GIF export reads the first two child nodes (the title and the unit), so they stay first; the button goes last. The unit has its own span so that the minimized chip can drop a long one (the p-type key).
  note.classList.toggle('longunit', (fm.unit || '').length > 10);
  note.innerHTML = `<b>Station values</b><span class="su">${fm.unit ? ' · ' + fm.unit : ''}</span><small>model value in the cell at each town (boxed) and airport; under the place names${fm.vis ? ' · rounded to METAR reporting values' : ''}${fm.diff ? ' · RRFS minus HRRR' : ''}</small><button type="button" class="nbtn noexport"></button>`;
  syncStnNote();
}

// ================================================================================== startup
function initMap(h) {
  map = L.map('map', { zoomControl: true, zoomSnap: 0.5, zoomDelta: 0.5, wheelPxPerZoomLevel: 90, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false,
    minZoom: 5, maxZoom: 10, preferCanvas: true, attributionControl: true, worldCopyJump: false });
  for (const [n, z] of [['base', 200], ['wx', 250], ['bnd', 300], ['hz', 310], ['stn', 290]]) { const p = map.createPane(n); p.style.zIndex = z; if (n !== 'base') p.style.pointerEvents = 'none'; }
  map.attributionControl.setPrefix(false);
  BM.init(map);
  setScale(S.scale);
  if (h.view) map.setView([h.view[0], h.view[1]], h.view[2]);
  else map.fitBounds([[38.9, -80.8], [47.5, -66.5]]);                  // the whole Northeast, from Erie to Downeast Maine and Cape May to the border
  map.setMaxBounds([[36.0, -83.0], [50.5, -60.0]]);
  wx = createWxLayer();
  const redraw = () => { render(); saveHash(); hzUpdateSoon(250); };
  map.on('moveend', redraw);
  BM.onStations = drawStations; BM.onDraw = drawStations; BM.reserve = stnPass1;          // after every base map redraw (it knows where the names are), and again when render() has a new hour
  let rz = 0;
  map.on('resize', () => { clearTimeout(rz); rz = setTimeout(redraw, 140); });          // a rotating phone or a dragged window fires many resizes
  let rq = null, dragging = false;
  map.on('mousemove', (e) => {
    if (dragging) return;
    tipTouch = false; hoverLL = e.latlng; hoverPt = e.containerPoint;
    if (rq) return;
    rq = requestAnimationFrame(() => { rq = null; refreshTip(); });
  });
  map.on('mouseout', () => { if (!tipTouch) hideTip(); });
  map.on('dragstart zoomstart', () => { dragging = true; hideTip(); });
  map.on('dragend zoomend', () => { dragging = false; });
  map.on('click', (e) => {
    const idx = cellAt(e.latlng.lat, e.latlng.lng);
    if (matchMedia('(pointer: coarse)').matches) {          // no hover on a touch screen: the tap shows the value, for a few seconds
      tipTouch = true; hoverLL = e.latlng; hoverPt = e.containerPoint; refreshTip();
      clearTimeout(tipTimer); tipTimer = setTimeout(hideTip, 6000);
    }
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
  try { S.stations = localStorage.getItem('wxb-stations') === '1'; } catch (e) { /* private mode */ }
  try {
    S.legendHide = localStorage.getItem('wxb-legend-hide') === '1';
    const sm = localStorage.getItem('wxb-stnnote-min'); if (sm === '1' || sm === '0') S.stnMin = sm === '1';          // no saved choice: a phone starts minimized, a bigger screen expanded
  } catch (e) { /* private mode */ }
  syncLegendVis();
  if (h.mode) S.mode = h.mode; if (h.w != null) S.w = h.w; if (h.accum) S.accum = h.accum; if (h.ratio) S.ratio = h.ratio; if (h.opacity) S.opacity = h.opacity;
  if (h.lines) h.lines.forEach((k) => { S.lines[k] = true; });
  if (h.sq) { S.sqLines = {}; h.sq.forEach((k) => { if (SQUALL_BY[k]) S.sqLines[k] = true; }); }
  if (h.ov) { const o = h.ov; S.states = o.includes('s'); S.counties = o.includes('c'); S.labels = o.includes('n'); S.relief = o.includes('r'); S.grat = o.includes('g'); S.scale = o.includes('k'); S.shore = !o.includes('x'); }
  if (h.product) S.product = h.product;
  if (h.cryP) S.cryP = h.cryP; if (h.cryMix) { S.cryMix = true; S.cryP = 50; }          // "Snow or snow/sleet mix" is one choice in the menu: the 50% snow level plus the mix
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
  for (const v of VIRTUAL) if (v.like && S.pby[v.like]) for (const k of ['ramp', 'breaks', 'vmin', 'vmax', 'contours']) if (v[k] == null) v[k] = S.pby[v.like][k];          // a product made from another one draws the same way
  for (const p of Object.values(S.pby)) if (p.label) p.label = titleCase(p.label);
  for (const g of man.groups) g.label = titleCase(g.label);
  if (!S.pby[S.product]) S.product = 't2m';
  buildTimeline();
  if (!S.times.length) { $('#nodata').style.display = 'flex'; wire(); return; }
  buildProductMenu(); buildLineList(); updateRunInfo();
  buildControls(); syncValues(); syncControls();
  wx.raster.style.opacity = S.opacity;
  for (const [id, v] of [['chkStates', S.states], ['chkCounties', S.counties], ['chkLabels', S.labels], ['chkRelief', S.relief], ['chkGrat', S.grat], ['chkScale', S.scale], ['chkShore', S.shore], ['chkStations', S.stations], ['chkSelf', S.self]]) $('#' + id).checked = v;
  S.ti = pickStartTime();
  if (h.t) { const want = Date.parse(h.t + ':00:00Z'); const k = S.times.findIndex((t) => t === want); if (k >= 0) S.ti = k; }
  if (matchMedia('(pointer: coarse)').matches) toast('Tap the map to see the value there and open a point forecast.');
  wire();
  getStack('hrrr', 'terrain').then((st) => { S.terrain = decodeFrame(st, 0); refreshTip(); if (S.relief) buildShade(); }).catch(() => getStack('rrfs', 'terrain').then((st) => { S.terrain = decodeFrame(st, 0); }).catch(() => {}));
  await render();
  hzInit();
  pollTimer = setTimeout(pollManifest, anyBuilding() ? 2 * 60e3 : 5 * 60e3);
  setInterval(() => { if (!document.hidden) updateRunInfo(); }, 60e3);
  document.addEventListener('visibilitychange', () => {          // a hidden tab neither animates nor polls; coming back checks for a new run at once
    if (document.hidden) { if (S.playing) stopPlay(); } else { pollManifest(); updateRunInfo(); }
  });
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(() => {});
}

let wired = false;
function wire() {
  if (wired) return; wired = true;
  const pick = (id, fn) => $(id).addEventListener('change', (e) => fn(e.target.value));
  pick('#selMode', (v) => setMode(v));
  pick('#selW', (v) => { S.w = +v / 100; render(); saveHash(); hzUpdateSoon(); });
  pick('#selCry', (v) => { S.cryMix = v === 'mix'; S.cryP = v === 'mix' ? 50 : +v; render(); saveHash(); });
  pick('#selAccum', (v) => { S.accum = v; render(); saveHash(); });
  pick('#selRatio', (v) => { S.ratio = v; render(); saveHash(); });
  pick('#selBase', (v) => { setBase(v); render(); saveHash(); });
  pick('#selOpacity', (v) => { S.opacity = +v / 100; if (wx) wx.raster.style.opacity = S.opacity; saveHash(); });
  pick('#selMethod', (v) => { S.method = v; render(); hzUpdateSoon(); });
  pick('#selThr', (v) => { S.thr = +v; render(); });
  $('#chkSmooth').addEventListener('change', (e) => { S.smooth = e.target.checked; render(); });
  $('#chkSelf').addEventListener('change', (e) => { S.self = e.target.checked; render(); });
  $('#btnTheme').addEventListener('click', () => setTheme(S.theme === 'dark' ? 'light' : 'dark'));
  for (const k of Object.keys(POPS)) $(POPS[k][0]).addEventListener('click', () => togglePop(k));
  document.querySelectorAll('.popclose').forEach((b) => b.addEventListener('click', closePops));
  $('#scrim').addEventListener('click', closePops);
  for (const id of ['#selGifFrom', '#selGifTo', '#selGifStep', '#selGifSpeed', '#selGifSize', '#selGifShape', '#selGifQual', '#selGifHaz']) $(id).addEventListener('change', gifSummary);
  $('#btnGifMake').addEventListener('click', gifMake);
  window.addEventListener('resize', () => { if (openPop === 'gif') gifSummary(); });
  $('#gifCancel').addEventListener('click', () => { GF.cancel = true; $('#gifCancel').disabled = true; $('#gifBusyTitle').textContent = 'Stopping\u2026'; });
  document.addEventListener('pointerdown', (e) => {          // a click anywhere else puts the open panel away
    if (!openPop || e.target.closest('.pop') || e.target.closest(POPS[openPop][0])) return;
    closePops();
  });
  $('#prodQ').addEventListener('input', fillProducts);
  $('#prodQ').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { moveProd(1); e.preventDefault(); } else if (e.key === 'ArrowUp') { moveProd(-1); e.preventDefault(); }
    else if (e.key === 'Enter') { const li = document.querySelectorAll('#prodList li[data-k]')[prodSel]; if (li) setProduct(li.dataset.k); e.preventDefault(); }
  });
  $('#prodList').addEventListener('click', (e) => { const li = e.target.closest('li[data-k]'); if (li) setProduct(li.dataset.k); });
  $('#btnHelp').addEventListener('click', () => { closePops(); if ($('#dlgHelp').showModal) $('#dlgHelp').showModal(); });
  $('#helpClose').addEventListener('click', () => $('#dlgHelp').close());
  $('#dlgHelp').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  $('#lgTab').addEventListener('click', () => setLegendHide(false));
  $('#chkLegend').addEventListener('change', (e) => setLegendHide(!e.target.checked));
  $('#stnNote').addEventListener('click', (e) => { if (e.currentTarget.classList.contains('min') || e.target.closest('.nbtn')) setStnMin(!S.stnMin); });          // minimized: the whole chip is the button
  $('#legend').addEventListener('click', (e) => {
    if (e.target.closest('.lhide')) { setLegendHide(true); return; }
    const chip = e.target.closest('.lgchip');
    if (chip) { const k = chip.dataset.k; S.sqLines[k] = !S.sqLines[k]; render(); saveHash(); return; }
    if (e.target.closest('#lgMin')) {
      S.legendMin = !S.legendMin;
      if (S.cur && S.cur.kind === 'crystal') drawCrystalLegend(productSpec(S.product), S.cur);
      else { const b = $('#lgMin'); $('#legend').classList.toggle('min', S.legendMin); b.innerHTML = S.legendMin ? '&#9652;' : '&#9662;'; b.setAttribute('aria-expanded', String(!S.legendMin)); b.setAttribute('aria-label', S.legendMin ? 'Show notes' : 'Hide notes'); }
      return;
    }
    const b = e.target.closest('.cr');
    if (!b) return;
    const c = +b.dataset.c;
    S.cryOnly = S.cryOnly === c ? 0 : c;
    render();
  });
  $('#chkStates').addEventListener('change', (e) => { S.states = e.target.checked; BM.set({ states: S.states }); saveHash(); });
  $('#chkCounties').addEventListener('change', (e) => { S.counties = e.target.checked; BM.set({ counties: S.counties }); saveHash(); });
  $('#chkLabels').addEventListener('change', (e) => { S.labels = e.target.checked; BM.set({ labels: S.labels }); saveHash(); });
  $('#chkRelief').addEventListener('change', (e) => { setRelief(e.target.checked); saveHash(); });
  $('#chkShore').addEventListener('change', (e) => { S.shore = e.target.checked; BM.set({ shore: S.shore }); saveHash(); });
  $('#chkGrat').addEventListener('change', (e) => { S.grat = e.target.checked; BM.set({ grat: S.grat }); saveHash(); });
  $('#chkScale').addEventListener('change', (e) => { setScale(e.target.checked); saveHash(); });
  $('#chkStations').addEventListener('change', (e) => { S.stations = e.target.checked; try { localStorage.setItem('wxb-stations', S.stations ? '1' : '0'); } catch (err) { /* private mode */ } stnFirst = null; BM.redraw(); drawStations(); });          // the base map places its names again, around the stations or without them
  $('#btnPrev').addEventListener('click', () => setTime(S.ti - 1, true));
  $('#btnNext').addEventListener('click', () => setTime(S.ti + 1, true));
  $('#btnPlay').addEventListener('click', () => (S.playing ? stopPlay() : startPlay()));
  $('#rngTime').addEventListener('input', (e) => setTime(+e.target.value, true));
  $('#ptSeries').addEventListener('click', () => { S.pmode = 'series'; drawPoint(); });
  $('#ptSnd').addEventListener('click', () => { S.pmode = 'snd'; drawPoint(); });
  $('#pointClose').addEventListener('click', () => { S.point = null; $('#point').style.display = 'none'; });
  $('#btnNow').addEventListener('click', () => setTime(pickStartTime(), true));
  pick('#selHzArea', (v) => { HZ.area = v === 'domain' ? 'domain' : 'view'; try { localStorage.setItem('wxb-hzarea', HZ.area); } catch (e) { /* private mode */ } hzUpdate(); });
  $('#hzList').addEventListener('click', (e) => {          // a time or a strip cell jumps there on the product that shows the hazard; a heading jumps to the peak
    const t = e.target.closest('[data-t]'), row = e.target.closest('.hzrow');
    if (t && row) hzGo(+t.dataset.t, t.dataset.k || row.dataset.k, t.dataset.m || row.dataset.m);
    else if (row && e.target.closest('.hzhead')) hzGo(+row.dataset.pt, row.dataset.k, row.dataset.m);
  });
  $('#hzFocus').addEventListener('click', (e) => {          // the chip on the map: go to the peak hour of what is outlined, or clear the outline
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'clear') hzClearFocus(); else hzGo(+b.dataset.t, b.dataset.k, b.dataset.m);
  });
  document.addEventListener('keydown', (e) => {
    if (GF.busy) { if (e.key === 'Escape') { GF.cancel = true; } e.preventDefault(); return; }
    if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName))) { if (openPop !== 'product') togglePop('product'); else $('#prodQ').focus(); e.preventDefault(); return; }
    if (e.key === 'Escape' && openPop) { const b = $(POPS[openPop][0]); closePops(); b.focus(); return; }
    if (e.key === 'Escape' && HZ.focus && !/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) { hzClearFocus(); return; }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    if (e.key === 'ArrowLeft') { setTime(S.ti - 1, true); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setTime(S.ti + 1, true); e.preventDefault(); }
    else if (e.key === ' ' && e.target.tagName !== 'BUTTON') { S.playing ? stopPlay() : startPlay(); e.preventDefault(); }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
// exposed for tests and for poking around in the console
window.WX = { niceTicks, tickLabel, drawTimeAxis, lgTicks, gifExport, gifPalette, gifDrawLegend, gifCompose, gifGeom, drawCrystalLegend, GF, getMap: () => map, S, HZ, pollManifest, frameLabel, hzUpdate, hzWhere, hzCtx, hzGo, hzClearFocus, hzLayer: () => hzLayer, compose, ll2ij, lamInv, lamFwd, G, render, setTime, setMode, setProduct, getStack, LIM, stackCache, stackBytes, frameCache, stnStations, stnFormat, stnText, stnLayout, drawStations, stnChipLayout, productSpec, stnPlaced: () => stnPlaced };
})();
