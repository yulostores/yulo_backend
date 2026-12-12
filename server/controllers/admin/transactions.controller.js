import * as transactions from '../../services/transactions.service.js';
import { parseRange } from '../../services/transactions.service.js';
import * as financeEntries from '../../services/financeEntries.service.js';
import { transactionsOverview } from '../../services/transactionsOverview.service.js';
import { syncFromRazorpay, listUnmatched, describePayment } from '../../services/razorpaySync.service.js';
import * as bankAccounts from '../../services/bankAccounts.service.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

// The super admin's Transactions ledger (services/transactions.service.js): every payment in and
// out — orders, dine-in bills, seller plans, SMS credits, job fees, refunds and payouts.

const filters = (q) => ({
  from: q.from || undefined,
  to: q.to || undefined,
  direction: q.direction || undefined,
  kind: q.kind || undefined,
  q: q.q || undefined,
});

/** GET /api/admin/transactions?from&to&direction&kind&q&page&limit */
export const list = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Transactions', await transactions.listTransactions({ ...filters(req.query), page: req.query.page, limit: req.query.limit }));
});

/** GET /api/admin/transactions/summary — the dashboard card. */
export const summary = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Transactions summary', await transactions.dashboardSummary());
});

/** GET /api/admin/transactions/export.xlsx — the same filters, every matching row. */
export const exportXlsx = asyncHandler(async (req, res) => {
  const { buffer, filename } = await transactions.exportTransactions(filters(req.query));
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

// ── Inward / Outward / Cash in hand (services/transactionsOverview.service.js) ──────────────────

/** GET /api/admin/transactions/overview?from&to */
export const overview = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Transactions overview', await transactionsOverview({ from: req.query.from || undefined, to: req.query.to || undefined }));
});

/** POST /api/admin/transactions/razorpay-settlements/sync (super admin) — payments + settlements. */
export const syncSettlements = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Synced from Razorpay', await syncFromRazorpay(req.user._id));
});

/** GET /api/admin/transactions/razorpay-payments?from&to&page&limit — payments with no Yulo record. */
export const unmatchedPayments = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { start, end } = parseRange({ from: req.query.from || undefined, to: req.query.to || undefined });
  sendSuccess(res, 200, 'Razorpay payments', await listUnmatched({ start, end, page: req.query.page, limit: req.query.limit }));
});

/** PATCH /api/admin/transactions/razorpay-payments/:paymentId — body { description } (super admin). */
export const describeUnmatched = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Description saved', { payment: await describePayment(req.params.paymentId, req.body?.description, req.user._id) });
});

// ── Yulo's bank accounts (services/bankAccounts.service.js) ──────────────────────────────────

/** GET /api/admin/transactions/bank-accounts — full numbers for the super admin, masked for the team. */
export const listBankAccounts = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Bank accounts', { accounts: await bankAccounts.listAccounts({ full: req.user.role === 'admin' }) });
});

export const addBankAccount = asyncHandler(async (req, res) => {
  sendSuccess(res, 201, 'Bank account added', { account: await bankAccounts.createAccount(req.body, req.user._id) });
});

export const editBankAccount = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Bank account saved', { account: await bankAccounts.updateAccount(req.params.id, req.body, req.user._id) });
});

export const makePrimaryBankAccount = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Primary account changed', { account: await bankAccounts.makePrimary(req.params.id, req.user._id) });
});

// ── Manual entries (services/financeEntries.service.js) ──────────────────────────────────────

/** GET /api/admin/transactions/entries?kind&from&to&includeVoided&page&limit */
export const entries = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendSuccess(res, 200, 'Entries', await financeEntries.listEntries(req.query));
});

/** POST /api/admin/transactions/entries (super admin) */
export const createEntry = asyncHandler(async (req, res) => {
  sendSuccess(res, 201, 'Entry saved', { entry: await financeEntries.createEntry(req.body, req.user._id) });
});

/** POST /api/admin/transactions/entries/:id/void — body { reason } (super admin) */
export const voidEntry = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Entry removed', { entry: await financeEntries.voidEntry(req.params.id, req.body?.reason, req.user._id) });
});
