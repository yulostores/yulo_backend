// Table QR codes carry the Yulo Stores logo in the centre (services/qr.service.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { buildQrPng, QR_WIDTH } from '../services/qr.service.js';

const pixel = (png, x, y) => {
  const i = (y * png.width + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
};

test('a table QR is a 600px PNG with the logo in the centre and plain QR modules elsewhere', async () => {
  const png = PNG.sync.read(await buildQrPng('https://yulo-menu.vercel.app/?r=6b0cf9d6e513684ede6cd996&t=6b0cf9d6e513684ede6cd111'));
  assert.equal(png.width, QR_WIDTH);
  assert.equal(png.height, QR_WIDTH);

  // The logo's orange "L" only exists in the centre tile; the rest of the code is black and white.
  const isOrange = ([r, g, b]) => r > 200 && g > 120 && g < 200 && b < 90;
  const c = QR_WIDTH / 2;
  let orangeInCentre = 0;
  for (let y = c - 60; y < c + 60; y += 1) for (let x = c - 60; x < c + 60; x += 1) if (isOrange(pixel(png, x, y))) orangeInCentre += 1;
  assert.ok(orangeInCentre > 50, `expected the logo in the centre, found ${orangeInCentre} orange pixels`);

  for (let y = 0; y < QR_WIDTH; y += 7) {
    for (let x = 0; x < QR_WIDTH; x += 7) {
      if (Math.abs(x - c) < 85 && Math.abs(y - c) < 85) continue;
      const [r, g, b] = pixel(png, x, y);
      assert.ok((r === g && g === b), `colour outside the logo at ${x},${y}`);
    }
  }
});
