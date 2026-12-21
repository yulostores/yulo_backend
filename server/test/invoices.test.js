// Tax invoices: one for every paid sale (seller plan online/offline, SMS credits, both careers-portal
// form fees — GST inside the ₹100), manual invoices by the super admin (QR stand at 5 %, platform
// fee, IGST for another state), editing (number kept, history), cancelling, the Excel tax report,
// the seller's and restaurant's own invoice pages, and role access. Fake Razorpay, in-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { fakeRedis } from '../test-utils/fakeRedis.mjs';
import { useFakeGatewayEnv, createFakeRazorpay, checkoutSignature } from '../test-utils/paymentFixtures.mjs';

useFakeGatewayEnv();

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { makeCategory, makeCompleteSeller } = await import('../test-utils/sellerFixtures.mjs');
const { __setRazorpayForTests } = await import('../services/razorpayClient.js');
const otp = await import('../services/otp.service.js');
const auth = await import('../services/auth.service.js');
const invoices = await import('../services/invoice.service.js');
const { seedCouponData } = await import('../scripts/seedCouponData.js');
const { __resetCouponSettingsCache } = await import('../services/couponSettings.service.js');
const { sectionsAllow } = await import('../config/adminSections.js');
const { default: Invoice } = await import('../models/Invoice.js');
const { default: SellerSubscription } = await import('../models/SellerSubscription.js');
const { default: SmsCreditPurchase } = await import('../models/SmsCreditPurchase.js');
const { default: JobApplication } = await import('../models/JobApplication.js');
const { default: PartnerApplication } = await import('../models/PartnerApplication.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Seller } = await import('../models/Seller.js');
const { default: User } = await import('../models/User.js');

const redis = fakeRedis();
let mongo;
let srv;
let fake;
let category;
let adminHeaders;

before(async () => {
  mongo = await startMemoryMongo();
  await Promise.all([Invoice.init(), SellerSubscription.init(), SmsCreditPurchase.init(), Seller.init(), Restaurant.init()]);
  otp.__setOtpRedisForTests(redis);
  auth.__setAuthRedisForTests(redis);
  srv = await startTestServer();
});
after(async () => {
  __setRazorpayForTests(undefined);
  otp.__setOtpRedisForTests(undefined);
  auth.__setAuthRedisForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  redis.clear();
  __resetCouponSettingsCache();
  fake = createFakeRazorpay();
  __setRazorpayForTests(fake);
  await seedCouponData({ apply: true, log: () => {} });
  category = await makeCategory({ key: 'salon-inv', name: 'Salon' });
  const admin = await User.create({ name: 'Root', email: 'admin@test.local', role: 'admin' });
  adminHeaders = { authorization: `Bearer ${auth.generateTokens(admin._id, 'admin').accessToken}` };
  // Yulo is in Karnataka for these tests.
  await invoices.updateSettings({ supplier: { legalName: 'Yulo Stores Technologies Pvt. Ltd.', gstin: '29ABCDE1234F1Z5', address: 'Bengaluru', state: 'Karnataka' } }, admin._id);
});

const admin$ = (method, path, body) => srv.request(method, `/api/admin/invoices${path}`, { body, headers: adminHeaders });
const seller = (over = {}) => makeCompleteSeller({ status: 'active', categoryId: category._id, ...over });

const buyPlanOnline = async (headers) => {
  const started = await srv.request('POST', '/api/seller/subscriptions', { body: { planKey: 'basic' }, headers });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const { subscription, razorpayOrder } = started.body.data;
  fake.addPayment({ id: 'pay_inv_1', order_id: razorpayOrder.id, amount: razorpayOrder.amount });
  const res = await srv.request('POST', `/api/seller/subscriptions/${subscription._id}/verify`, {
    body: { razorpay_order_id: razorpayOrder.id, razorpay_payment_id: 'pay_inv_1', razorpay_signature: checkoutSignature(razorpayOrder.id, 'pay_inv_1') },
    headers,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return subscription._id;
};

const makeRestaurant = async (over = {}) => {
  const owner = await User.create({ name: 'Owner', email: `o${Math.random()}@test.local`, role: 'restaurant_owner' });
  const restaurant = await Restaurant.create({
    ownerId: owner._id,
    name: 'Brew Cafe',
    category: 'Cafe',
    address: { street: '1 Park St', city: 'Kolkata', state: 'West Bengal', pincode: '700016' },
    location: { type: 'Point', coordinates: [88.35, 22.55] },
    approvalStatus: 'active',
    settings: { gstNumber: '19AAACB1234C1Z2', ownerName: 'Anita' },
    ...over,
  });
  return { restaurant, headers: { authorization: `Bearer ${auth.generateTokens(owner._id, 'restaurant_owner').accessToken}` } };
};

const paidJobApplication = (over = {}) =>
  JobApplication.collection.insertOne({
    applicationNumber: 'YJ-000001',
    fullName: 'Asha Verma',
    phone: '9876500001',
    city: 'Indore',
    payment: { amountPaise: 10_000, status: 'paid', razorpayPaymentId: 'pay_job_1', paidAt: new Date('2026-11-20T06:00:00Z') },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

test('a seller plan paid online gets a tax invoice at once: plan + handling fee taxable, CGST/SGST in the same state', async () => {
  const s = await seller();
  await Seller.updateOne({ _id: s.seller._id }, { $set: { 'address.state': 'karnataka', 'address.city': 'Bengaluru', gstNumber: '29AAAAA1111A1Z1' } });
  const subId = await buyPlanOnline(s.headers);
  const inv = await Invoice.findOne({ 'source.kind': 'seller_plan', 'source.id': subId }).lean();
  assert.ok(inv, 'issued by the payment hook');
  assert.match(inv.invoiceNumber, /^YS\/\d{4}\/00001$/);
  assert.equal(inv.buyer.kind, 'seller');
  assert.equal(inv.buyer.type, 'Salon');
  assert.equal(inv.buyer.state, 'Karnataka');
  assert.equal(inv.buyer.storeCode, `SELLER-${String(s.seller._id).slice(-4).toUpperCase()}`);
  // ₹5,000 + ₹175 handling = ₹5,175 taxable; 18 % = ₹931.50 → ₹6,106.50, as paid.
  assert.equal(inv.taxablePaise, 517_500);
  assert.equal(inv.cgstPaise + inv.sgstPaise, 93_150);
  assert.equal(inv.igstPaise, 0);
  assert.equal(inv.totalPaise, 610_650);
  assert.equal(inv.lines[0].hsnSac, '998399');

  // A repeated confirmation never issues a second one.
  await invoices.issueForSource('seller_plan', subId);
  assert.equal(await Invoice.countDocuments({ 'source.id': subId }), 1);
});

test('SMS credits paid offline get an invoice; IGST when the seller is in another state', async () => {
  const s = await seller();
  await Seller.updateOne({ _id: s.seller._id }, { $set: { 'address.state': 'Maharashtra' } });
  const res = await srv.request('POST', `/api/admin/sellers/${s.seller._id}/sms-credits/manual`, {
    body: { credits: 100, amountRupees: 354, mode: 'upi', reference: 'UPI-77', receivedOn: new Date().toISOString() },
    headers: adminHeaders,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inv = await Invoice.findOne({ 'source.kind': 'sms_credits' }).lean();
  assert.equal(inv.intraState, false);
  assert.equal(inv.igstPaise, 5_400);
  assert.equal(inv.cgstPaise, 0);
  assert.equal(inv.totalPaise, 35_400);
  assert.equal(inv.payment.reference, 'UPI-77');
});

test('the ₹100 careers forms: GST is inside the fee (₹84.75 + ₹15.25), issued for applications paid before invoices existed', async () => {
  const { insertedId } = await paidJobApplication({ payment: { amountPaise: 10_000, status: 'paid', razorpayPaymentId: 'pay_job_1', paidAt: new Date('2026-11-22T06:00:00Z') } });
  await PartnerApplication.collection.insertOne({
    applicationNumber: 'YB-000001',
    businessName: 'Glow Salon',
    category: 'salon',
    address: '12 MG Road',
    city: 'Indore',
    hasGst: false,
    employees: 3,
    ownerName: 'Ravi',
    phone: '9876500002',
    payment: { amountPaise: 10_000, status: 'paid', paidAt: new Date('2026-11-21T06:00:00Z') },
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  // An unpaid one gets nothing.
  await JobApplication.collection.insertOne({ fullName: 'X', phone: '9', city: 'Y', payment: { amountPaise: 10_000, status: 'pending' } });

  const list = (await admin$('GET', '')).body.data;
  assert.equal(list.total, 2);
  const job = list.invoices.find((i) => i.source.kind === 'job_application');
  assert.equal(job.source.id, String(insertedId));
  assert.equal(job.lines[0].name, 'Paid Application Form');
  assert.equal(job.taxablePaise, 8_475);
  assert.equal(job.cgstPaise + job.sgstPaise, 1_525);
  assert.equal(job.totalPaise, 10_000);
  assert.equal(job.buyer.type, 'Job applicant');
  const biz = list.invoices.find((i) => i.source.kind === 'partner_application');
  assert.equal(biz.lines[0].name, 'Paid Interest Form');
  assert.equal(biz.buyer.businessName, 'Glow Salon');
  assert.equal(biz.buyer.type, 'Salon');
  assert.equal(biz.totalPaise, 10_000);
  // Numbers run in the financial year (Nov 2026 → 2026-27), in the order the fees were paid:
  // the business form (21 Nov) before the job form (22 Nov), whatever kind is backfilled first.
  assert.equal(biz.invoiceNumber, 'YS/2627/00001');
  assert.equal(job.invoiceNumber, 'YS/2627/00002');
});

test('restaurant invoices are billed to the registered business name, not the brand', async () => {
  const { restaurant } = await makeRestaurant({
    name: 'KFC Park Street',
    settings: { gstNumber: '19AAACB1234C1Z2', ownerName: 'Anita', gstLegalName: 'AR Trading' },
  });
  const buyer = (await admin$('GET', `/buyers/restaurant/${restaurant._id}`)).body.data.buyer;
  assert.equal(buyer.businessName, 'AR Trading');
  assert.equal(buyer.gstin, '19AAACB1234C1Z2');
  // The super admin finds the store by either name, and the list shows both.
  for (const q of ['KFC', 'AR Trad']) {
    const found = (await admin$('GET', `/buyers?q=${encodeURIComponent(q)}&kind=restaurant`)).body.data.buyers;
    assert.deepEqual(found.map((b) => b.name), ['KFC Park Street (AR Trading)'], q);
  }
  // No registered name on file: the store name, as before.
  const { restaurant: plain } = await makeRestaurant({ name: 'Brew Cafe Two' });
  assert.equal((await admin$('GET', `/buyers/restaurant/${plain._id}`)).body.data.buyer.businessName, 'Brew Cafe Two');
});

test('manual invoice for a restaurant: QR stands at 5 % with a discount + platform fee at 18 %, IGST out of state', async () => {
  const { restaurant } = await makeRestaurant();
  const buyer = (await admin$('GET', `/buyers/restaurant/${restaurant._id}`)).body.data.buyer;
  assert.equal(buyer.type, 'Cafe');
  assert.equal(buyer.state, 'West Bengal');
  assert.equal(buyer.storeCode, `STORE-${String(restaurant._id).slice(-4).toUpperCase()}`, 'as the store pages show it');

  const res = await admin$('POST', '', {
    buyer,
    lines: [
      { itemKey: 'qr_stand', quantity: 4, unitPricePaise: 25_000, discountPaise: 10_000, gstPercent: 5 },
      { itemKey: 'platform_fee', description: 'Standard plan — Dec 2026', quantity: 1, unitPricePaise: 99_900, gstPercent: 18 },
    ],
    payment: { status: 'paid', method: 'UPI', reference: 'UPI-REF-1' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inv = res.body.data.invoice;
  assert.equal(inv.intraState, false);
  // QR: 4 × ₹250 − ₹100 = ₹900 taxable, 5 % = ₹45. Platform: ₹999, 18 % = ₹179.82.
  assert.deepEqual(inv.lines.map((l) => [l.taxablePaise, l.igstPaise, l.totalPaise, l.unit, l.hsnSac]), [
    [90_000, 4_500, 94_500, 'Nos', '3926'],
    [99_900, 17_982, 117_882, 'Plan', '998599'],
  ]);
  assert.equal(inv.totalPaise, 212_382);
  assert.equal(inv.source.kind, 'manual');

  // A rate the item doesn't allow is refused.
  const bad = await admin$('POST', '', { buyer, lines: [{ itemKey: 'platform_fee', quantity: 1, unitPricePaise: 100, gstPercent: 5 }] });
  assert.equal(bad.status, 400);
  // A buyer with no name is refused.
  assert.equal((await admin$('POST', '', { buyer: { kind: 'other' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 100, gstPercent: 0 }] })).status, 400);
});

test('editing keeps the number, re-prices, records the edit; the date stays in its financial year; cancel', async () => {
  const { restaurant } = await makeRestaurant({ address: { city: 'Mysuru', state: 'Karnataka' } });
  const buyer = (await admin$('GET', `/buyers/restaurant/${restaurant._id}`)).body.data.buyer;
  const created = (await admin$('POST', '', { buyer, issuedAt: '2026-11-25T10:00:00Z', lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 50_000, gstPercent: 18 }] })).body.data.invoice;
  assert.equal(created.intraState, true);
  assert.equal(created.cgstPaise, 4_500);

  const edited = await admin$('PATCH', `/${created._id}`, {
    buyer: { ...buyer, state: 'Tamil Nadu', gstin: '' },
    lines: [{ itemKey: 'qr_stand', quantity: 2, unitPricePaise: 50_000, gstPercent: 5 }],
    editNote: 'Two stands, not one',
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const inv = edited.body.data.invoice;
  assert.equal(inv.invoiceNumber, created.invoiceNumber);
  assert.equal(inv.intraState, false);
  assert.equal(inv.igstPaise, 5_000);
  assert.equal(inv.totalPaise, 105_000);
  assert.equal(inv.edits.length, 1);
  assert.deepEqual(inv.edits[0].fields.sort(), ['buyer', 'lines']);
  assert.equal(inv.edits[0].note, 'Two stands, not one');

  assert.equal((await admin$('PATCH', `/${created._id}`, { issuedAt: '2027-05-01T10:00:00Z' })).status, 400, 'another financial year');

  assert.equal((await admin$('POST', `/${created._id}/cancel`, {})).status, 400, 'needs a reason');
  const cancelled = (await admin$('POST', `/${created._id}/cancel`, { reason: 'Raised twice' })).body.data.invoice;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await admin$('PATCH', `/${created._id}`, { notes: 'x' })).status, 409);
});

test('list filters and totals; PDF; the Excel tax report has every column and lists cancelled invoices at 0', async () => {
  await paidJobApplication();
  const { restaurant } = await makeRestaurant();
  const buyer = (await admin$('GET', `/buyers/restaurant/${restaurant._id}`)).body.data.buyer;
  const qr = (await admin$('POST', '', { buyer, lines: [{ itemKey: 'qr_stand', quantity: 2, unitPricePaise: 20_000, gstPercent: 0 }] })).body.data.invoice;
  const gone = (await admin$('POST', '', { buyer, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 100, gstPercent: 0 }] })).body.data.invoice;
  await admin$('POST', `/${gone._id}/cancel`, { reason: 'Mistake' });

  const byItem = (await admin$('GET', '?item=qr_stand&status=issued')).body.data;
  assert.deepEqual(byItem.invoices.map((i) => i._id), [qr._id]);
  assert.equal((await admin$('GET', '?q=brew')).body.data.total, 2);
  assert.equal((await admin$('GET', '?buyerType=job%20applicant')).body.data.total, 1);
  const all = (await admin$('GET', '')).body.data;
  assert.equal(all.summary.count, 2, 'totals leave the cancelled one out');
  assert.equal(all.summary.totalPaise, 10_000 + 40_000);

  const pdf = await invoices.invoicePdf(qr._id);
  assert.match(pdf.text, /Tax Invoice/);
  assert.match(pdf.text, /QR Stand/);
  assert.match(pdf.text, /19AAACB1234C1Z2/);
  assert.equal((await fetch(`${srv.base}/api/admin/invoices/${qr._id}/pdf`, { headers: adminHeaders })).headers.get('content-type'), 'application/pdf');

  const res = await fetch(`${srv.base}/api/admin/invoices/tax-report.xlsx`, { headers: adminHeaders });
  assert.equal(res.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const ws = wb.getWorksheet('Tax report');
  assert.deepEqual(ws.getRow(1).values.slice(1), [
    'Date & Time', 'Buyer Type', 'Buyer State', 'Buyer City', 'Business Name', 'Buyer GST No.', 'Store Code', 'Invoice Number', 'Status',
    'Item Name', 'HSN / SAC Code', 'Quantity', 'Unit', 'Taxable Amount', 'Discount', 'GST Rate %', 'CGST', 'SGST', 'IGST', 'Net Payable Amount',
  ]);
  assert.equal(ws.rowCount, 5, 'header + 3 invoices (one cancelled) + total');
  assert.equal(ws.getRow(2).values[9], 'Paid', 'the job application fee');
  const qrRow = ws.getRow(3).values.slice(1);
  assert.deepEqual(qrRow.slice(1, 14), ['Cafe', 'West Bengal', 'Kolkata', 'Brew Cafe', '19AAACB1234C1Z2', buyer.storeCode, qr.invoiceNumber, 'Paid', 'QR Stand', '3926', 2, 'Nos', 400]);
  const goneRow = ws.getRow(4).values.slice(1);
  assert.equal(goneRow[7], gone.invoiceNumber);
  assert.equal(goneRow[8], 'Cancelled');
  assert.deepEqual([goneRow[13], goneRow[14], goneRow[16], goneRow[17], goneRow[18], goneRow[19]], [0, 0, 0, 0, 0, 0], 'every amount of a cancelled invoice is 0');
  assert.equal(ws.getRow(5).values[1], 'Total');
  assert.equal(ws.getRow(5).values[20], 500, '₹100 + ₹400; the cancelled one adds nothing');

  // Same filters as the list: Cancelled only → just that row; an unpaid manual invoice says Unpaid.
  const only = new ExcelJS.Workbook();
  await only.xlsx.load(Buffer.from(await (await fetch(`${srv.base}/api/admin/invoices/tax-report.xlsx?status=cancelled`, { headers: adminHeaders })).arrayBuffer()));
  const onlyWs = only.getWorksheet('Tax report');
  assert.equal(onlyWs.rowCount, 3, 'header + the cancelled invoice + total');
  assert.equal(onlyWs.getRow(2).values[9], 'Cancelled');
  const unpaid = (await admin$('POST', '', { buyer, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 5_000, gstPercent: 0 }], payment: { status: 'unpaid' } })).body.data.invoice;
  const third = new ExcelJS.Workbook();
  await third.xlsx.load(Buffer.from(await (await fetch(`${srv.base}/api/admin/invoices/tax-report.xlsx?status=issued`, { headers: adminHeaders })).arrayBuffer()));
  const unpaidRow = third.getWorksheet('Tax report').getRows(2, 3).find((r) => r.values[8] === unpaid.invoiceNumber);
  assert.equal(unpaidRow.values[9], 'Unpaid');
});

test('settings: supplier, prefix and item HSN/rate edits apply to new invoices only', async () => {
  const before = (await admin$('POST', '', { buyer: { kind: 'other', businessName: 'Walk-in' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 10_000, gstPercent: 18 }] })).body.data.invoice;
  const meta = (await admin$('GET', '/meta')).body.data;
  const items = meta.settings.items.map(({ key, name, hsnSac, unit, gstPercent }) => ({ key, name, hsnSac, unit, gstPercent }));
  items.find((i) => i.key === 'qr_stand').hsnSac = '4911';
  const saved = await admin$('PUT', '/settings', { prefix: 'yl', items });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await admin$('PUT', '/settings', { supplier: { legalName: 'Yulo', gstin: 'BAD' } })).status, 400);
  const after = (await admin$('POST', '', { buyer: { kind: 'other', businessName: 'Walk-in' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 10_000, gstPercent: 18 }] })).body.data.invoice;
  assert.match(after.invoiceNumber, /^YL\//);
  assert.equal(after.lines[0].hsnSac, '4911');
  assert.equal((await admin$('GET', `/${before._id}`)).body.data.invoice.lines[0].hsnSac, '3926', 'issued invoices unchanged');
});

test('a seller sees only its own invoices (owner only); a restaurant owner sees only its restaurant’s', async () => {
  const a = await seller();
  const b = await seller({ phone: '9000000088' });
  await buyPlanOnline(a.headers);
  const mine = await srv.request('GET', '/api/seller/invoices', { headers: a.headers });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.data.total, 1);
  assert.equal(mine.body.data.invoices[0].edits, undefined, 'no edit history for buyers');
  const id = mine.body.data.invoices[0]._id;
  assert.equal((await srv.request('GET', '/api/seller/invoices', { headers: b.headers })).body.data.total, 0);
  assert.equal((await srv.request('GET', `/api/seller/invoices/${id}`, { headers: b.headers })).status, 404);
  const pdf = await fetch(`${srv.base}/api/seller/invoices/${id}/pdf`, { headers: a.headers });
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');

  const r1 = await makeRestaurant();
  const r2 = await makeRestaurant({ name: 'Other' });
  const buyer = (await admin$('GET', `/buyers/restaurant/${r1.restaurant._id}`)).body.data.buyer;
  const inv = (await admin$('POST', '', { buyer, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 30_000, gstPercent: 18 }] })).body.data.invoice;
  const own = await srv.request('GET', `/api/owner/${r1.restaurant._id}/invoices`, { headers: r1.headers });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(own.body.data.invoices.map((i) => i._id), [inv._id]);
  assert.equal((await srv.request('GET', `/api/owner/${r2.restaurant._id}/invoices`, { headers: r2.headers })).body.data.total, 0);
  assert.equal((await srv.request('GET', `/api/owner/${r2.restaurant._id}/invoices/${inv._id}`, { headers: r2.headers })).status, 404);
  assert.equal((await srv.request('GET', `/api/owner/${r1.restaurant._id}/invoices`, { headers: r2.headers })).status, 403, 'another owner’s restaurant');
});

test('team accounts: only the Invoices section opens /invoices', () => {
  assert.equal(sectionsAllow(['invoices'], 'POST', '/invoices'), true);
  assert.equal(sectionsAllow(['invoices'], 'GET', '/invoices/tax-report.xlsx'), true);
  assert.equal(sectionsAllow(['bills'], 'GET', '/invoices'), false);
});

test('financial year and pricing helpers', () => {
  assert.equal(invoices.financialYearOf('2026-03-31T18:00:00Z'), '2526', '31 Mar 23:30 IST');
  assert.equal(invoices.financialYearOf('2026-03-31T18:31:00Z'), '2627', '1 Apr 00:01 IST');
  const incl = invoices.priceLine({ quantity: 1, unitPricePaise: 10_000, gstPercent: 18, priceIncludesGst: true }, true);
  assert.deepEqual([incl.taxablePaise, incl.cgstPaise, incl.sgstPaise, incl.totalPaise], [8_475, 762, 763, 10_000]);
  const zero = invoices.priceLine({ quantity: 3, unitPricePaise: 5_000, gstPercent: 0, discountPaise: 99_999 }, false);
  assert.deepEqual([zero.discountPaise, zero.taxablePaise, zero.totalPaise], [15_000, 0, 0], 'a discount never goes below zero');
});

// ── Regressions found in review ──────────────────────────────────────────────

const manual = (body) => admin$('POST', '', { buyer: { kind: 'other', businessName: 'Walk-in' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 10_000, gstPercent: 18 }], ...body });

test('an edit changes only what it sends: notes and an unpaid status survive; an unchanged save adds no history', async () => {
  const created = (await manual({ notes: 'Deliver by Friday', payment: { status: 'unpaid' } })).body.data.invoice;
  assert.equal(created.payment.status, 'unpaid');

  const a = (await admin$('PATCH', `/${created._id}`, { payment: { method: 'UPI' } })).body.data.invoice;
  assert.equal(a.payment.status, 'unpaid', 'sending only the method keeps it unpaid');
  assert.equal(a.payment.method, 'UPI');
  assert.equal(a.notes, 'Deliver by Friday', 'notes not sent → kept');

  // The form sends everything back unchanged (strings for ids, blanks as null): no history entry.
  const same = (await admin$('PATCH', `/${created._id}`, {
    buyer: { ...a.buyer, refId: null, gstin: '', email: null },
    lines: a.lines.map(({ itemKey, name, description, hsnSac, quantity, unit, unitPricePaise, discountPaise, gstPercent, priceIncludesGst }) => ({ itemKey, name, description, hsnSac, quantity, unit, unitPricePaise, discountPaise, gstPercent, priceIncludesGst })),
    notes: 'Deliver by Friday',
  })).body.data.invoice;
  assert.deepEqual(same.edits.map((e) => e.fields), [['payment']], 'only the real change is in the history');
});

test('a sale confirmed several times at once gets one invoice and uses one number — no gaps', async () => {
  const { insertedId } = await paidJobApplication();
  await Promise.all(Array.from({ length: 6 }, () => invoices.issueForSource('job_application', insertedId)));
  const all = await Invoice.find().lean();
  assert.equal(all.length, 1);
  assert.equal(all[0].invoiceNumber, 'YS/2627/00001');
  const next = (await manual({})).body.data.invoice;
  assert.equal(next.invoiceNumber, 'YS/2627/00002', 'the next number follows straight on');
});

test('an invoice saved but never numbered (server stopped in between) is numbered by the next backfill, and hidden until then', async () => {
  const stuck = await Invoice.create({
    invoiceNumber: null, financialYear: '2627', issuedAt: new Date('2026-11-20T06:00:00Z'), source: { kind: 'manual' },
    buyer: { kind: 'other', businessName: 'Stuck' }, intraState: true,
    lines: [{ itemKey: 'qr_stand', name: 'QR Stand', quantity: 1, unitPricePaise: 100, taxablePaise: 100, gstPercent: 0, totalPaise: 100 }],
    subtotalPaise: 100, taxablePaise: 100, totalPaise: 100,
  });
  assert.equal((await admin$('GET', `/${stuck._id}`)).status, 404, 'not shown without a number');
  await Invoice.collection.updateOne({ _id: stuck._id }, { $set: { createdAt: new Date(Date.now() - 120_000) } });
  const list = (await admin$('GET', '')).body.data;
  assert.deepEqual(list.invoices.map((i) => i.invoiceNumber), ['YS/2627/00001']);
});

test('an offline plan payment of a different amount: the invoice is for the money received', async () => {
  const s = await seller();
  const res = await srv.request('POST', `/api/admin/sellers/${s.seller._id}/subscriptions/manual`, {
    body: { planKey: 'basic', amountRupees: 5000, mode: 'neft', reference: 'UTR-DISC', receivedOn: new Date().toISOString(), overrideReason: 'Launch discount agreed' },
    headers: adminHeaders,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inv = await Invoice.findOne({ 'source.kind': 'seller_plan' }).lean();
  assert.equal(inv.totalPaise, 500_000, 'not the ₹5,900 list price');
  assert.equal(inv.taxablePaise + inv.cgstPaise + inv.sgstPaise + inv.igstPaise, 500_000);
  assert.match(inv.lines[0].description, /amount received/);
});

test('a plan invoice sold at a rate the item list no longer offers stays editable; other rates are still refused', async () => {
  const s = await seller();
  await SellerSubscription.collection.insertOne({
    sellerId: s.seller._id, status: 'active', activatedAt: new Date('2026-11-10T06:00:00Z'),
    planSnapshot: { planId: s.seller._id, key: 'basic', name: 'Basic', basePricePaise: 500_000, handlingFeePaise: 0, gstPercent: 5, gstPaise: 25_000, totalPaise: 525_000, couponAllocation: 250, complimentaryCount: 0 },
    payment: { method: 'manual', amountPaise: 525_000 },
  });
  const inv = (await admin$('GET', '')).body.data.invoices[0];
  assert.equal(inv.lines[0].gstPercent, 5);
  const line = { ...inv.lines[0] };
  const ok = await admin$('PATCH', `/${inv._id}`, { lines: [{ itemKey: line.itemKey, quantity: 1, unitPricePaise: line.unitPricePaise, gstPercent: 5, description: 'Basic plan (corrected)' }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await admin$('PATCH', `/${inv._id}`, { lines: [{ itemKey: line.itemKey, quantity: 1, unitPricePaise: 100, gstPercent: 12 }] })).status, 400);
});

test('a buyer linked to a seller / restaurant that does not exist is refused', async () => {
  const res = await admin$('POST', '', { buyer: { kind: 'restaurant', refId: '0123456789abcdef01234567', businessName: 'Ghost' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 100, gstPercent: 0 }] });
  assert.equal(res.status, 400);
});

test('totals with the Cancelled filter are zero (cancelled invoices never count)', async () => {
  const a = (await manual({})).body.data.invoice;
  await admin$('POST', `/${a._id}/cancel`, { reason: 'Mistake' });
  const s = (await admin$('GET', '?status=cancelled')).body.data;
  assert.equal(s.total, 1);
  assert.equal(s.summary.count, 0);
  assert.equal(s.summary.totalPaise, 0);
});

test('team accounts with the Invoices section can bill but cannot change the invoice settings', async () => {
  const role = await srv.request('POST', '/api/admin/team/roles', { body: { name: 'Accounts', sections: ['invoices'] }, headers: adminHeaders });
  assert.equal(role.status, 201, JSON.stringify(role.body));
  const member = await srv.request('POST', '/api/admin/team/members', { body: { name: 'Neha', phone: '9811100009', pin: '482913', employeeId: 'EMP0009', roleId: role.body.data.role._id }, headers: adminHeaders });
  assert.equal(member.status, 201, JSON.stringify(member.body));
  const login = await srv.request('POST', '/api/admin/auth/pin-login', { body: { phone: '9811100009', pin: '482913' } });
  const H = { authorization: `Bearer ${login.body.data.accessToken}` };
  const made = await srv.request('POST', '/api/admin/invoices', { body: { buyer: { kind: 'other', businessName: 'Walk-in' }, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 100, gstPercent: 0 }] }, headers: H });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await srv.request('PATCH', `/api/admin/invoices/${made.body.data.invoice._id}`, { body: { notes: 'x' }, headers: H })).status, 200);
  assert.equal((await srv.request('PUT', '/api/admin/invoices/settings', { body: { prefix: 'ZZ' }, headers: H })).status, 403);
  assert.equal((await srv.request('POST', '/api/admin/invoices/settings/apply-to-all', { headers: H })).status, 403);
  assert.equal((await srv.request('GET', '/api/admin/stores', { headers: H })).status, 403, 'nothing outside Invoices');
});

test("the applicant's state decides the tax: Jharkhand → IGST; no state on record → blank in the report, not Yulo's state", async () => {
  await paidJobApplication({ applicationNumber: 'YJ-000002', state: 'Jharkhand', city: 'Hazaribagh', payment: { amountPaise: 10_000, status: 'paid', paidAt: new Date('2026-11-21T06:00:00Z') } });
  await paidJobApplication({ applicationNumber: 'YJ-000003', phone: '9876500009', payment: { amountPaise: 10_000, status: 'paid', paidAt: new Date('2026-11-22T06:00:00Z') } }); // made before State was asked
  const { invoices: rows } = (await admin$('GET', '')).body.data;
  const jh = rows.find((i) => i.buyer.state === 'Jharkhand');
  assert.equal(jh.intraState, false);
  assert.deepEqual([jh.igstPaise, jh.cgstPaise, jh.totalPaise], [1_525, 0, 10_000]);
  const old = rows.find((i) => !i.buyer.state);
  assert.equal(old.intraState, true, "unknown state: Yulo's own (CGST + SGST)");

  const pdf = await invoices.invoicePdf(old._id);
  assert.match(pdf.text, /Karnataka \(buyer's state not on record\)/);
  const res = await fetch(`${srv.base}/api/admin/invoices/tax-report.xlsx`, { headers: adminHeaders });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const ws = wb.getWorksheet('Tax report');
  const states = [2, 3].map((r) => ws.getRow(r).values[3] ?? '');
  assert.deepEqual(states, ['Jharkhand', ''], 'Buyer State column');
});

test("Apply to all: Yulo's new details go onto every issued invoice, the tax is split again, amounts stay; super admin only", async () => {
  const { restaurant } = await makeRestaurant(); // West Bengal
  const buyer = (await admin$('GET', `/buyers/restaurant/${restaurant._id}`)).body.data.buyer;
  const before = (await admin$('POST', '', { buyer, lines: [{ itemKey: 'qr_stand', quantity: 1, unitPricePaise: 10_000, gstPercent: 18 }] })).body.data.invoice;
  assert.equal(before.intraState, false, 'Karnataka → West Bengal');

  // Yulo turns out to be registered in West Bengal.
  await admin$('PUT', '/settings', { supplier: { legalName: 'Yulo Stores Technologies Pvt. Ltd.', gstin: '19ABCDE1234F1Z5', address: 'Kolkata', state: 'West Bengal' } });
  const res = await admin$('POST', '/settings/apply-to-all');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, { updated: 1, total: 1 });
  const after = (await admin$('GET', `/${before._id}`)).body.data.invoice;
  assert.equal(after.invoiceNumber, before.invoiceNumber);
  assert.equal(after.supplier.gstin, '19ABCDE1234F1Z5');
  assert.equal(after.intraState, true);
  assert.deepEqual([after.cgstPaise + after.sgstPaise, after.igstPaise, after.totalPaise], [1_800, 0, before.totalPaise]);
  assert.deepEqual(after.edits.at(-1).fields, ['supplier']);
  // Run again: nothing left to change.
  assert.deepEqual((await admin$('POST', '/settings/apply-to-all')).body.data, { updated: 0, total: 1 });
});

test("a business applicant's GST number goes on its form-fee invoice, and its state comes from the GSTIN when none was given", async () => {
  await PartnerApplication.collection.insertOne({
    applicationNumber: 'YB-000009', businessName: 'Gst Salon', category: 'salon', address: '1 Road', city: 'Indore',
    hasGst: true, gstNumber: '23ABCDE1234F1Z5', employees: 2, ownerName: 'Ravi', phone: '9876500031',
    payment: { amountPaise: 10_000, status: 'paid', paidAt: new Date('2026-11-21T06:00:00Z') }, createdAt: new Date(), updatedAt: new Date(),
  });
  const inv = (await admin$('GET', '')).body.data.invoices[0];
  assert.equal(inv.buyer.gstin, '23ABCDE1234F1Z5');
  assert.equal(inv.buyer.state, 'Madhya Pradesh');
  assert.equal(inv.intraState, false);
});
