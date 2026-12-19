// The Inward / Outward / Cash in hand summary on the super admin's Transactions page, as the
// client defined it (answers of 11 Dec 2026, "Transactions page final answers").
//
// Like services/transactions.service.js it stores nothing of its own except the super admin's
// manual entries (models/FinanceEntry.js) and the Razorpay settlements copied in by "Sync from
// Razorpay" (models/RazorpaySettlement.js): every figure is read from the documents that already
// record the money. All amounts in PAISE.
//
// Dates: a payment counts on the day it reached Razorpay (paidAt); a restaurant charge (penalty,
// QR stand, dine-in cash fee) on the day it was booked; a manual entry on its own date.
//
// How the sections add up, with no rupee counted twice:
//   • an online order's payment is split across Inward lines — platform fee, delivery paid by the
//     customer, YPS, delivery paid by the restaurant, and what is left: the restaurant's food money
//     (owed to the restaurant). Their sum is exactly what the customer paid (tips excepted, shown
//     on their own line).
//   • penalties, QR stands and the dine-in cash platform fee are Inward too: they come out of what
//     Yulo owes the restaurant, so a restaurant payout (Outward) is smaller by the same amount.
//   • Net = Inward − Outward, so money still owed to restaurants and riders shows in Net until paid.

import Order from '../models/Order.js';
import Bill from '../models/Bill.js';
import SellerSubscription from '../models/SellerSubscription.js';
import SmsCreditPurchase from '../models/SmsCreditPurchase.js';
import JobApplication from '../models/JobApplication.js';
import PartnerApplication from '../models/PartnerApplication.js';
import StrayPayment from '../models/StrayPayment.js';
import RestaurantLedgerEntry from '../models/RestaurantLedgerEntry.js';
import RestaurantSettlement from '../models/RestaurantSettlement.js';
import RestaurantPayment from '../models/RestaurantPayment.js';
import Payout from '../models/Payout.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import FinanceEntry from '../models/FinanceEntry.js';
import RazorpaySettlement from '../models/RazorpaySettlement.js';
import RazorpayPayment from '../models/RazorpayPayment.js';
import YuloBankAccount from '../models/YuloBankAccount.js';
import { EXPENSE_CATEGORIES, FEE_GST_PERCENT } from '../config/transactions.config.js';
import { getActiveSettings } from './financeSettings.service.js';
import { balancesOf } from './restaurantPayouts.service.js';
import { parseRange } from './transactions.service.js';
import { DEFAULT_SYNC_START, unmatchedPayments } from './razorpaySync.service.js';
import { primaryResolver, accountView } from './bankAccounts.service.js';

// ── Small helpers ─────────────────────────────────────────────────────────────────────────────

const n = (field) => ({ $ifNull: [field, 0] });
const rupeesToPaise = (field) => ({ $round: [{ $multiply: [n(field), 100] }, 0] });
const sum = (expr) => ({ $sum: expr });
/** GST inside a GST-inclusive amount: total − total × 100 / (100 + rate). */
const gstInside = (total, percent) => (percent > 0 ? total - Math.round((total * 100) / (100 + percent)) : 0);
const one = async (agg) => (await agg)?.[0] ?? {};
const at = (field, { start, end }) => ({ [field]: { $gte: start, $lt: end } });

/**
 * One line on the page. `total` is what counts (GST included); `base` + `gst` is the small note
 * under it ("₹100 fee + 18% GST"). `live: false` = the rule behind the line is not built yet.
 */
const line = (key, label, { total = 0, gst = 0, gstPercent = null, count = 0, note = '', parts = null, live = true, counted = true } = {}) => ({
  key,
  label,
  totalPaise: Math.round(total),
  basePaise: Math.round(total - gst),
  gstPaise: Math.round(gst),
  gstPercent,
  count,
  note,
  parts,
  live,
  counted,
});
const totalOf = (lines) => lines.filter((l) => l.counted).reduce((s, l) => s + l.totalPaise, 0);

// ── Orders and dine-in bills paid online ──────────────────────────────────────────────────────
// Each document's payment, split the same way services/settlementMath.service.js splits it.
// `financials` (YPS, restaurant-paid delivery, Razorpay's fee) is frozen once the order is
// delivered or the bill paid; before that YPS is not known yet and the whole rest is food money.

const ONLINE_ORDER = {
  type: { $in: ['delivery', 'takeaway'] },
  paymentStatus: { $in: ['paid', 'refunded'] },
  $or: [{ paymentChannel: 'online' }, { paymentChannel: null, paymentMethod: { $ne: 'cash' } }],
};
const ONLINE_BILL = { type: 'dine_in', status: 'paid', $or: [{ paymentChannel: 'online' }, { paymentChannel: null, paidBy: 'online' }] };

const paymentSplit = (Model, match, range) =>
  Model.aggregate([
    { $match: { ...match, ...at('paidAt', range) } },
    {
      $project: {
        paid: { $ifNull: ['$paymentAmountPaise', { $ifNull: ['$charges.grandTotal', rupeesToPaise('$grandTotal')] }] },
        platform: { $ifNull: ['$charges.platformFee.total', rupeesToPaise('$platformFee')] },
        platformGst: n('$charges.platformFee.gst'),
        delivTotal: n('$charges.delivery.total'),
        delivGst: n('$charges.delivery.gst'),
        delivCustomer: { $ifNull: ['$charges.delivery.customerPays', rupeesToPaise('$deliveryFee')] },
        tip: { $ifNull: ['$charges.tip', rupeesToPaise('$tip')] },
        foodGst: n('$charges.food.gst'),
        yps: n('$financials.settlementCharge.total'),
        ypsGst: n('$financials.settlementCharge.gst'),
        ypsPercent: '$financials.settlementCharge.percent',
        restBorne: n('$financials.restaurantBorneDelivery'),
        gateway: { $ifNull: ['$financials.gateway.total', n('$razorpayFee')] },
        gatewayGst: { $ifNull: ['$financials.gateway.tax', n('$razorpayTax')] },
        booked: { $cond: [{ $ne: [{ $ifNull: ['$financials', null] }, null] }, 1, 0] },
      },
    },
    {
      $addFields: {
        // The delivery GST, shared between the customer's part and the restaurant's part.
        delivCustomerGst: {
          $cond: [{ $gt: ['$delivTotal', 0] }, { $round: [{ $divide: [{ $multiply: ['$delivGst', '$delivCustomer'] }, '$delivTotal'] }, 0] }, 0],
        },
        restBorneGst: {
          $cond: [{ $gt: ['$delivTotal', 0] }, { $round: [{ $divide: [{ $multiply: ['$delivGst', '$restBorne'] }, '$delivTotal'] }, 0] }, 0],
        },
      },
    },
    {
      $group: {
        _id: null,
        count: sum(1),
        booked: sum('$booked'),
        paid: sum('$paid'),
        platform: sum('$platform'),
        platformGst: sum('$platformGst'),
        delivCustomer: sum('$delivCustomer'),
        delivCustomerGst: sum('$delivCustomerGst'),
        delivCustomerCount: sum({ $cond: [{ $gt: ['$delivCustomer', 0] }, 1, 0] }),
        restBorne: sum('$restBorne'),
        restBorneGst: sum('$restBorneGst'),
        restBorneCount: sum({ $cond: [{ $gt: ['$restBorne', 0] }, 1, 0] }),
        tip: sum('$tip'),
        foodGst: sum('$foodGst'),
        yps: sum('$yps'),
        ypsGst: sum('$ypsGst'),
        ypsPercent: { $max: '$ypsPercent' },
        gateway: sum('$gateway'),
        gatewayGst: sum('$gatewayGst'),
      },
    },
  ]);

const addSplits = (a, b) => {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k === '_id') continue;
    out[k] = k === 'ypsPercent' ? Math.max(a[k] ?? 0, b[k] ?? 0) || null : (a[k] ?? 0) + (b[k] ?? 0);
  }
  return out;
};

// Rider pay frozen on delivered orders (base + distance + distance incentive + surge − penalty + tip), in paise.
const riderPayExpr = {
  $round: [
    {
      $multiply: [
        {
          $subtract: [
            { $add: [n('$deliveryAssignment.earningsBreakdown.basePay'), n('$deliveryAssignment.earningsBreakdown.distancePay'), n('$deliveryAssignment.earningsBreakdown.distanceIncentive'), n('$deliveryAssignment.earningsBreakdown.surgePay'), n('$deliveryAssignment.earningsBreakdown.tip')] },
            n('$deliveryAssignment.earningsBreakdown.penalty'),
          ],
        },
        100,
      ],
    },
    0,
  ],
};
const riderEarned = (match) =>
  one(
    Order.aggregate([
      { $match: { status: 'delivered', 'deliveryAssignment.earningsBreakdown.computedAt': { $ne: null }, ...match } },
      { $group: { _id: null, total: sum(riderPayExpr), count: sum(1) } },
    ])
  );

const riderPaid = (match) =>
  one(Payout.aggregate([{ $match: { status: 'paid', periodType: 'weekly', ...match } }, { $group: { _id: null, total: sum(rupeesToPaise('$netPayable')), count: sum(1) } }]));

// ── Fees Yulo charges directly (applications, seller plans, SMS, rider fee) ─────────────────────

const applicationFees = (Model, range) =>
  one(Model.aggregate([{ $match: { 'payment.status': 'paid', ...at('payment.paidAt', range) } }, { $group: { _id: null, total: sum(n('$payment.amountPaise')), count: sum(1) } }]));

const MODE_OF = { $cond: [{ $eq: ['$payment.method', 'manual'] }, { $ifNull: ['$payment.manual.mode', 'other'] }, 'online'] };

const sellerPlans = (range) =>
  SellerSubscription.aggregate([
    { $match: at('activatedAt', range) },
    { $group: { _id: MODE_OF, total: sum({ $ifNull: ['$payment.amountPaise', '$planSnapshot.totalPaise'] }), gst: sum(n('$planSnapshot.gstPaise')), count: sum(1) } },
  ]);

const smsPurchases = (range) =>
  SmsCreditPurchase.aggregate([
    { $match: { status: 'paid', ...at('paidAt', range) } },
    { $group: { _id: MODE_OF, total: sum({ $ifNull: ['$payment.amountPaise', '$totalPaise'] }), gst: sum(n('$gstPaise')), count: sum(1) } },
  ]);

const riderFees = (range) =>
  DeliveryPartner.aggregate([
    { $match: { 'securityFee.status': 'paid', ...at('securityFee.paidAt', range) } },
    { $group: { _id: { $ifNull: ['$securityFee.method', 'online'] }, total: sum(n('$securityFee.amountPaise')), count: sum(1) } },
  ]);

const byMode = (rows) => {
  const total = rows.reduce((s, r) => s + (r.total ?? 0), 0);
  const gst = rows.reduce((s, r) => s + (r.gst ?? 0), 0);
  const count = rows.reduce((s, r) => s + (r.count ?? 0), 0);
  const online = rows.filter((r) => r._id === 'online').reduce((s, r) => s + r.total, 0);
  const cash = rows.filter((r) => r._id === 'cash').reduce((s, r) => s + r.total, 0);
  const parts = rows
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total)
    .map((r) => ({ label: MODE_LABEL[r._id] ?? r._id, totalPaise: r.total, count: r.count }));
  return { total, gst, count, online, cash, direct: total - online, parts };
};
const MODE_LABEL = { online: 'Razorpay', neft: 'Bank transfer', bank_transfer: 'Bank transfer', bank: 'Bank transfer', imps: 'IMPS', rtgs: 'RTGS', upi: 'UPI', cash: 'Cash', cheque: 'Cheque', other: 'Other' };

// ── Restaurant ledger charges (penalties, QR stands, dine-in cash fee, corrections) ─────────────

const ledgerCharges = (range) =>
  RestaurantLedgerEntry.aggregate([
    { $match: { type: { $in: ['adjustment', 'counter_platform_fee', 'refund_gateway_fee'] }, ...at('createdAt', range) } },
    {
      $group: {
        _id: { type: '$type', kind: { $ifNull: ['$breakdown.kind', null] }, direction: '$direction' },
        total: sum('$amountPaise'),
        gst: sum(n('$breakdown.gstPaise')),
        quantity: sum(n('$breakdown.quantity')),
        platform: sum(n('$breakdown.yuloMoney.platformFee')),
        yps: sum(n('$breakdown.settlementCharge.total')),
        ypsGst: sum(n('$breakdown.settlementCharge.gst')),
        count: sum(1),
      },
    },
  ]);

const strayPayments = (range) =>
  one(StrayPayment.aggregate([{ $match: at('createdAt', range) }, { $group: { _id: null, total: sum(n('$amountPaise')), count: sum(1) } }]));

// ── Refunds and payouts ────────────────────────────────────────────────────────────────────────

const refunds = async (range) => {
  const pick = (Model, extra) =>
    Model.aggregate([
      {
        $match: {
          ...extra,
          'refund.status': { $in: ['processing', 'processed'] },
          $or: [at('refund.processedAt', range), { 'refund.processedAt': null, ...at('refund.initiatedAt', range) }],
        },
      },
      { $group: { _id: '$refund.status', total: sum(n('$refund.amountPaise')), count: sum(1) } },
    ]);
  const rows = (await Promise.all([pick(Order, { type: { $in: ['delivery', 'takeaway'] } }), pick(Bill, { type: 'dine_in' }), pick(StrayPayment, {})])).flat();
  const of = (s) => rows.filter((r) => r._id === s).reduce((a, r) => ({ total: a.total + r.total, count: a.count + r.count }), { total: 0, count: 0 });
  return { completed: of('processed'), processing: of('processing') };
};

const restaurantPayouts = async (range) => {
  const [weekly, anytime] = await Promise.all([
    one(RestaurantSettlement.aggregate([{ $match: { status: 'paid', ...at('payout.paidAt', range) } }, { $group: { _id: null, total: sum(n('$totals.netPayable')), count: sum(1) } }])),
    RestaurantPayment.aggregate([{ $match: at('paidAt', range) }, { $group: { _id: '$mode', total: sum('$amountPaise'), count: sum(1) } }]),
  ]);
  const anytimeTotal = anytime.reduce((s, r) => s + r.total, 0);
  const cash = anytime.filter((r) => r._id === 'cash').reduce((s, r) => s + r.total, 0);
  return { total: (weekly.total ?? 0) + anytimeTotal, count: (weekly.count ?? 0) + anytime.reduce((s, r) => s + r.count, 0), cash };
};

// ── Manual entries ─────────────────────────────────────────────────────────────────────────────

const entries = (range, kinds) =>
  FinanceEntry.aggregate([
    { $match: { voidedAt: null, kind: { $in: kinds }, ...at('date', range) } },
    {
      $group: {
        _id: { kind: '$kind', category: '$category', direction: '$direction', cash: { $eq: ['$mode', 'cash'] } },
        amount: sum('$amountPaise'),
        gst: sum('$gstPaise'),
        count: sum(1),
      },
    },
  ]);

const pickEntries = (rows, test) => rows.filter((r) => test(r._id)).reduce((a, r) => ({ amount: a.amount + r.amount, gst: a.gst + r.gst, count: a.count + r.count }), { amount: 0, gst: 0, count: 0 });

export const openingBalance = async () => {
  const e = await FinanceEntry.findOne({ kind: 'opening_balance', voidedAt: null }).sort({ date: -1, createdAt: -1 }).lean();
  return e ? { amountPaise: e.amountPaise, date: e.date, id: e._id, accountId: e.accountId ?? null } : null;
};

// ── The summary ────────────────────────────────────────────────────────────────────────────────

/** GET /admin/transactions/overview — Inward, Outward, Net and Cash in hand for [from, to]. */
export const transactionsOverview = async ({ from, to } = {}) => {
  const range = parseRange({ from, to });
  const settings = await getActiveSettings();
  const platformGstPct = settings.platformFeeGstPercent ?? 18;
  const serviceGstPct = settings.serviceGstPercent ?? 18;

  const [orderSplit, billSplit, jobs, partners, plans, sms, riderFeeRows, ledger, refundRows, payouts, earnedInRange, paidRiders, entryRows, strays] = await Promise.all([
    one(paymentSplit(Order, ONLINE_ORDER, range)),
    one(paymentSplit(Bill, ONLINE_BILL, range)),
    applicationFees(JobApplication, range),
    applicationFees(PartnerApplication, range),
    sellerPlans(range),
    smsPurchases(range),
    riderFees(range),
    ledgerCharges(range),
    refunds(range),
    restaurantPayouts(range),
    riderEarned(at('paidAt', range)),
    riderPaid(at('paidAt', range)),
    entries(range, ['expense', 'gst_payment']),
    strayPayments(range),
  ]);
  const pay = addSplits(orderSplit, billSplit);

  // Restaurant ledger charges.
  const led = (type, kind, direction) =>
    ledger.filter((r) => r._id.type === type && (kind === undefined || r._id.kind === kind) && (direction === undefined || r._id.direction === direction));
  const tally = (rows) => rows.reduce((a, r) => ({ total: a.total + r.total, gst: a.gst + r.gst, count: a.count + r.count, quantity: a.quantity + r.quantity, platform: a.platform + r.platform, yps: a.yps + r.yps, ypsGst: a.ypsGst + r.ypsGst }), { total: 0, gst: 0, count: 0, quantity: 0, platform: 0, yps: 0, ypsGst: 0 });
  const penalties = tally(led('adjustment', 'penalty'));
  const qrStands = tally(led('adjustment', 'qr_stand'));
  const counterFees = tally(led('counter_platform_fee'));
  const refundFees = tally(led('refund_gateway_fee'));
  const correctionsIn = tally(led('adjustment', 'correction', 'debit')).total + tally(led('adjustment', null, 'debit')).total;
  const correctionsOut = tally(led('adjustment', 'correction', 'credit')).total + tally(led('adjustment', null, 'credit')).total;

  const planM = byMode(plans);
  const smsM = byMode(sms);
  const riderFeeM = byMode(riderFeeRows);
  const counterPlatformGst = gstInside(counterFees.platform, platformGstPct);
  const foodMoney = (pay.paid ?? 0) - (pay.platform ?? 0) - (pay.delivCustomer ?? 0) - (pay.tip ?? 0) - (pay.yps ?? 0) - (pay.restBorne ?? 0);
  const ypsPercent = pay.ypsPercent ?? settings.settlementChargePercent;

  const inward = [
    line('job_fee', 'Job application fee', { total: jobs.total ?? 0, gst: gstInside(jobs.total ?? 0, FEE_GST_PERCENT), gstPercent: FEE_GST_PERCENT, count: jobs.count ?? 0 }),
    line('partner_fee', 'Seller application fee', {
      total: partners.total ?? 0,
      gst: gstInside(partners.total ?? 0, FEE_GST_PERCENT),
      gstPercent: FEE_GST_PERCENT,
      count: partners.count ?? 0,
      note: 'Includes the Interest Form (the "Select your business" form on the careers site)',
    }),
    line('seller_plan', 'Seller coupon plans', { total: planM.total, gst: planM.gst, gstPercent: 18, count: planM.count, parts: planM.parts }),
    line('sms_credits', 'Seller SMS', { total: smsM.total, gst: smsM.gst, gstPercent: 18, count: smsM.count, parts: smsM.parts }),
    line('rider_fee', 'Rider food safety fee', { total: riderFeeM.total, count: riderFeeM.count, parts: riderFeeM.parts, note: 'No GST taken on this fee' }),
    line('customer_platform', 'Customer platform fee', {
      total: (pay.platform ?? 0) + counterFees.platform,
      gst: (pay.platformGst ?? 0) + counterPlatformGst,
      gstPercent: platformGstPct,
      count: (pay.count ?? 0) + counterFees.count,
      parts: [
        { label: 'Online orders and bills', totalPaise: pay.platform ?? 0, count: pay.count ?? 0 },
        { label: 'Dine-in cash bills (taken from the restaurant payout)', totalPaise: counterFees.platform, count: counterFees.count },
      ].filter((p) => p.totalPaise > 0),
    }),
    line('restaurant_platform', 'Restaurant platform (monthly plan)', { live: false, note: 'Monthly restaurant plans (trial ₹1,180 incl. GST) are not set up yet' }),
    line('restaurant_food', 'Restaurant food money (owed to restaurants)', {
      total: foodMoney,
      gst: pay.foodGst ?? 0,
      count: pay.count ?? 0,
      note: 'What customers paid for food, after Yulo\'s fees. The food GST is the restaurant\'s.',
    }),
    line('restaurant_penalty', 'Restaurant penalty', { total: penalties.total, count: penalties.count, note: 'No GST on penalties' }),
    line('delivery_customer', 'Delivery fee paid by customer', { total: pay.delivCustomer ?? 0, gst: pay.delivCustomerGst ?? 0, gstPercent: serviceGstPct, count: pay.delivCustomerCount ?? 0 }),
    line('delivery_restaurant', 'Delivery fee paid by restaurant', { total: pay.restBorne ?? 0, gst: pay.restBorneGst ?? 0, gstPercent: serviceGstPct, count: pay.restBorneCount ?? 0 }),
    line('yps', `YPS (${ypsPercent ?? 3.5}% incl. GST)`, {
      total: (pay.yps ?? 0) + counterFees.yps,
      gst: (pay.ypsGst ?? 0) + counterFees.ypsGst,
      gstPercent: serviceGstPct,
      count: (pay.booked ?? 0) + counterFees.count,
      note: (pay.count ?? 0) > (pay.booked ?? 0) ? `Counted once an order is delivered — ${(pay.count ?? 0) - (pay.booked ?? 0)} paid order(s) not delivered yet` : '',
    }),
    line('qr_stand', 'Product QR code stand', { total: qrStands.total, gst: qrStands.gst, gstPercent: 18, count: qrStands.quantity, note: qrStands.quantity ? `${qrStands.quantity} stand(s) taken from restaurant payouts` : '' }),
    line('refund_fees', 'Razorpay fees recovered from restaurants', { total: refundFees.total, count: refundFees.count, note: 'Razorpay keeps its fee on refunds; the restaurant pays it' }),
    line('corrections', 'Manual restaurant corrections (net)', { total: correctionsIn - correctionsOut, note: 'Debits minus credits made by admins' }),
    line('tips', 'Rider tips collected', { total: pay.tip ?? 0 }),
    line('unmatched', 'Unmatched payments (to refund)', {
      total: strays.total ?? 0,
      count: strays.count ?? 0,
      note: 'Paid twice or refused — owed back; the refund shows in Outward',
    }),
  ].filter((l) => !(['refund_fees', 'corrections', 'tips', 'unmatched'].includes(l.key) && l.totalPaise === 0));

  // Razorpay payments that match no Yulo record — trial payments (client, 12 Dec 2026). Shown, but
  // kept out of the totals and Net: the money is real, the income is not.
  const others = await unmatchedPayments(range);
  const othersTotal = others.reduce((s, r) => s + r.amountPaise, 0);
  if (othersTotal) {
    const described = others.filter((r) => r.description).length;
    inward.push(
      line('other_razorpay', 'Trial / other Razorpay payments', {
        total: othersTotal,
        count: others.length,
        counted: false,
        note: `Paid through Razorpay with no Yulo record — not counted in the totals or Net${described < others.length ? ` · ${others.length - described} without a description` : ''}`,
      })
    );
  }

  const gstCollectedLines = ['job_fee', 'partner_fee', 'seller_plan', 'sms_credits', 'customer_platform', 'delivery_customer', 'delivery_restaurant', 'yps', 'qr_stand'];
  const gstCollected = inward.filter((l) => gstCollectedLines.includes(l.key)).reduce((s, l) => s + l.gstPaise, 0);
  inward.push(line('gst_collected', 'GST collected', { total: gstCollected, gst: gstCollected, counted: false, note: 'Already inside the lines above — shown for the GST return' }));

  // Outward.
  const products = pickEntries(entryRows, (id) => id.kind === 'expense' && id.category === 'product');
  const expenseRows = entryRows.filter((r) => r._id.kind === 'expense' && r._id.category !== 'product');
  const otherExpenses = pickEntries(expenseRows, () => true);
  const expenseParts = Object.entries(
    expenseRows.reduce((m, r) => ({ ...m, [r._id.category]: (m[r._id.category] ?? 0) + r.amount + r.gst }), {})
  ).map(([k, v]) => ({ label: EXPENSE_CATEGORIES[k] ?? k, totalPaise: v }));
  const gstPaid = pickEntries(entryRows, (id) => id.kind === 'gst_payment');
  const gstInput = (pay.gatewayGst ?? 0) + products.gst + otherExpenses.gst;
  const gstOwed = gstCollected - gstInput;
  const [earnedAll, paidAll] = await Promise.all([riderEarned({}), riderPaid({})]);
  const dueToRiders = Math.max(0, (earnedAll.total ?? 0) - (paidAll.total ?? 0));

  const outward = [
    line('razorpay_fee', 'Razorpay fee', {
      total: pay.gateway ?? 0,
      gst: pay.gatewayGst ?? 0,
      gstPercent: 18,
      count: pay.count ?? 0,
      note: 'Actual fee Razorpay charged on orders and dine-in bills. Its GST is GST input.',
    }),
    line('product_cost', 'Product cost', { total: products.amount + products.gst, gst: products.gst, count: products.count }),
    line('expenses', 'Expenses', { total: otherExpenses.amount + otherExpenses.gst, gst: otherExpenses.gst, count: otherExpenses.count, parts: expenseParts }),
    line('rider_payment', 'Delivery partner payment', {
      total: earnedInRange.total ?? 0,
      count: earnedInRange.count ?? 0,
      note: 'Earned on orders paid in these dates. No GST is taken from riders.',
      parts: [
        { label: 'Paid to riders in these dates', totalPaise: paidRiders.total ?? 0, count: paidRiders.count ?? 0 },
        { label: 'Still to pay (all riders, today)', totalPaise: dueToRiders },
        { label: 'Incentive lapsed (Yulo\'s profit) — not set up yet', totalPaise: 0 },
      ],
    }),
    line('gst', 'GST payable', {
      total: gstOwed,
      gst: gstOwed,
      count: gstPaid.count,
      note: 'GST collected − GST input (Razorpay GST and GST on expenses)',
      parts: [
        { label: 'GST collected', totalPaise: gstCollected },
        { label: 'GST input', totalPaise: -gstInput },
        { label: 'Paid to government (challans)', totalPaise: gstPaid.amount, count: gstPaid.count },
        { label: 'Still payable', totalPaise: gstOwed - gstPaid.amount },
      ],
    }),
    line('refunds', 'Refund amount', {
      total: refundRows.completed.total + refundRows.processing.total,
      count: refundRows.completed.count + refundRows.processing.count,
      parts: [
        { label: 'Completed', totalPaise: refundRows.completed.total, count: refundRows.completed.count },
        { label: 'In process', totalPaise: refundRows.processing.total, count: refundRows.processing.count },
      ],
    }),
    line('restaurant_payouts', 'Restaurant payouts', { total: payouts.total, count: payouts.count }),
  ];

  const inwardTotal = totalOf(inward);
  const outwardTotal = totalOf(outward);

  return {
    range: { from: from ?? null, to: to ?? null },
    inward: { lines: inward, totalPaise: inwardTotal },
    outward: { lines: outward, totalPaise: outwardTotal },
    netPaise: inwardTotal - outwardTotal,
    cashInHand: await cashInHand(range.end, { dueToRiders }),
  };
};

// ── Cash in hand: balances on the last day of the range, counted from the opening balance ───────
// The opening balance's date (else 1 April 2026, the start of the financial year) is where counting
// starts. Held at Razorpay comes from Razorpay's own figures once synced; every bank movement is
// counted on the account that was primary on its day.

const sumOf = (rows, f) => rows.reduce((s, r) => s + (f(r) || 0), 0);

const cashInHand = async (end, { dueToRiders }) => {
  const opening = await openingBalance();
  const window = { start: opening?.date ?? DEFAULT_SYNC_START, end };
  const inWindow = (field) => at(field, window);

  const [synced, settlements, plans, sms, riderFeeDocs, entryRows, weeklyPaid, restaurantPaid, ridersPaid, accounts, resolve, restaurantBalances, lastSync, settledAllTime, orderSplit, billSplit, jobs, partners, refundRows, strays, planModes, smsModes, feeModes] = await Promise.all([
    // Held at Razorpay is a running total over the account's whole history (up to the "To" date).
    one(RazorpayPayment.aggregate([
      { $match: { status: { $in: ['captured', 'refunded'] }, paidAt: { $lt: end } } },
      { $group: { _id: null, amount: sum('$amountPaise'), fee: sum('$feePaise'), refunded: sum('$amountRefundedPaise'), count: sum(1) } },
    ])),
    RazorpaySettlement.find(inWindow('settledAt')).select('amountPaise settledAt').lean(),
    SellerSubscription.find({ ...inWindow('activatedAt'), 'payment.method': 'manual' }).select('activatedAt payment').lean(),
    SmsCreditPurchase.find({ status: 'paid', ...inWindow('paidAt'), 'payment.method': 'manual' }).select('paidAt payment totalPaise').lean(),
    DeliveryPartner.find({ 'securityFee.status': 'paid', ...inWindow('securityFee.paidAt'), 'securityFee.method': { $nin: ['online', null] } }).select('securityFee').lean(),
    FinanceEntry.find({ voidedAt: null, kind: { $in: ['expense', 'gst_payment', 'money_received', 'bank_correction'] }, ...inWindow('date') }).lean(),
    RestaurantSettlement.find({ status: 'paid', ...inWindow('payout.paidAt') }).select('payout totals').lean(),
    RestaurantPayment.find(inWindow('paidAt')).select('paidAt amountPaise mode').lean(),
    Payout.find({ status: 'paid', periodType: 'weekly', ...inWindow('paidAt') }).select('paidAt netPayable').lean(),
    YuloBankAccount.find().sort({ isPrimary: -1, createdAt: 1 }).lean(),
    primaryResolver(),
    balancesOf(),
    RazorpaySettlement.findOne().sort({ updatedAt: -1 }).select('updatedAt').lean(),
    one(RazorpaySettlement.aggregate([{ $match: { settledAt: { $lt: end } } }, { $group: { _id: null, total: sum('$amountPaise') } }])),
    one(paymentSplit(Order, ONLINE_ORDER, window)),
    one(paymentSplit(Bill, ONLINE_BILL, window)),
    applicationFees(JobApplication, window),
    applicationFees(PartnerApplication, window),
    refunds(window),
    strayPayments(window),
    sellerPlans(window),
    smsPurchases(window),
    riderFees(window),
  ]);

  // Every movement into or out of the bank: { at, amount (± paise), source, accountId? }.
  const moves = [];
  const add = (atDate, amount, source, accountId = null) => amount && moves.push({ at: atDate, amount, source, accountId: accountId ? String(accountId) : null });
  // A manual entry has a date but no time. Typed in on that same day: it counts at the moment it
  // was saved (so entries made before a primary switch stay on the old account). Back-dated: at the
  // end of its day.
  const entryAt = (e) => {
    const dayStart = new Date(e.date).getTime();
    const saved = new Date(e.createdAt ?? 0).getTime();
    return saved >= dayStart && saved < dayStart + 86_400_000 ? new Date(saved) : new Date(dayStart + 86_400_000 - 1);
  };
  for (const s of settlements) add(s.settledAt, s.amountPaise, 'settled');
  const direct = { cash: 0 };
  const directIn = (atDate, amount, mode) => (mode === 'cash' ? (direct.cash += amount) : add(atDate, amount, 'direct'));
  for (const p of plans) directIn(p.activatedAt, p.payment?.amountPaise ?? 0, p.payment?.manual?.mode);
  for (const p of sms) directIn(p.paidAt, p.payment?.amountPaise ?? p.totalPaise ?? 0, p.payment?.manual?.mode);
  for (const r of riderFeeDocs) directIn(r.securityFee.paidAt, r.securityFee.amountPaise ?? 0, r.securityFee.method);
  let cashSpent = 0;
  for (const e of entryRows) {
    const cash = e.mode === 'cash';
    if (e.kind === 'money_received') cash ? (direct.cash += e.amountPaise) : add(entryAt(e), e.amountPaise, 'direct', e.accountId);
    else if (e.kind === 'bank_correction') add(entryAt(e), e.direction === 'out' ? -e.amountPaise : e.amountPaise, 'correction', e.accountId);
    else {
      const out = e.amountPaise + (e.kind === 'expense' ? e.gstPaise ?? 0 : 0);
      cash ? (cashSpent += out) : add(entryAt(e), -out, 'paid', e.accountId);
    }
  }
  for (const s of weeklyPaid) add(s.payout?.paidAt, -(s.totals?.netPayable ?? 0), 'paid');
  for (const r of restaurantPaid) (r.mode === 'cash' ? (cashSpent += r.amountPaise) : add(r.paidAt, -r.amountPaise, 'paid'));
  for (const r of ridersPaid) add(r.paidAt, -Math.round((r.netPayable ?? 0) * 100), 'paid');

  const openingAmount = opening?.amountPaise ?? 0;
  const bySource = (src) => sumOf(moves.filter((m) => m.source === src), (m) => m.amount);
  const bank = openingAmount + sumOf(moves, (m) => m.amount);

  // Per account: the opening balance on its account, each movement on the account primary that day.
  const perAccount = new Map(accounts.map((a) => [String(a._id), 0]));
  if (accounts.length) {
    const openingAccount = opening?.accountId ? String(opening.accountId) : resolve(window.start);
    perAccount.set(openingAccount, (perAccount.get(openingAccount) ?? 0) + openingAmount);
    for (const m of moves) {
      const id = m.accountId ?? resolve(m.at);
      perAccount.set(id, (perAccount.get(id) ?? 0) + m.amount);
    }
  }

  // Held at Razorpay. Synced: Razorpay's own payments − fees − refunds − settled. Not synced yet:
  // estimated from Yulo's records.
  const pay = addSplits(orderSplit, billSplit);
  const settledTotal = sumOf(settlements, (s) => s.amountPaise);
  const usingRazorpay = (synced.count ?? 0) > 0;
  const received = usingRazorpay
    ? synced.amount
    : (pay.paid ?? 0) + (jobs.total ?? 0) + (partners.total ?? 0) + (strays.total ?? 0) + byMode(planModes).online + byMode(smsModes).online + byMode(feeModes).online;
  const fees = usingRazorpay ? synced.fee : pay.gateway ?? 0;
  const refunded = usingRazorpay ? synced.refunded : refundRows.completed.total + refundRows.processing.total;
  const settledForHeld = usingRazorpay ? settledAllTime.total ?? 0 : settledTotal;
  const heldRaw = received - fees - refunded - settledForHeld;
  const held = Math.max(0, heldRaw);
  const owedToRestaurants = [...restaurantBalances.values()].reduce((s, b) => s + Math.max(0, b.balancePaise), 0);

  return {
    opening: opening ? { amountPaise: opening.amountPaise, date: opening.date } : null,
    countedFrom: window.start,
    accounts: accounts.map((a) => ({ ...accountView(a, { full: false }), balancePaise: perAccount.get(String(a._id)) ?? 0 })),
    lines: [
      line('bank', 'Bank', {
        total: bank,
        note: opening ? '' : 'No opening balance entered — counted from ₹0 on 1 Apr 2026',
        parts: [
          ...accounts.map((a) => ({ label: `${a.label || a.bankName} •••• ${String(a.accountNumber).slice(-4)}${a.isPrimary ? ' (primary)' : ''}`, totalPaise: perAccount.get(String(a._id)) ?? 0 })),
          { label: 'Opening balance', totalPaise: openingAmount },
          { label: 'Settled from Razorpay', totalPaise: settledTotal, count: settlements.length },
          { label: 'Paid to Yulo directly (bank / UPI)', totalPaise: bySource('direct') },
          { label: 'Corrections', totalPaise: bySource('correction') },
          { label: 'Payments marked paid', totalPaise: bySource('paid') },
        ],
      }),
      line('razorpay_held', 'Held at Razorpay (not settled yet)', {
        total: held,
        note: !lastSync
          ? 'Not synced from Razorpay yet — estimated from Yulo\'s records'
          : heldRaw < 0
            ? 'Razorpay settled more than the payments synced — press Sync from Razorpay again'
            : usingRazorpay
              ? 'From Razorpay\'s own figures, over the whole account'
              : '',
        parts: [
          { label: 'Payments received', totalPaise: received },
          { label: 'Razorpay fees', totalPaise: -fees },
          { label: 'Refunded', totalPaise: -refunded },
          { label: 'Settled to bank', totalPaise: -settledForHeld },
        ],
      }),
      line('razorpay_on_hold', 'Razorpay on hold (disputes)', { live: false, note: 'Disputed payments are not tracked yet' }),
      line('cash', 'Cash with Yulo', { total: direct.cash - cashSpent, note: 'Cash payments recorded by admins, minus cash spent' }),
      line('to_distribute', 'To be paid out', {
        total: owedToRestaurants + dueToRiders,
        counted: false,
        parts: [
          { label: 'Owed to restaurants', totalPaise: owedToRestaurants },
          { label: 'Owed to riders', totalPaise: dueToRiders },
        ],
      }),
      line('refunded', 'Refunded', { total: refunded, counted: false }),
    ],
    settlementsSyncedAt: lastSync?.updatedAt ?? null,
  };
};
