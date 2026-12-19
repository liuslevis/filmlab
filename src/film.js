// Spectral film model. Pure JS (no DOM) so it runs in the browser and in Node tests.
//
// Pipeline (per LUT node):
//   linear sRGB -> smooth spectrum -> emulsion layer exposures -> H&D curves (+DIR couplers)
//   -> dye densities -> [negative: print onto paper -> paper dye densities] -> transmitted/reflected
//   spectrum -> CIE XYZ -> linear sRGB.
// The result is baked into a 3D LUT indexed by log2 exposure, which the GPU samples per pixel.

export const LAMBDA = [];
for (let l = 380; l <= 730; l += 10) LAMBDA.push(l);
const NL = LAMBDA.length;

const lobe = (l, mu, s1, s2) => {
  const t = (l - mu) / (l < mu ? s1 : s2);
  return Math.exp(-0.5 * t * t);
};
const gauss = (l, mu, s) => lobe(l, mu, s, s);

// CIE 1931 2° colour matching functions, multi-lobe fit (Wyman, Sloan & Shirley 2013).
export const CMF = LAMBDA.map((l) => [
  1.056 * lobe(l, 599.8, 37.9, 31.0) + 0.362 * lobe(l, 442.0, 16.0, 26.7) - 0.065 * lobe(l, 501.1, 20.4, 26.2),
  0.821 * lobe(l, 568.8, 46.9, 40.5) + 0.286 * lobe(l, 530.9, 16.3, 31.1),
  1.217 * lobe(l, 437.0, 11.8, 36.0) + 0.681 * lobe(l, 459.0, 26.0, 13.8),
]);

const XYZ_TO_RGB = [
  [3.2404542, -1.5371385, -0.4985314],
  [-0.969266, 1.8760108, 0.041556],
  [0.0556434, -0.2040259, 1.0572252],
];

const mul3 = (m, v) => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];

function inv3(m) {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

function rawRGB(spec) {
  const xyz = [0, 0, 0];
  for (let i = 0; i < NL; i++) {
    xyz[0] += spec[i] * CMF[i][0];
    xyz[1] += spec[i] * CMF[i][1];
    xyz[2] += spec[i] * CMF[i][2];
  }
  return mul3(XYZ_TO_RGB, xyz);
}

// Smooth spectral basis B_c such that spectrum(rgb) = Σ rgb_c B_c round-trips exactly to rgb.
// Built from three broad Gaussians, re-mixed so their sRGB projection is the identity.
const PRIMARIES = [
  [605, 45],
  [540, 38],
  [455, 32],
];
const G = PRIMARIES.map(([mu, s]) => LAMBDA.map((l) => gauss(l, mu, s)));
const P = (() => {
  const cols = G.map(rawRGB);
  return [0, 1, 2].map((r) => [cols[0][r], cols[1][r], cols[2][r]]);
})();
const Pinv = inv3(P);
export const BASIS = [0, 1, 2].map((c) => LAMBDA.map((_, i) => G[0][i] * Pinv[0][c] + G[1][i] * Pinv[1][c] + G[2][i] * Pinv[2][c]));
// "White" (sRGB 1,1,1 ≈ D65) spectrum, used as the scene, printer-lamp and viewing illuminant.
export const WHITE = LAMBDA.map((_, i) => BASIS[0][i] + BASIS[1][i] + BASIS[2][i]);

export function rgbToSpectrum(rgb) {
  return LAMBDA.map((_, i) => rgb[0] * BASIS[0][i] + rgb[1] * BASIS[1][i] + rgb[2] * BASIS[2][i]);
}
export const spectrumToRGB = rawRGB;

const logistic = (x) => 1 / (1 + Math.exp(-x));
const logit = (u) => Math.log(u / (1 - u));
const LOG_GREY = Math.log10(0.18);
const SCAN_WHITE = 0.82;
const PRINTER_STOP = 0.4;

// Characteristic curve. `rising` = density increases with exposure (negatives, paper).
function hd(x, c, rising) {
  const k = (4 * c.gamma) / (c.dmax - c.dmin);
  const s = logistic(k * (x - c.x0));
  return c.dmin + (c.dmax - c.dmin) * (rising ? s : 1 - s);
}

function sensitivity(layer, filter) {
  return LAMBDA.map((l, i) => {
    let s = 0;
    for (const [mu, sigma, w = 1] of layer) s += w * gauss(l, mu, sigma);
    return s * (filter ? filter[i] : 1);
  });
}

function dyeSpectrum(dye) {
  return LAMBDA.map((l) => {
    let s = 0;
    for (const [mu, sigma, w = 1] of dye) s += w * gauss(l, mu, sigma);
    return s;
  });
}

// Linear map: scene linear sRGB -> relative exposure of each emulsion layer (white -> 1).
function exposureMatrix(sens) {
  return sens.map((s) => {
    const row = [0, 1, 2].map((c) => s.reduce((acc, v, i) => acc + v * BASIS[c][i], 0));
    const norm = row[0] + row[1] + row[2];
    return row.map((v) => v / norm);
  });
}

export const BW_FILTERS = {
  none: { name: '无', mu: null },
  yellow: { name: '黄', edge: 500, width: 14 },
  orange: { name: '橙', edge: 550, width: 14 },
  red: { name: '红', edge: 600, width: 12 },
  green: { name: '绿', band: [535, 45] },
};

function filterSpectrum(id) {
  const f = BW_FILTERS[id] || BW_FILTERS.none;
  return LAMBDA.map((l) => {
    if (f.edge) return 0.03 + 0.97 * logistic((l - f.edge) / f.width * 2);
    if (f.band) return 0.08 + 0.92 * gauss(l, f.band[0], f.band[1]);
    return 1;
  });
}

// Pre-computes everything that does not depend on the pixel value.
export function prepareStock(stock, opts = {}) {
  const push = opts.push || 0;
  const pushGamma = 1 + 0.14 * push;
  const pushFog = Math.max(0, 0.04 * push);

  if (stock.type === 'bw') {
    const filter = filterSpectrum(opts.bwFilter || 'none');
    const sens = sensitivity(stock.sens, filter);
    const row = exposureMatrix([sens])[0];
    const curve = { ...stock.curve, gamma: stock.curve.gamma * pushGamma, dmin: stock.curve.dmin + pushFog };
    curve.x0 = LOG_GREY + curve.greyOffset;
    const out = (e) => Math.pow(10, -hd(Math.log10(Math.max(e, 1e-7)), curve, false));
    const grey = out(0.18);
    return { type: 'bw', A: [row, row, row], curve, out, balance: [0.18 / grey, 0.18 / grey, 0.18 / grey] };
  }

  const sens = stock.sens.map((layer) => sensitivity(layer));
  const A = exposureMatrix(sens);
  const dyes = stock.dyes.map(dyeSpectrum);
  const curves = stock.curves.map((c) => {
    const cc = { ...c, gamma: c.gamma * pushGamma, dmin: c.dmin + pushFog };
    cc.x0 = LOG_GREY + c.greyOffset;
    return cc;
  });
  const dir = stock.dir || 0;

  const filmDensities = (E) => {
    const D = E.map((e, i) => hd(Math.log10(Math.max(e, 1e-7)), curves[i], stock.type === 'negative'));
    const mean = (D[0] + D[1] + D[2]) / 3;
    return D.map((d) => d + dir * (d - mean));
  };
  const transmit = (D, dyeSet, illum) =>
    illum.map((w, i) => w * Math.pow(10, -(D[0] * dyeSet[0][i] + D[1] * dyeSet[1][i] + D[2] * dyeSet[2][i])));

  if (stock.type === 'reversal') {
    const out = (E) => spectrumToRGB(transmit(filmDensities(E), dyes, WHITE));
    const g = out([0.18, 0.18, 0.18]);
    return { type: 'reversal', A, out, balance: g.map((v) => 0.18 / v) };
  }

  // Colour negative printed onto colour paper.
  const paper = stock.paper;
  const pSens = paper.sens.map((layer) => sensitivity(layer));
  const pNorm = pSens.map((s) => s.reduce((acc, v, i) => acc + v * WHITE[i], 0));
  const pDyes = paper.dyes.map(dyeSpectrum);
  const pCurves = paper.curves.map((c) => ({ ...c }));
  const printExposure = (Dneg) => {
    const T = transmit(Dneg, dyes, WHITE);
    return pSens.map((s, j) => s.reduce((acc, v, i) => acc + v * T[i], 0) / pNorm[j]);
  };
  // "Printer lights": per-channel offsets that put a grey card at the target paper density.
  const greyP = printExposure(filmDensities([0.18, 0.18, 0.18]));
  const offsets = pCurves.map((c, j) => {
    const u = (paper.greyDensity - c.dmin) / (c.dmax - c.dmin);
    return c.x0 + logit(u) / ((4 * c.gamma) / (c.dmax - c.dmin)) - Math.log10(greyP[j]);
  });
  const paperDensities = (Pexp, lightShift) =>
    Pexp.map((p, j) => hd(Math.log10(Math.max(p, 1e-9)) + offsets[j] + lightShift, pCurves[j], true));
  const outWith = (lightShift) => (E) => spectrumToRGB(transmit(paperDensities(printExposure(filmDensities(E)), lightShift), pDyes, WHITE));
  // Scanner levels: per-channel power + gain so grey -> 0.18 and scene white -> neutral SCAN_WHITE.
  const g = outWith(0)([0.18, 0.18, 0.18]);
  const w = outWith(0)([1, 1, 1]);
  // Calibrated on normal development so push/pull still changes contrast and fog.
  const scan = push
    ? prepareStock(stock, { ...opts, push: 0 }).scan
    : [0, 1, 2].map((c) => {
        const p = Math.log(SCAN_WHITE / 0.18) / Math.log(w[c] / g[c]);
        return { p, k: 0.18 / Math.pow(g[c], p) };
      });
  const outScanned = (lightShift) => {
    const o = outWith(lightShift);
    return (E) => o(E).map((v, c) => scan[c].k * Math.pow(Math.max(v, 0), scan[c].p));
  };
  return { type: 'negative', A, outWith: outScanned, scan, balance: [1, 1, 1] };
}

export const LUT_SIZE = 33;
export const LUT_MIN = -9; // stops relative to 18% grey
export const LUT_MAX = 7;

// Returns rgbLinear -> developed linear sRGB for the given stock and darkroom settings.
export function makeDeveloper(stock, opts = {}) {
  const prep = prepareStock(stock, opts);
  const bright = opts.brightness || 0; // darkroom print/scan brightness in stops
  // Printer light on high-contrast paper is steep; scale so one unit is roughly one stop on the print.
  const out = prep.type === 'negative' ? prep.outWith(-bright * Math.log10(2) * PRINTER_STOP) : prep.out;
  const gain = prep.type === 'negative' ? 1 : Math.pow(2, bright);
  const sat = opts.saturation ?? 1;
  return (rgb) => {
    const E = mul3(prep.A, rgb).map((v) => Math.max(v, 1e-7));
    let o = prep.type === 'bw' ? [out(E[0]), out(E[0]), out(E[0])] : out(E);
    o = o.map((v, c) => Math.max(0, v * prep.balance[c] * gain));
    if (sat !== 1) {
      const y = 0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2];
      o = o.map((v) => Math.max(0, y + (v - y) * sat));
    }
    return o;
  };
}

// RGBA Float32 3D LUT; index = r + N*(g + N*b); axes are log2(linear / 0.18) in [LUT_MIN, LUT_MAX].
export function buildLUT(stock, opts = {}) {
  const N = opts.size || LUT_SIZE;
  const develop = makeDeveloper(stock, opts);
  const axis = [];
  for (let i = 0; i < N; i++) axis.push(0.18 * Math.pow(2, LUT_MIN + ((LUT_MAX - LUT_MIN) * i) / (N - 1)));
  const data = new Float32Array(N * N * N * 4);
  let p = 0;
  for (let b = 0; b < N; b++)
    for (let g = 0; g < N; g++)
      for (let r = 0; r < N; r++) {
        const o = develop([axis[r], axis[g], axis[b]]);
        data[p++] = o[0];
        data[p++] = o[1];
        data[p++] = o[2];
        data[p++] = 1;
      }
  return { data, size: N, min: LUT_MIN, max: LUT_MAX };
}