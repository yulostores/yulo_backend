// The Transactions page's Inward / Outward / Cash in hand summary (client answers, 11 Dec 2026),
// the super admin's manual entries, penalty categories, QR stands and the Razorpay settlements sync.
// In-memory MongoDB; Razorpay is a fake.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { seedBasics } from '../test-utils/paymentFixtures.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const { default: Order } = await import('../models/Order.js');
const { default: Bill } = await import('../models/Bill.js');
const { default: SellerSubscription } = await import('../models/SellerSubscription.js');
const { default: SmsCreditPurchase } = await import('../models/SmsCreditPurchase.js');
const { default: JobApplication } = await import('../models/JobApplication.js');
const { default: PartnerApplication } = await import('../models/PartnerApplication.js');
const { default: RestaurantLedgerEntry } = await import('../models/RestaurantLedgerEntry.js');
const { default: RestaurantPayment } = await import('../models/RestaurantPayment.js');
const { default: Payout } = await import('../models/Payout.js');
const { default: DeliveryPartner } = await import('../models/DeliveryPartner.js');
const { default: RazorpaySettlement } = await import('../models/RazorpaySettlement.js');
const { default: RazorpayPayment } = await import('../models/RazorpayPayment.js');
const { default: AdminRole } = await import('../models/AdminRole.js');
const { generateTokens } = await import('../services/auth.service.js');
const { __setRazorpayForTests } = await import('../services/razorpayClient.js');

let mongo;
let srv;
let seed;
let admin;
let adminUser;
const oid = () => new mongoose.Types.ObjectId();
const ist = (s) => new Date(`${s}+05:30`);

before(async () => {
  mongo = await startMemoryMongo();
  srv = await startTestServer();
});
after(async () => {
  __setRazorpayForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongo.clear();
  seed = await seedBasics();
  adminUser = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
  admin = { authorization: `Bearer ${generateTokens(adminUser._id, 'admin').accessToken}` };
  const rid = seed.restaurant._id;

  await Order.collection.insertMany([
    // A: ₹432 delivery, delivered and booked. Food ₹400, platform ₹12, customer delivery ₹20
    // (of ₹55; the restaurant pays ₹35), YPS ₹17.84, Razorpay ₹10.19.
    {
      _id: oid(), restaurantId: rid, type: 'delivery', status: 'delivered', paymentStatus: 'paid', paymentChannel: 'online', paymentMethod: 'online',
      paidAt: ist('2026-12-02T10:00:00'), paymentAmountPaise: 43200, razorpayPaymentId: 'pay_A',
      charges: { grandTotal: 43200, food: { gst: 1905 }, platformFee: { total: 1200, gst: 183 }, delivery: { total: 5500, gst: 839, customerPays: 2000, paidBy: 'split' }, tip: 0 },
      financials: { settlementCharge: { total: 1784, gst: 272, percent: 4.13 }, restaurantBorneDelivery: 3500, gateway: { total: 1019, tax: 155 } },
      deliveryAssignment: { earningsBreakdown: { basePay: 20, distancePay: 18, surgePay: 0, tip: 0, penalty: 0, computedAt: ist('2026-12-02T10:05:00') } },
    },
    // C: ₹100 takeaway, refunded in full; never booked (no YPS yet, no Razorpay fee known).
    {
      _id: oid(), restaurantId: rid, type: 'takeaway', status: 'cancelled', paymentStatus: 'refunded', paymentChannel: 'online', paymentMethod: 'online',
      paidAt: ist('2026-12-04T10:00:00'), paymentAmountPaise: 10000,
      charges: { grandTotal: 10000, platformFee: { total: 1200, gst: 183 }, delivery: null, tip: 0 },
      refund: { status: 'processed', amountPaise: 10000, processedAt: ist('2026-12-04T12:00:00') },
    },
    // Cash on delivery — never reaches Yulo.
    { _id: oid(), restaurantId: rid, type: 'delivery', status: 'delivered', paymentStatus: 'paid', paymentChannel: 'cod', paymentMethod: 'cash', paidAt: ist('2026-12-02T11:00:00'), grandTotal: 300 },
  ]);
  // B: ₹236 dine-in bill paid online.
  await Bill.collection.insertOne({
    _id: oid(), restaurantId: rid, type: 'dine_in', status: 'paid', paymentChannel: 'online', paidBy: 'online', paidAt: ist('2026-12-03T20:00:00'), paymentAmountPaise: 23600,
    charges: { grandTotal: 23600, platformFee: { total: 1200, gst: 183 } },
    financials: { settlementCharge: { total: 975, gst: 149, percent: 4.13 }, restaurantBorneDelivery: 0, gateway: { total: 557, tax: 85 } },
  });
  // A dine-in bill paid in cash at the counter: ₹12 platform fee + ₹0.50 YPS owed by the restaurant.
  await RestaurantLedgerEntry.collection.insertOne({
    restaurantId: rid, type: 'counter_platform_fee', direction: 'debit', amountPaise: 1250, billId: oid(), eligibleAt: ist('2026-12-03T21:00:00'), createdAt: ist('2026-12-03T21:00:00'), settlementId: null,
    breakdown: { yuloMoney: { platformFee: 1200, deliveryCharge: 0 }, settlementCharge: { total: 50, gst: 8, percent: 4.13 } },
  });

  await JobApplication.collection.insertOne({ _id: oid(), fullName: 'Asha', payment: { amountPaise: 10000, status: 'paid', paidAt: ist('2026-12-01T09:00:00') } });
  await PartnerApplication.collection.insertOne({ _id: oid(), businessName: 'Glow', payment: { amountPaise: 10000, status: 'paid', paidAt: ist('2026-12-01T09:30:00') } });
  await SellerSubscription.collection.insertOne({ _id: oid(), sellerId: oid(), status: 'active', activatedAt: ist('2026-12-01T11:00:00'), planSnapshot: { name: 'Basic', totalPaise: 590000, gstPaise: 90000 }, payment: { method: 'razorpay', amountPaise: 590000 } });
  await SmsCreditPurchase.collection.insertOne({ _id: oid(), sellerId: oid(), status: 'paid', paidAt: ist('2026-12-01T12:00:00'), totalPaise: 11800, gstPaise: 1800, payment: { method: 'manual', amountPaise: 11800, manual: { mode: 'cash' } } });
  await DeliveryPartner.collection.insertOne({ _id: oid(), fullName: 'Ravi', securityFee: { status: 'paid', amountPaise: 100000, paidAt: ist('2026-12-01T13:00:00'), method: 'upi' } });

  await Payout.collection.insertOne({ _id: oid(), partnerId: oid(), periodType: 'weekly', status: 'paid', paidAt: ist('2026-12-05T19:00:00'), netPayable: 30 });
  await RestaurantPayment.collection.insertOne({ _id: oid(), restaurantId: rid, paymentNumber: 'RP-1', amountPaise: 20000, kind: 'partial', mode: 'neft', reference: 'UTR1', paidAt: ist('2026-12-05T18:00:00') });
  await RazorpaySettlement.create({ settlementId: 'setl_1', amountPaise: 300000, settledAt: ist('2026-12-04T09:00:00') });
});

const post = (path, body, headers = admin) => srv.request('POST', `/api/admin${path}`, { body, headers });
const overview = async (q = {}) => {
  const res = await srv.get(`/api/admin/transactions/overview?${new URLSearchParams(q)}`, admin);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
};
const lineOf = (section, key) => section.lines.find((l) => l.key === key);

const addEverything = async () => {
  const rid = String(seed.restaurant._id);
  const must = async (res) => assert.equal(res.status, 201, JSON.stringify(res.body));
  await must(await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'penalty', category: 'late_preparation', amountPaise: 50000, direction: 'debit', note: 'Orders kept waiting' }));
  await must(await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'qr_stand', quantity: 3, note: 'Three table stands' }));
  await must(await post('/transactions/entries', { kind: 'opening_balance', date: '2026-11-30', amountPaise: 2000000 }));
  await must(await post('/transactions/entries', { kind: 'expense', category: 'rent', date: '2026-12-02', amountPaise: 1000000, gstPaise: 180000, reference: 'Bill 7' }));
  await must(await post('/transactions/entries', { kind: 'expense', category: 'salary', date: '2026-12-02', amountPaise: 1000000, gstPaise: 0, mode: 'cash' }));
  await must(await post('/transactions/entries', { kind: 'expense', category: 'product', date: '2026-12-02', amountPaise: 50000, gstPaise: 9000 }));
  await must(await post('/transactions/entries', { kind: 'gst_payment', date: '2026-12-03', amountPaise: 20000, reference: 'CHL-001' }));
  await must(await post('/transactions/entries', { kind: 'money_received', category: 'owner_investment', date: '2026-12-03', amountPaise: 500000 }));
  await must(await post('/transactions/entries', { kind: 'bank_correction', direction: 'out', date: '2026-12-05', amountPaise: 1000, note: 'Bank charges' }));
};

test('Inward: every line split the way the client asked, and it adds up to the money that came in', async () => {
  await addEverything();
  const d = await overview();
  const i = (k) => lineOf(d.inward, k);

  assert.equal(i('job_fee').totalPaise, 10000);
  assert.equal(i('job_fee').gstPaise, 1525); // ₹100 incl. 18% GST
  assert.equal(i('partner_fee').totalPaise, 10000);
  assert.match(i('partner_fee').note, /Interest Form/);
  assert.equal(i('seller_plan').totalPaise, 590000);
  assert.equal(i('seller_plan').gstPaise, 90000);
  assert.equal(i('sms_credits').totalPaise, 11800);
  assert.deepEqual(i('sms_credits').parts.map((p) => p.label), ['Cash']);
  assert.equal(i('rider_fee').totalPaise, 100000);
  assert.equal(i('customer_platform').totalPaise, 4800); // 3 online + 1 dine-in cash
  assert.equal(i('customer_platform').gstPaise, 732);
  assert.equal(i('restaurant_platform').live, false);
  assert.equal(i('restaurant_food').totalPaise, 34716 + 21425 + 8800);
  assert.equal(i('restaurant_penalty').totalPaise, 50000);
  assert.equal(i('delivery_customer').totalPaise, 2000);
  assert.equal(i('delivery_customer').gstPaise, 305);
  assert.equal(i('delivery_restaurant').totalPaise, 3500);
  assert.equal(i('delivery_restaurant').gstPaise, 534);
  assert.equal(i('yps').totalPaise, 1784 + 975 + 50);
  assert.equal(i('yps').gstPaise, 272 + 149 + 8);
  assert.match(i('yps').note, /1 paid order\(s\) not delivered yet/);
  assert.equal(i('qr_stand').totalPaise, 88500); // 3 × (₹250 + 18%)
  assert.equal(i('qr_stand').gstPaise, 13500);
  assert.equal(i('qr_stand').count, 3);

  // The online orders and bill split into lines that add back to exactly what customers paid.
  const orderLines = ['restaurant_food', 'delivery_customer', 'delivery_restaurant'].reduce((s, k) => s + i(k).totalPaise, 0) + 3600 + 2759;
  assert.equal(orderLines, 43200 + 23600 + 10000);

  const gst = i('gst_collected');
  assert.equal(gst.counted, false);
  assert.equal(gst.totalPaise, 1525 + 1525 + 90000 + 1800 + 732 + 305 + 534 + 429 + 13500);
  assert.equal(d.inward.totalPaise, 938350);
  assert.equal(i('unmatched'), undefined, 'no unmatched payments → no line');
});

test('Outward, GST payable and Net', async () => {
  await addEverything();
  const d = await overview();
  const o = (k) => lineOf(d.outward, k);

  assert.equal(o('razorpay_fee').totalPaise, 1019 + 557);
  assert.equal(o('razorpay_fee').gstPaise, 155 + 85);
  assert.equal(o('product_cost').totalPaise, 59000);
  assert.equal(o('expenses').totalPaise, 1180000 + 1000000);
  assert.equal(o('expenses').gstPaise, 180000);
  assert.deepEqual(o('expenses').parts.map((p) => p.label).sort(), ['Rent', 'Salary']);

  assert.equal(o('rider_payment').totalPaise, 3800); // ₹20 + ₹18 on the delivered order
  assert.deepEqual(o('rider_payment').parts.slice(0, 2).map((p) => p.totalPaise), [3000, 800]);

  const gstCollected = lineOf(d.inward, 'gst_collected').totalPaise;
  const gstInput = 240 + 9000 + 180000;
  assert.equal(o('gst').totalPaise, gstCollected - gstInput);
  assert.equal(o('gst').parts.find((p) => p.label.startsWith('Paid to government')).totalPaise, 20000);
  assert.equal(o('gst').parts.find((p) => p.label === 'Still payable').totalPaise, gstCollected - gstInput - 20000);

  assert.deepEqual(o('refunds').parts.map((p) => p.totalPaise), [10000, 0]);
  assert.equal(o('restaurant_payouts').totalPaise, 20000);
  assert.equal(d.outward.totalPaise, 1576 + 59000 + 2180000 + 3800 + (gstCollected - gstInput) + 10000 + 20000);
  assert.equal(d.netPaise, d.inward.totalPaise - d.outward.totalPaise);
});

test('Cash in hand: bank from the opening balance, Razorpay held vs settled, cash, money to pay out', async () => {
  await addEverything();
  const d = await overview();
  const c = (k) => lineOf(d.cashInHand, k);

  assert.equal(d.cashInHand.opening.amountPaise, 2000000);
  // 20,000 + 3,000 settled + 1,000 rider fee (UPI) + 5,000 owner − 10 correction − 200 restaurant
  // − 30 rider − (11,800 rent + 590 product + 200 GST challan) = ₹16,170.
  assert.equal(c('bank').totalPaise, 1617000);
  // In ₹6,868 − fees ₹15.76 − refund ₹100 − settled ₹3,000.
  assert.equal(c('razorpay_held').totalPaise, 686800 - 1576 - 10000 - 300000);
  assert.equal(c('razorpay_on_hold').live, false);
  assert.equal(c('cash').totalPaise, 11800 - 1000000);
  assert.equal(c('to_distribute').totalPaise, 800); // restaurant owes Yulo; riders are owed ₹8
  assert.equal(c('refunded').totalPaise, 10000);
});

test('an unmatched payment is Inward (owed back) and its refund Outward', async () => {
  const { default: StrayPayment } = await import('../models/StrayPayment.js');
  await StrayPayment.collection.insertOne({ _id: oid(), kind: 'duplicate_payment', amountPaise: 43200, createdAt: ist('2026-12-02T10:01:00'), refund: { status: 'processing', amountPaise: 43200, initiatedAt: ist('2026-12-02T11:00:00') } });
  const d = await overview();
  assert.equal(lineOf(d.inward, 'unmatched').totalPaise, 43200);
  assert.equal(lineOf(d.outward, 'refunds').parts.find((p) => p.label === 'In process').totalPaise, 43200);
});

test('date range: a payment counts on the day it reached Razorpay', async () => {
  const d = await overview({ from: '2026-12-03', to: '2026-12-03' });
  assert.equal(lineOf(d.inward, 'restaurant_food').totalPaise, 21425); // only bill B
  assert.equal(lineOf(d.inward, 'customer_platform').totalPaise, 2400); // bill B + the counter bill
  assert.equal(lineOf(d.inward, 'job_fee').totalPaise, 0);
});

test('entries: validation, voiding, listing', async () => {
  let res = await post('/transactions/entries', { kind: 'expense', date: '2026-12-02', amountPaise: 1000 });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /category/i);
  res = await post('/transactions/entries', { kind: 'gst_payment', date: '2026-12-02', amountPaise: 1000 });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /challan/i);
  res = await post('/transactions/entries', { kind: 'expense', category: 'rent', date: '2099-01-01', amountPaise: 1000 });
  assert.equal(res.status, 400);
  res = await post('/transactions/entries', { kind: 'expense', category: 'rent', date: '2026-02-30', amountPaise: 1000 });
  assert.equal(res.status, 400);
  res = await post('/transactions/entries', { kind: 'bank_correction', date: '2026-12-02', amountPaise: 1000, direction: 'in' });
  assert.equal(res.status, 400, 'a correction needs a reason');

  res = await post('/transactions/entries', { kind: 'expense', category: 'marketing', date: '2026-12-02', amountPaise: 25000, gstPaise: 4500 });
  assert.equal(res.status, 201);
  const id = res.body.data.entry.id;
  assert.equal(lineOf((await overview()).outward, 'expenses').totalPaise, 29500);

  res = await post(`/transactions/entries/${id}/void`, { reason: '' });
  assert.equal(res.status, 400);
  res = await post(`/transactions/entries/${id}/void`, { reason: 'Typed twice' });
  assert.equal(res.status, 200);
  assert.equal(lineOf((await overview()).outward, 'expenses').totalPaise, 0);
  res = await post(`/transactions/entries/${id}/void`, { reason: 'Again' });
  assert.equal(res.status, 409);

  res = await srv.get('/api/admin/transactions/entries?includeVoided=true', admin);
  assert.equal(res.body.data.entries.length, 1);
  assert.equal(res.body.data.entries[0].voided, true);
  assert.equal(res.body.data.entries[0].createdBy, 'Admin');
  res = await srv.get('/api/admin/transactions/entries', admin);
  assert.equal(res.body.data.entries.length, 0);
});

test('penalty categories and QR stands on the restaurant ledger', async () => {
  const rid = String(seed.restaurant._id);
  let res = await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'penalty', category: 'nonsense', amountPaise: 100, direction: 'debit', note: 'xxx' });
  assert.equal(res.status, 400);
  res = await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'qr_stand', quantity: 0, note: 'none' });
  assert.equal(res.status, 400);
  // The server prices a QR stand; an amount sent with it is ignored and it is always a debit.
  res = await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'qr_stand', quantity: 2, amountPaise: 1, direction: 'credit', note: 'Two stands' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const entry = await RestaurantLedgerEntry.findById(res.body.data.entry._id).lean();
  assert.equal(entry.amountPaise, 59000);
  assert.equal(entry.direction, 'debit');
  assert.equal(entry.breakdown.quantity, 2);
  res = await post('/finance/settlements/adjustments', { restaurantId: rid, kind: 'penalty', category: 'wrong_or_missing_item', amountPaise: 2000, direction: 'debit', note: 'Missing raita' });
  const pen = await RestaurantLedgerEntry.findById(res.body.data.entry._id).lean();
  assert.equal(pen.breakdown.categoryLabel, 'Wrong or missing item');
});

test('only the super admin adds entries or syncs; team members can read the overview', async () => {
  const role = await AdminRole.create({ name: 'Accounts', sections: [{ key: 'transactions', access: 'full' }] }).catch(() => null);
  const member = await User.create({ name: 'Team', email: 'team@test.local', role: 'admin_member', adminRoleId: role?._id, isActive: true });
  const team = { authorization: `Bearer ${generateTokens(member._id, 'admin_member').accessToken}` };
  const res = await post('/transactions/entries', { kind: 'expense', category: 'rent', date: '2026-12-02', amountPaise: 1000 }, team);
  assert.equal(res.status, 403);
  const sync = await post('/transactions/razorpay-settlements/sync', {}, team);
  assert.equal(sync.status, 403);
});

const unix = (s) => Math.floor(ist(s).getTime() / 1000);
const fakeRazorpay = (calls = []) => ({
  payments: {
    all: async (q) => {
      calls.push(['payments', q]);
      return { items: [
        // A Yulo order (A) — matched, so not "other".
        { id: 'pay_A', amount: 43200, fee: 1019, tax: 155, amount_refunded: 0, status: 'captured', method: 'upi', created_at: unix('2026-12-02T10:00:00') },
        // Two trial payments with no Yulo record; one refunded in full.
        { id: 'pay_T1', amount: 100000, fee: 2360, tax: 360, amount_refunded: 0, status: 'captured', method: 'card', description: 'Test', created_at: unix('2026-12-03T09:00:00') },
        { id: 'pay_T2', amount: 50000, fee: 1180, tax: 180, amount_refunded: 50000, status: 'refunded', method: 'upi', created_at: unix('2026-12-03T10:00:00') },
        // Never captured — not money.
        { id: 'pay_F', amount: 99900, fee: 0, tax: 0, amount_refunded: 0, status: 'failed', created_at: unix('2026-12-03T11:00:00') },
      ] };
    },
  },
  settlements: {
    all: async (q) => {
      calls.push(['settlements', q]);
      return { items: [
        { id: 'setl_A', amount: 120000, fees: 0, tax: 0, status: 'processed', utr: 'UTRA', created_at: unix('2026-12-06T09:00:00') },
        { id: 'setl_1', amount: 300000, fees: 0, tax: 0, status: 'processed', utr: 'UTR1', created_at: unix('2026-12-04T09:00:00') },
      ] };
    },
  },
});

test('sync from Razorpay: payments and settlements since the opening date, once however often it runs', async () => {
  await post('/transactions/entries', { kind: 'opening_balance', date: '2026-11-30', amountPaise: 0 });
  const calls = [];
  __setRazorpayForTests(fakeRazorpay(calls));
  try {
    for (let k = 0; k < 2; k += 1) {
      const res = await post('/transactions/razorpay-settlements/sync', {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.data.payments, res.body.data.settlements], [4, 2]);
    }
    assert.equal(await RazorpaySettlement.countDocuments(), 2);
    assert.equal(await RazorpayPayment.countDocuments(), 4);
    assert.equal(calls[0][1].from, unix('2024-01-01T00:00:00'), 'reads the whole account history');
    assert.equal(calls[0][1].count, 100);
  } finally {
    __setRazorpayForTests(undefined);
  }
});

test('trial payments: listed with an editable description, shown in Inward but kept out of the totals and Net', async () => {
  const base = await overview();
  __setRazorpayForTests(fakeRazorpay());
  try {
    await post('/transactions/razorpay-settlements/sync', {});
  } finally {
    __setRazorpayForTests(undefined);
  }
  const before = await overview();
  const other = lineOf(before.inward, 'other_razorpay');
  assert.equal(other.totalPaise, 150000);
  assert.equal(other.count, 2);
  assert.equal(other.counted, false);
  assert.match(other.note, /2 without a description/);
  assert.equal(before.inward.totalPaise, base.inward.totalPaise, 'Inward total unchanged by trial payments');
  assert.equal(before.netPaise, base.netPaise, 'Net unchanged by trial payments');

  let res = await srv.get('/api/admin/transactions/razorpay-payments', admin);
  assert.deepEqual(res.body.data.payments.map((p) => p.paymentId).sort(), ['pay_T1', 'pay_T2']);
  res = await srv.request('PATCH', '/api/admin/transactions/razorpay-payments/pay_T1', { body: { description: 'Trial payment' }, headers: admin });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.payment.description, 'Trial payment');
  // A re-sync keeps the super admin's description.
  __setRazorpayForTests(fakeRazorpay());
  try {
    await post('/transactions/razorpay-settlements/sync', {});
  } finally {
    __setRazorpayForTests(undefined);
  }
  assert.equal((await RazorpayPayment.findOne({ paymentId: 'pay_T1' }).lean()).description, 'Trial payment');
  assert.match(lineOf((await overview()).inward, 'other_razorpay').note, /1 without a description/);

  // Held at Razorpay now comes from Razorpay's own figures: 1,932 + 500 + 1,000 captured − fees
  // 45.59 − refund 500 − settled 4,200 → below zero, so it shows ₹0 and asks for another sync.
  const held = lineOf((await overview()).cashInHand, 'razorpay_held');
  assert.equal(held.totalPaise, 0);
  assert.match(held.note, /settled more than/);
});

test('Held at Razorpay = Razorpay payments − fees − refunds − settled', async () => {
  await RazorpaySettlement.deleteMany({});
  __setRazorpayForTests({ ...fakeRazorpay(), settlements: { all: async () => ({ items: [{ id: 'setl_X', amount: 100000, created_at: unix('2026-12-04T09:00:00') }] }) } });
  try {
    await post('/transactions/razorpay-settlements/sync', {});
  } finally {
    __setRazorpayForTests(undefined);
  }
  const held = lineOf((await overview()).cashInHand, 'razorpay_held');
  assert.equal(held.totalPaise, 43200 + 100000 + 50000 - (1019 + 2360 + 1180) - 50000 - 100000);
  assert.match(held.note, /Razorpay's own figures/);
});

test('bank accounts: the first is primary; money counts on the account primary that day', async () => {
  let res = await post('/transactions/bank-accounts', { bankName: 'HDFC Bank', accountNumber: '50100012345678', ifsc: 'hdfc0001234', holderName: 'Yulo Stores Pvt Ltd', label: 'HDFC current' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const hdfc = res.body.data.account;
  assert.equal(hdfc.isPrimary, true);
  assert.equal(hdfc.ifsc, 'HDFC0001234');
  res = await post('/transactions/bank-accounts', { bankName: 'HDFC Bank', accountNumber: '50100012345678', ifsc: 'HDFC0001234', holderName: 'Yulo' });
  assert.equal(res.status, 409);
  res = await post('/transactions/bank-accounts', { bankName: 'ICICI', accountNumber: '12', ifsc: 'ICIC0000001', holderName: 'Yulo' });
  assert.equal(res.status, 400);
  res = await post('/transactions/bank-accounts', { bankName: 'ICICI Bank', accountNumber: '000405001234', ifsc: 'ICIC0000004', holderName: 'Yulo Stores Pvt Ltd' });
  const icici = res.body.data.account;
  assert.equal(icici.isPrimary, false);

  // Before the switch: opening ₹0 and ₹1,000 received → HDFC.
  await post('/transactions/entries', { kind: 'opening_balance', date: '2026-11-30', amountPaise: 0 });
  await post('/transactions/entries', { kind: 'money_received', category: 'owner_investment', date: '2026-12-01', amountPaise: 100000 });
  res = await post(`/transactions/bank-accounts/${icici.id}/primary`, {});
  assert.equal(res.status, 200);
  // After the switch (dated today): ₹500 received → ICICI; an entry can also name its account.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + 60_000));
  await post('/transactions/entries', { kind: 'money_received', category: 'other', date: today, amountPaise: 50000 });
  await post('/transactions/entries', { kind: 'expense', category: 'rent', date: today, amountPaise: 20000, accountId: hdfc.id });

  const d = await overview();
  const bal = Object.fromEntries(d.cashInHand.accounts.map((a) => [a.ifsc, a.balancePaise]));
  // Old money stays on HDFC; settlement (₹3,000, 4 Dec) and the rider fee (UPI, 1 Dec) were before the switch too.
  assert.equal(bal.ICIC0000004 + bal.HDFC0001234, lineOf(d.cashInHand, 'bank').totalPaise);
  assert.equal(bal.ICIC0000004, 50000 - 0);
  assert.ok(d.cashInHand.accounts.find((a) => a.ifsc === 'ICIC0000004').isPrimary);
  assert.match(d.cashInHand.accounts[0].accountNumber, /^•••• /, 'numbers are masked in the summary');

  // Team accounts can't add or switch accounts.
  const role = await AdminRole.create({ name: 'Accounts2', sections: [{ key: 'transactions', access: 'full' }] }).catch(() => null);
  const member = await User.create({ name: 'Team2', email: 'team2@test.local', role: 'admin_member', adminRoleId: role?._id, isActive: true });
  const team = { authorization: `Bearer ${generateTokens(member._id, 'admin_member').accessToken}` };
  assert.equal((await post(`/transactions/bank-accounts/${hdfc.id}/primary`, {}, team)).status, 403);
  assert.equal((await srv.request('PATCH', '/api/admin/transactions/razorpay-payments/pay_T1', { body: { description: 'x' }, headers: team })).status, 403);
});
