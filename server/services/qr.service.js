import { readFileSync } from 'node:fs';
import qrcode from 'qrcode';
import { PNG } from 'pngjs';
import { cloudinary } from './upload.service.js';
import Table from '../models/Table.js';
import { env } from '../config/env.js';

// The Yulo Stores logo sits in the middle of every table QR. Error correction 'H' lets a
// scanner rebuild up to 30% of the code; the logo tile covers about 7% of its area
// (27% of the width), so the code still scans. The tile (assets/qr-logo.png) is already
// sized for QR_WIDTH and has rounded transparent corners.
export const QR_WIDTH = 600;
const LOGO_TILE = PNG.sync.read(readFileSync(new URL('../assets/qr-logo.png', import.meta.url)));

// Alpha-blends the logo tile onto the centre of a QR PNG.
export const addCentreLogo = (qrPng, tile = LOGO_TILE) => {
  const qr = PNG.sync.read(qrPng);
  const x0 = Math.round((qr.width - tile.width) / 2);
  const y0 = Math.round((qr.height - tile.height) / 2);
  for (let y = 0; y < tile.height; y += 1) {
    for (let x = 0; x < tile.width; x += 1) {
      const t = (y * tile.width + x) * 4;
      const a = tile.data[t + 3] / 255;
      if (a === 0) continue;
      const q = ((y0 + y) * qr.width + (x0 + x)) * 4;
      for (let c = 0; c < 3; c += 1) qr.data[q + c] = Math.round(tile.data[t + c] * a + qr.data[q + c] * (1 - a));
      qr.data[q + 3] = 255;
    }
  }
  return PNG.sync.write(qr);
};

export const buildQrPng = async (text) =>
  addCentreLogo(await qrcode.toBuffer(text, { type: 'png', errorCorrectionLevel: 'H', width: QR_WIDTH, margin: 2 }));

export const generateTableQR = async ({ restaurantId, tableId, tableNumber, baseUrl }) => {
  // Query-string-only landing — the guest app (yulo_menu) reads ?r=&t= off its root route,
  // so this never depends on a specific client-side path existing. The previous
  // `/menu?restaurantId=&tableId=` shape pointed at a route yulo_restaurant's SPA never
  // actually had, which bounced every scan to its owner-login screen.
  const menuUrl = `${baseUrl}/?r=${restaurantId}&t=${tableId}`;

  const dataUrl = `data:image/png;base64,${(await buildQrPng(menuUrl)).toString('base64')}`;

  let imageUrl = null;
  if (env.CLOUDINARY_CLOUD_NAME) {
    try {
      const result = await cloudinary.uploader.upload(dataUrl, {
        folder: `yulostores/qr/${restaurantId}`,
        public_id: `table_${tableNumber}_${Date.now()}`,
      });
      imageUrl = result.secure_url;
    } catch {
      // Cloudinary optional — fall back to data URL
    }
  }

  await Table.findByIdAndUpdate(tableId, {
    'qrCode.url': menuUrl,
    'qrCode.imageUrl': imageUrl || dataUrl,
    'qrCode.status': 'active',
    'qrCode.generatedAt': new Date(),
  });

  return { url: menuUrl, imageUrl: imageUrl || dataUrl, tableNumber, qrDataUrl: dataUrl };
};
