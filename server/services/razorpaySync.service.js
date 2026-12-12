// "Sync from Razorpay" on the Transactions page: copies Razorpay's payments and settlements since
// the opening-balance date into RazorpayPayment / RazorpaySettlement, and tells which payments
// match no Yulo record (trial payments, client 12 Dec 2026). Read-only towards Razorpay.

import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Bill from '../models/Bill.js';
import SellerSubscription from '../models/SellerSubscription.js';
import SmsCreditPurchase from '../models/SmsCreditPurchase.js';
import JobApplication from '../models/JobApplication.js';
import PartnerApplication from '../models/PartnerApplication.js';
import StrayPayment from '../models/StrayPayment.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import RazorpayPayment from '../models/RazorpayPayment.js';
import RazorpaySettlement from '../models/RazorpaySettlement.js';
import { getRazorpay } from './razorpayClient.js';
import { logActivity } from './activityLog.service.js';
import { ApiError } from '../utils/ApiError.js';
import logger from '../utils/logger.js';

const PAGE = 100;
const MAX_PAGES = 300; // 30,000 rows per kind per sync — far above Yulo's volume
const MONEY_STATUSES = ['captured', 'refunded'];
// When no opening balance is entered yet, Cash in hand counts from the start of the financial year
// (client, 12 Dec 2026).
export const DEFAULT_SYNC_START = new Date('2026-04-01T00:00:00+05:30');
// The sync itself always reads Razorpay's whole history (from well before Yulo's account existed):
// the money held at Razorpay is a running total, so it is only exact over all of it — a settlement
// just after any start date also pays out payments made just before it.
export const SYNC_ALL_FROM = new Date('2024-01-01T00:00:00+05:30');

const fetchAll = async (call, label) => {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let res;
    try {
      res = await call(page * PAGE);
    } catch (err) {
      logger.error({ err: err?.error ?? err?.message }, `Razorpay ${label} fetch failed`);
      throw new ApiError(502, 'GATEWAY_ERROR', 'Could not read from Razorpay. Try again in a minute.');
    }
    const items = res?.items ?? [];
    rows.push(...items);
    if (items.length < PAGE) break;
  }
  return rows;
};

/** POST /admin/transactions/razorpay-settlements/sync — every payment and settlement on the account. */
export const syncFromRazorpay = async (adminId) => {
  const rzp = getRazorpay();
  if (!rzp) throw new ApiError(503, 'GATEWAY_UNAVAILABLE', 'Razorpay is not configured');
  const from = Math.floor(SYNC_ALL_FROM.getTime() / 1000);
  const to = Math.floor(Date.now() / 1000);

  const [payments, settlements] = await Promise.all([
    fetchAll((skip) => rzp.payments.all({ from, to, count: PAGE, skip }), 'payments'),
    fetchAll((skip) => rzp.settlements.all({ from, to, count: PAGE, skip }), 'settlements'),
  ]);

  if (payments.length) {
    await RazorpayPayment.bulkWrite(
      payments.map((p) => ({
        updateOne: {
          filter: { paymentId: p.id },
          update: {
            $set: {
              orderId: p.order_id ?? null,
              amountPaise: Number(p.amount) || 0,
              feePaise: Number(p.fee) || 0,
              taxPaise: Number(p.tax) || 0,
              amountRefundedPaise: Number(p.amount_refunded) || 0,
              status: p.status ?? 'unknown',
              method: p.method ?? null,
              email: p.email ?? null,
              contact: p.contact ?? null,
              gatewayDescription: p.description ?? null,
              paidAt: new Date((Number(p.created_at) || 0) * 1000),
            },
          },
          upsert: true,
        },
      })),
      { ordered: false }
    );
  }
  if (settlements.length) {
    await RazorpaySettlement.bulkWrite(
      settlements.map((s) => ({
        updateOne: {
          filter: { settlementId: s.id },
          update: {
            $set: {
              amountPaise: Number(s.amount) || 0,
              feesPaise: Number(s.fees) || 0,
              taxPaise: Number(s.tax) || 0,
              status: s.status ?? null,
              utr: s.utr ?? null,
              settledAt: new Date((Number(s.created_at) || 0) * 1000),
            },
          },
          upsert: true,
        },
      })),
      { ordered: false }
    );
  }
  if (adminId) {
    await logActivity({ adminId, action: 'finance.razorpay.sync', targetType: 'finance_entry', metadata: { payments: payments.length, settlements: settlements.length, from } });
  }
  return { payments: payments.length, settlements: settlements.length, since: new Date(from * 1000) };
};

// ── Matching Razorpay payments to Yulo records ────────────────────────────────────────────────

const SOURCES = [
  { model: Order, field: 'razorpayPaymentId', label: 'Order' },
  { model: Bill, field: 'razorpayPaymentId', label: 'Dine-in bill' },
  { model: SellerSubscription, field: 'payment.razorpayPaymentId', label: 'Seller plan' },
  { model: SmsCreditPurchase, field: 'payment.razorpayPaymentId', label: 'Seller SMS' },
  { model: JobApplication, field: 'payment.razorpayPaymentId', label: 'Job application fee' },
  { model: PartnerApplication, field: 'payment.razorpayPaymentId', label: 'Seller application fee' },
  { model: StrayPayment, field: 'razorpayPaymentId', label: 'Unmatched payment (owed back)' },
  { model: DeliveryPartner, field: 'securityFee.razorpayPaymentId', label: 'Rider food safety fee' },
];

/** payment id → what it paid for, for the ids given (ids with no Yulo record are left out). */
export const matchPayments = async (ids) => {
  const out = new Map();
  if (!ids.length) return out;
  const found = await Promise.all(
    SOURCES.map(({ model, field }) => model.collection.find({ [field]: { $in: ids } }, { projection: { [field]: 1 } }).toArray())
  );
  found.forEach((docs, i) => {
    const { field, label } = SOURCES[i];
    for (const d of docs) {
      const id = field.split('.').reduce((o, k) => o?.[k], d);
      if (id && !out.has(id)) out.set(id, label);
    }
  });
  return out;
};

/** Captured payments in [start, end) that match no Yulo record. */
export const unmatchedPayments = async ({ start, end }) => {
  const rows = await RazorpayPayment.find({ status: { $in: MONEY_STATUSES }, paidAt: { $gte: start, $lt: end } }).sort({ paidAt: -1 }).lean();
  const matched = await matchPayments(rows.map((r) => r.paymentId));
  return rows.filter((r) => !matched.has(r.paymentId));
};

export const paymentView = (p) => ({
  paymentId: p.paymentId,
  paidAt: p.paidAt,
  amountPaise: p.amountPaise,
  feePaise: p.feePaise,
  amountRefundedPaise: p.amountRefundedPaise,
  status: p.status,
  method: p.method,
  contact: p.contact,
  email: p.email,
  gatewayDescription: p.gatewayDescription,
  description: p.description ?? '',
});

/** GET /admin/transactions/razorpay-payments?from&to&page&limit — the ones with no Yulo record. */
export const listUnmatched = async ({ start, end, page = 1, limit = 25 }) => {
  const p = Math.max(1, Number.parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
  const all = await unmatchedPayments({ start, end });
  return {
    payments: all.slice((p - 1) * l, p * l).map(paymentView),
    total: all.length,
    totalPaise: all.reduce((s, r) => s + r.amountPaise, 0),
    page: p,
    limit: l,
    pages: Math.ceil(all.length / l),
  };
};

/** PATCH /admin/transactions/razorpay-payments/:paymentId — body { description } (super admin). */
export const describePayment = async (paymentId, description, adminId) => {
  const text = String(description ?? '').trim();
  if (text.length > 200) throw new ApiError(400, 'VALIDATION_ERROR', 'Keep the description under 200 characters');
  const row = await RazorpayPayment.findOneAndUpdate(
    { paymentId: String(paymentId) },
    { $set: { description: text, descriptionBy: new mongoose.Types.ObjectId(String(adminId)), descriptionAt: new Date() } },
    { new: true }
  ).lean();
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Payment not found — sync from Razorpay first');
  await logActivity({ adminId, action: 'finance.razorpay.describe', targetType: 'finance_entry', metadata: { paymentId: row.paymentId, description: text } });
  return paymentView(row);
};
