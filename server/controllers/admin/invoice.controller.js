import * as invoices from '../../services/invoice.service.js';
import { logActivity } from '../../services/activityLog.service.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendPdf } from '../../utils/sendPdf.js';

// Super admin — Yulo's tax invoices (services/invoice.service.js).

/** GET /api/admin/invoices?q&from&to&item&source&buyerKind&buyerType&status&page&limit */
export const list = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Invoices', await invoices.listInvoices(req.query));
});

/** GET /api/admin/invoices/meta — items, GST rates, units, buyer types, states, settings. */
export const meta = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Invoice options', await invoices.meta());
});

/** GET /api/admin/invoices/buyers?q&kind — sellers and restaurants for "Bill to". */
export const buyers = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Buyers', await invoices.searchBuyers(req.query));
});

/** GET /api/admin/invoices/buyers/:kind/:id — one buyer's details to fill the form. */
export const buyer = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Buyer', await invoices.buyerDetails(req.params.kind, req.params.id));
});

/** PUT /api/admin/invoices/settings */
export const updateSettings = asyncHandler(async (req, res) => {
  const settings = await invoices.updateSettings(req.body, req.user._id);
  await logActivity({ adminId: req.user._id, action: 'INVOICE_SETTINGS_UPDATED', targetType: 'invoice', metadata: {} });
  sendSuccess(res, 200, 'Invoice settings saved', { settings });
});

/** POST /api/admin/invoices/settings/apply-to-all — Yulo's current details onto every invoice. */
export const applySupplierToAll = asyncHandler(async (req, res) => {
  const result = await invoices.applySupplierToAll(req.user._id);
  await logActivity({ adminId: req.user._id, action: 'INVOICE_SUPPLIER_APPLIED', targetType: 'invoice', metadata: result });
  sendSuccess(res, 200, `Updated ${result.updated} invoice${result.updated === 1 ? '' : 's'}`, result);
});

/** GET /api/admin/invoices/tax-report.xlsx — the GST tax report as Excel. */
export const taxReport = asyncHandler(async (req, res) => {
  const { buffer, filename } = await invoices.taxReportXlsx(req.query);
  await logActivity({ adminId: req.user._id, action: 'TAX_REPORT_EXPORTED', targetType: 'invoice', metadata: { filters: req.query } });
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

/** POST /api/admin/invoices — a manual invoice. */
export const create = asyncHandler(async (req, res) => {
  const result = await invoices.createManual(req.body, req.user._id);
  await logActivity({ adminId: req.user._id, action: 'INVOICE_CREATED', targetType: 'invoice', targetId: result.invoice._id, metadata: { invoiceNumber: result.invoice.invoiceNumber } });
  sendSuccess(res, 201, 'Invoice created', result);
});

/** GET /api/admin/invoices/:id */
export const detail = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Invoice', await invoices.invoiceDetail(req.params.id));
});

/** PATCH /api/admin/invoices/:id */
export const update = asyncHandler(async (req, res) => {
  const result = await invoices.updateInvoice(req.params.id, req.body, req.user._id);
  await logActivity({ adminId: req.user._id, action: 'INVOICE_EDITED', targetType: 'invoice', targetId: result.invoice._id, metadata: { invoiceNumber: result.invoice.invoiceNumber } });
  sendSuccess(res, 200, 'Invoice saved', result);
});

/** POST /api/admin/invoices/:id/cancel { reason } */
export const cancel = asyncHandler(async (req, res) => {
  const result = await invoices.cancelInvoice(req.params.id, req.body, req.user._id);
  await logActivity({ adminId: req.user._id, action: 'INVOICE_CANCELLED', targetType: 'invoice', targetId: result.invoice._id, metadata: { invoiceNumber: result.invoice.invoiceNumber } });
  sendSuccess(res, 200, 'Invoice cancelled', result);
});

/** GET /api/admin/invoices/:id/pdf */
export const pdf = asyncHandler(async (req, res) => {
  sendPdf(res, await invoices.invoicePdf(req.params.id));
});
