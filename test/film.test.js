import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDeveloper, buildLUT, rgbToSpectrum, spectrumToRGB } from '../src/film.js';
import { STOCKS } from '../src/stocks.js';

const close = (a, b, eps) => Math.abs(a - b) <= eps;

test('RGB -> spectrum -> RGB round-trips', () => {
  const back = spectrumToRGB(rgbToSpectrum([0.3, 0.6, 0.1]));
  [0.3, 0.6, 0.1].forEach((v, i) => assert.ok(close(back[i], v, 1e-9)));
});

for (const stock of STOCKS) {
  test(`${stock.id}: 18% grey develops to neutral 18% grey`, () => {
    const o = makeDeveloper(stock)([0.18, 0.18, 0.18]);
    o.forEach((v) => assert.ok(close(v, 0.18, 1e-6), `got ${o}`));
  });

  test(`${stock.id}: neutral tone scale is monotonic`, () => {
    const dev = makeDeveloper(stock);
    let prev = -Infinity;
    for (let s = -9; s <= 7; s += 0.25) {
      const y = dev([0.18 * 2 ** s, 0.18 * 2 ** s, 0.18 * 2 ** s])[1];
      assert.ok(y >= prev - 1e-9, `not monotonic at ${s} stops`);
      prev = y;
    }
  });

  test(`${stock.id}: darkroom brightness and push change the result`, () => {
    const base = makeDeveloper(stock)([0.18, 0.18, 0.18])[1];
    assert.ok(makeDeveloper(stock, { brightness: 1 })([0.18, 0.18, 0.18])[1] > base * 1.4);
    const hi = (o) => makeDeveloper(stock, o)([0.7, 0.7, 0.7])[1];
    assert.ok(hi({ push: 2 }) > hi({}), 'push should raise contrast');
  });
}

test('B&W red filter darkens blue sky relative to no filter', () => {
  const hp5 = STOCKS.find((s) => s.id === 'hp5');
  const sky = [0.1, 0.2, 0.5];
  assert.ok(makeDeveloper(hp5, { bwFilter: 'red' })(sky)[0] < makeDeveloper(hp5)(sky)[0] * 0.7);
});

test('LUT node at 18% grey matches the developer', () => {
  const stock = STOCKS[0];
  const lut = buildLUT(stock, { size: 17 }); // node 9 of 17 over [-9,7] stops is 0 stops = 18% grey
  const i = (9 + 17 * (9 + 17 * 9)) * 4;
  for (let c = 0; c < 3; c++) assert.ok(close(lut.data[i + c], 0.18, 1e-4));
});
