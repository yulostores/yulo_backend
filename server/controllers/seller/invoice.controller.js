import * as invoices from '../../services/invoice.service.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendPdf } from '../../utils/sendPdf.js';

// A coupon seller's own tax invoices from Yulo (plans, SMS credits, anything the super admin billed).

/** GET /api/seller/invoices?page&limit */
export const list = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Invoices', await invoices.listForBuyer('seller', req.seller.sellerId, req.query));
});

/** GET /api/seller/invoices/:id */
export const detail = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Invoice', await invoices.detailForBuyer('seller', req.seller.sellerId, req.params.id));
});

/** GET /api/seller/invoices/:id/pdf */
export const pdf = asyncHandler(async (req, res) => {
  sendPdf(res, await invoices.pdfForBuyer('seller', req.seller.sellerId, req.params.id));
});
