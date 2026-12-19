// Meta Conversions API on the coupon partner ("Select your business") form fee. Same setup as partnerApplications.test.js.
// with a ₹100 form fee (verify, webhook, refused payments), and the super admin's list, detail,
// status, notes, CSV and the Transactions ledger. Fake Razorpay, in-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import {
  useFakeGatewayEnv,
  createFakeRazorpay,
  checkoutSignature,
  webhookSignature,
  paymentCapturedEvent,
} from '../test-utils/paymentFixtures.mjs';

useFakeGatewayEnv();

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { __setRazorpayForTests } = await import('../services/razorpayClient.js');
const { __setClockForTests } = await import('../utils/clock.js');
const auth = await import('../services/auth.service.js');
const { applyLimiter, applyLimiterKey } = await import('../routes/careers.routes.js');
const { default: PartnerApplication } = await import('../models/PartnerApplication.js');
const { default: StrayPayment } = await import('../models/StrayPayment.js');
const { default: WebhookEvent } = await import('../models/WebhookEvent.js');
const { default: User } = await import('../models/User.js');
const { default: AdminRole } = await import('../models/AdminRole.js');

let mongo;
let srv;
let fake;
let adminHeaders;

const NOW = new Date('2026-11-28T04:30:00.000Z');

before(async () => {
  mongo = await startMemoryMongo();
  await Promise.all([PartnerApplication.init(), StrayPayment.init(), WebhookEvent.init()]);
  srv = await startTestServer();
});
after(async () => {
  __setRazorpayForTests(undefined);
  __setClockForTests(null);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) await applyLimiter.resetKey(applyLimiterKey(ip));
  __setClockForTests(() => NOW);
  fake = createFakeRazorpay();
  __setRazorpayForTests(fake);
  const admin = await User.create({ name: 'Root', email: 'admin@test.local', role: 'admin' });
  adminHeaders = { authorization: `Bearer ${auth.generateTokens(admin._id, 'admin').accessToken}` };
});

const VALID = {
  businessName: 'Glow Unisex Salon',
  category: 'salon',
  address: '12 MG Road, Vijay Nagar',
  city: 'Indore',
  state: 'Madhya Pradesh',
  hasGst: true,
  gstNumber: '23ABCDE1234F1Z5',
  employees: 6,
  ownerName: 'Ravi Sharma',
  phone: '+91 98765 43210',
  questions: 'How do customers find our coupons?',
};

const careers = (method, path, body, token) =>
  srv.request(method, `/api/careers${path}`, { body, headers: token ? { 'x-application-token': token } : {} });
const apply = (fields = {}) => careers('POST', '/partner-applications', { ...VALID, ...fields });
const admin$ = (method, path, body, headers = adminHeaders) => srv.request(method, `/api/admin/partner-applications${path}`, { body, headers });

let paySeq = 0;
const payFor = (orderId, over = {}) => fake.addPayment({ id: `pay_biz_${++paySeq}`, order_id: orderId, amount: 10_000, status: 'captured', ...over });
const verifyBody = (p) => ({ razorpay_order_id: p.order_id, razorpay_payment_id: p.id, razorpay_signature: checkoutSignature(p.order_id, p.id) });
const deliverWebhook = (payment) => {
  const raw = JSON.stringify(paymentCapturedEvent(payment, 'payment.captured'));
  return srv.request('POST', '/api/webhooks/razorpay', {
    raw,
    headers: { 'x-razorpay-signature': webhookSignature(raw), 'x-razorpay-event-id': `evt_${Math.random()}` },
  });
};

const submitted = async (fields = {}) => {
  const created = await apply(fields);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { application, accessToken, razorpayOrder } = created.body.data;
  const payment = payFor(razorpayOrder.id);
  const v = await careers('POST', `/partner-applications/${application.id}/verify`, verifyBody(payment), accessToken);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return { id: application.id, token: accessToken, payment };
};


const { __setMetaFetchForTests } = await import('../services/metaCapi.service.js');
const crypto = await import('node:crypto');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tick = () => new Promise((r) => setTimeout(r, 50));

let sent;
const metaOn = () => {
  process.env.META_PIXEL_ID = '1148520427771592';
  process.env.META_CAPI_ACCESS_TOKEN = 'test-token';
  sent = [];
  __setMetaFetchForTests(async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ events_received: 1 }) };
  });
};
const metaOff = () => {
  delete process.env.META_PIXEL_ID;
  delete process.env.META_CAPI_ACCESS_TOKEN;
  __setMetaFetchForTests(null);
};

test('paying the coupon partner fee sends one server-side Purchase to Meta, hashed, with the browser event id', async () => {
  metaOn();
  try {
    const created = await srv.request('POST', '/api/careers/partner-applications', {
      body: { ...VALID, meta: { fbp: 'fb.1.1700000000000.123', fbc: 'fb.1.1700000000000.AbCd' } },
      headers: { 'user-agent': 'TestBrowser/1.0', referer: 'https://yulo-career.vercel.app/business' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { application, accessToken, razorpayOrder } = created.body.data;
    const saved = await PartnerApplication.findById(application.id).select('+adTracking').lean();
    assert.equal(saved.adTracking.fbp, 'fb.1.1700000000000.123');
    assert.equal(saved.adTracking.userAgent, 'TestBrowser/1.0');
    assert.equal(sent.length, 0, 'nothing before the fee is paid');

    const payment = payFor(razorpayOrder.id);
    await careers('POST', `/partner-applications/${application.id}/verify`, verifyBody(payment), accessToken);
    await deliverWebhook(payment); // the webhook for the same payment must not send a second event
    await tick();

    assert.equal(sent.length, 1);
    const { url, body } = sent[0];
    assert.match(url, /graph\.facebook\.com\/v\d+\.\d+\/1148520427771592\/events\?access_token=test-token/);
    const e = body.data[0];
    assert.equal(e.event_name, 'Purchase');
    assert.equal(e.event_id, `partner_fee_${application.id}`);
    assert.equal(e.action_source, 'website');
    assert.equal(e.event_source_url, 'https://yulo-career.vercel.app/business');
    assert.deepEqual(e.custom_data, { currency: 'INR', value: 100, content_name: 'Coupon partner application fee', content_category: 'Salon', order_id: 'YB-000001' });
    assert.deepEqual(e.user_data.ph, [sha('919876543210')]);
    assert.deepEqual(e.user_data.fn, [sha('ravi')]);
    assert.deepEqual(e.user_data.ln, [sha('sharma')]);
    assert.deepEqual(e.user_data.ct, [sha('indore')]);
    assert.deepEqual(e.user_data.st, [sha('madhyapradesh')]);
    assert.deepEqual(e.user_data.country, [sha('in')]);
    assert.equal(e.user_data.fbp, 'fb.1.1700000000000.123');
    assert.equal(e.user_data.fbc, 'fb.1.1700000000000.AbCd');
    assert.equal(e.user_data.client_user_agent, 'TestBrowser/1.0');
    assert.ok(e.user_data.client_ip_address);
    assert.ok(!JSON.stringify(body).includes('9876543210'), 'the phone number is never sent in plain text');
  } finally {
    metaOff();
  }
});

test('Meta down or not configured: the payment still goes through', async () => {
  // Not configured: nothing sent.
  sent = [];
  let calls = 0;
  __setMetaFetchForTests(async () => {
    calls += 1;
    throw new Error('should not be called');
  });
  let r = await submitted();
  await tick();
  assert.equal(calls, 0);
  assert.equal((await PartnerApplication.findById(r.id).lean()).status, 'new');

  // Configured but Meta errors: logged, payment unaffected.
  process.env.META_PIXEL_ID = '1';
  process.env.META_CAPI_ACCESS_TOKEN = 't';
  __setMetaFetchForTests(async () => {
    calls += 1;
    throw new Error('network down');
  });
  try {
    r = await submitted({ phone: '9123456780' });
    await tick();
    assert.equal(calls, 1);
    assert.equal((await PartnerApplication.findById(r.id).lean()).status, 'new');
  } finally {
    metaOff();
  }
});

test('an unknown field next to meta is still refused', async () => {
  const res = await careers('POST', '/partner-applications', { ...VALID, meta: { fbp: 'x', other: 'y' } });
  assert.equal(res.status, 400);
});
