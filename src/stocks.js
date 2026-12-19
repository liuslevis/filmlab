// Approximate, hand-tuned emulsion models "in the style of" well-known stocks.
// Spectra are sums of Gaussians: [peak nm, sigma nm, weight].
// Curves: gamma = slope of the straight-line section, greyOffset = curve centre minus log10(0.18).

const NEG_PAPER = {
  sens: [
    [[690, 14]], // red-sensitive layer -> cyan dye
    [[548, 15]],
    [[448, 14]],
  ],
  dyes: [
    [[655, 48]],
    [[540, 36], [420, 30, 0.08]],
    [[442, 30]],
  ],
  curves: [0, 1, 2].map(() => ({ gamma: 2.7, dmin: 0.06, dmax: 2.3, greyOffset: 0, x0: 0 })),
  greyDensity: 0.8,
};

const NEG_DYES = [
  [[685, 55], [440, 40, 0.06]],
  [[550, 38], [430, 30, 0.12]],
  [[445, 30]],
];

const negCurves = (gamma, extra = [0, 0, 0]) =>
  [0, 1, 2].map((i) => ({ gamma: gamma + extra[i], dmin: 0.12, dmax: 2.4, greyOffset: 0.3 }));

export const STOCKS = [
  {
    id: 'portra400',
    name: 'Portra 400 风格',
    group: '彩色负片',
    type: 'negative',
    sens: [[[645, 24], [600, 30, 0.15]], [[548, 26]], [[450, 24]]],
    dyes: NEG_DYES,
    curves: negCurves(0.55),
    dir: 0.12,
    paper: NEG_PAPER,
    cast: [1.02, 1.0, 0.97],
    halation: { strength: 0.18, radius: 0.012 },
    grain: 0.1,
  },
  {
    id: 'gold200',
    name: 'Gold 200 风格',
    group: '彩色负片',
    type: 'negative',
    sens: [[[640, 22]], [[545, 24]], [[452, 22]]],
    dyes: NEG_DYES,
    curves: negCurves(0.66, [0.02, 0, -0.03]),
    dir: 0.3,
    paper: NEG_PAPER,
    cast: [1.07, 1.0, 0.88],
    halation: { strength: 0.22, radius: 0.012 },
    grain: 0.12,
  },
  {
    id: 'superia400',
    name: 'Superia 400 风格',
    group: '彩色负片',
    type: 'negative',
    sens: [[[635, 22]], [[540, 28]], [[455, 22]]],
    dyes: NEG_DYES,
    curves: negCurves(0.62, [0, 0.03, 0]),
    dir: 0.25,
    paper: NEG_PAPER,
    cast: [0.96, 1.04, 0.99],
    halation: { strength: 0.18, radius: 0.012 },
    grain: 0.13,
  },
  {
    id: 'cine800t',
    name: 'CineStill 800T 风格（无防光晕层）',
    group: '电影负片',
    type: 'negative',
    sens: [[[650, 24]], [[548, 26]], [[448, 24]]],
    dyes: NEG_DYES,
    curves: negCurves(0.6),
    dir: 0.15,
    paper: NEG_PAPER,
    cast: [0.82, 0.95, 1.22], // tungsten-balanced emulsion exposed in daylight-balanced scenes
    halation: { strength: 0.9, radius: 0.02 },
    grain: 0.16,
  },
  {
    id: 'ektachrome',
    name: 'Ektachrome E100 风格',
    group: '反转片',
    type: 'reversal',
    sens: [[[645, 22]], [[545, 24]], [[450, 22]]],
    dyes: [[[660, 46]], [[545, 36]], [[440, 30]]],
    curves: [0, 1, 2].map(() => ({ gamma: 1.55, dmin: 0.12, dmax: 3.4, greyOffset: 0.2 })),
    dir: 0.2,
    cast: [0.98, 1.0, 1.03],
    halation: { strength: 0.1, radius: 0.008 },
    grain: 0.06,
  },
  {
    id: 'velvia50',
    name: 'Velvia 50 风格',
    group: '反转片',
    type: 'reversal',
    sens: [[[640, 20]], [[545, 22]], [[452, 20]]],
    dyes: [[[662, 42]], [[545, 32]], [[440, 28]]],
    curves: [0, 1, 2].map(() => ({ gamma: 1.95, dmin: 0.12, dmax: 3.6, greyOffset: 0.15 })),
    dir: 0.45,
    cast: [1.0, 1.02, 0.98],
    halation: { strength: 0.08, radius: 0.008 },
    grain: 0.04,
  },
  {
    id: 'hp5',
    name: 'HP5 Plus 400 风格',
    group: '黑白',
    type: 'bw',
    sens: [[420, 35, 0.8], [510, 55, 1.0], [610, 35, 0.75]],
    curve: { gamma: 1.15, dmin: 0.05, dmax: 2.6, greyOffset: 0.25 },
    halation: { strength: 0.12, radius: 0.012 },
    grain: 0.17,
  },
  {
    id: 'acros100',
    name: 'Acros 100 风格',
    group: '黑白',
    type: 'bw',
    sens: [[420, 35, 0.9], [520, 50, 1.0], [600, 30, 0.45]],
    curve: { gamma: 1.4, dmin: 0.05, dmax: 2.8, greyOffset: 0.2 },
    halation: { strength: 0.06, radius: 0.008 },
    grain: 0.05,
  },
];

export const FORMATS = {
  135: { name: '135（36×24mm）', grainsAcross: 1800 },
  120: { name: '120（6×7cm）', grainsAcross: 3600 },
};

