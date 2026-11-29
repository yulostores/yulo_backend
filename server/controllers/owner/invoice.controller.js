import * as invoices from '../../services/invoice.service.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendPdf } from '../../utils/sendPdf.js';

// A restaurant's own tax invoices from Yulo (platform-fee plan, QR stands, … — billed by the super admin).

/** GET /api/owner/:restaurantId/invoices?page&limit */
export const list = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Invoices', await invoices.listForBuyer('restaurant', req.params.restaurantId, req.query));
});

/** GET /api/owner/:restaurantId/invoices/:invoiceId */
export const detail = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Invoice', await invoices.detailForBuyer('restaurant', req.params.restaurantId, req.params.invoiceId));
});

/** GET /api/owner/:restaurantId/invoices/:invoiceId/pdf */
export const pdf = asyncHandler(async (req, res) => {
  sendPdf(res, await invoices.pdfForBuyer('restaurant', req.params.restaurantId, req.params.invoiceId));
});
