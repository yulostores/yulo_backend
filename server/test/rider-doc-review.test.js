// Rider documents and the food safety fee (client decisions 2026-12-10, 2026-12-16): approval
// needs the rider's required documents verified (default Aadhaar + selfie; an admin can make any
// document required or optional per rider); a rejected required document gives an
// approved rider 3 working days, then takes them offline until they re-upload; the admin's
// "Documents to check" queue; the ₹1,000 fee paid online (page verify, webhook, status check) or
// recorded by an admin, and unpaid riders kept offline. Fake Razorpay, in-memory MongoDB.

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
const { generateTokens, generatePartnerTokens } = await import('../services/auth.service.js');
const { __setRazorpayForTests } = await import('../services/razorpayClient.js');
const { __setRiderFeeRequiredForTests } = await import('../config/partnerDocuments.config.js');
const { default: User } = await import('../models/User.js');
const { default: DeliveryPartner } = await import('../models/DeliveryPartner.js');
const { default: PartnerNotification } = await import('../models/PartnerNotification.js');
const { default: AdminActivityLog } = await import('../models/AdminActivityLog.js');
const { default: StrayPayment } = await import('../models/StrayPayment.js');
const docs = await import('../services/partnerDocuments.service.js');
const { runPartnerDocumentTick } = await import('../jobs/partnerDocumentScheduler.js');

const TYPES = ['aadhar_card', 'driving_license', 'vehicle_rc', 'insurance_document', 'profile_photo'];

let mongo;
let srv;
let admin;
let fake;

before(async () => {
  mongo = await startMemoryMongo();
  await StrayPayment.init();
  srv = await startTestServer();
});
after(async () => {
  __setRazorpayForTests(undefined);
  __setRiderFeeRequiredForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  fake = createFakeRazorpay();
  __setRazorpayForTests(fake);
  __setRiderFeeRequiredForTests(false);
  admin = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
});

const asAdmin = () => ({ authorization: `Bearer ${generateTokens(admin._id, 'admin').accessToken}` });
const asRider = (p) => ({ authorization: `Bearer ${generatePartnerTokens(p._id).accessToken}` });
const allDocs = (status = 'verified', overrides = {}) =>
  TYPES.map((type) => ({ type, url: `https://x/${type}.jpg`, status: overrides[type] ?? status }));
let phoneSeq = 0;
const rider = (extra = {}) => {
  phoneSeq += 1;
  return DeliveryPartner.create({ phone: `90000${String(phoneSeq).padStart(5, '0')}`, fullName: 'Ravi Kumar', ...extra });
};
const verify = (id, body) => srv.request('PATCH', `/api/admin/delivery-partners/${id}/verify`, { headers: asAdmin(), body });
const reviewDoc = (id, type, body) =>
  srv.request('PATCH', `/api/admin/delivery-partners/${id}/documents/${type}/verify`, { headers: asAdmin(), body });
const fresh = (p) => DeliveryPartner.findById(p._id).lean();
const replaceDoc = async (p, type) => {
  const doc = await DeliveryPartner.findById(p._id);
  const old = doc.documents.filter((d) => d.type === type).map((d) => d.toObject());
  doc.documents = doc.documents.filter((d) => d.type !== type).concat([{ type, url: `https://x/${type}-new.jpg` }]);
  const out = docs.applyRiderUpload(doc, old);
  await doc.save();
  return out;
};

// ── Documents ────────────────────────────────────────────────────────────────

test('approve needs Aadhaar and selfie verified by default — licence, RC and insurance are optional', async () => {
  const p = await rider({
    verificationStatus: 'under_review',
    documents: allDocs('verified', { aadhar_card: 'rejected', profile_photo: 'pending', driving_license: 'rejected' }).filter(
      (d) => !['vehicle_rc', 'insurance_document'].includes(d.type)
    ),
  });
  let res = await verify(p._id, { decision: 'approve' });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.deepEqual(
    res.body.details.blocking.map((b) => `${b.type}:${b.status}`).sort(),
    ['aadhar_card:rejected', 'profile_photo:pending']
  );

  // Optional documents missing or rejected never block.
  await DeliveryPartner.updateOne(
    { _id: p._id },
    { $set: { documents: allDocs('verified', { driving_license: 'rejected', insurance_document: 'rejected' }).filter((d) => d.type !== 'vehicle_rc') } }
  );
  res = await verify(p._id, { decision: 'approve' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.partner.verificationStatus, 'approved');
});

test('re-upload deadline is 3 working days, Sundays skipped, ending at midnight India time', () => {
  // Thu 10 Dec 2026, 15:00 IST → Fri, Sat, (Sun), Mon → Mon 14 Dec 23:59:59.999 IST.
  assert.equal(docs.reuploadDeadline(new Date('2026-12-10T09:30:00Z')).toISOString(), '2026-12-14T18:29:59.999Z');
  // Mon 14 Dec → Tue, Wed, Thu.
  assert.equal(docs.reuploadDeadline(new Date('2026-12-14T05:00:00Z')).toISOString(), '2026-12-17T18:29:59.999Z');
  // Sat 12 Dec, 23:00 IST (still Saturday in India) → Mon, Tue, Wed.
  assert.equal(docs.reuploadDeadline(new Date('2026-12-12T17:30:00Z')).toISOString(), '2026-12-16T18:29:59.999Z');
});

test('rejecting a required document of an approved rider: keeps working, gets the reason and a deadline', async () => {
  const p = await rider({ verificationStatus: 'approved', status: 'active', verifiedAt: new Date(), documents: allDocs() });

  let res = await reviewDoc(p._id, 'aadhar_card', { status: 'rejected' });
  assert.equal(res.status, 400, 'no reason → refused');

  res = await reviewDoc(p._id, 'aadhar_card', { status: 'rejected', reason: 'Number not readable' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.outcome, 'deadline');
  assert.ok(res.body.data.reuploadBy);

  const after = await fresh(p);
  const rc = after.documents.find((d) => d.type === 'aadhar_card');
  assert.equal(rc.status, 'rejected');
  assert.equal(rc.rejectionReason, 'Number not readable');
  assert.equal(String(rc.reviewedBy), String(admin._id));
  assert.ok(rc.reuploadBy > new Date());
  assert.equal(after.verificationStatus, 'approved', 'still approved');
  assert.equal(after.status, 'active', 'still online');

  const [n] = await PartnerNotification.find({ partnerId: p._id }).lean();
  assert.equal(n.type, 'document_rejected');
  assert.equal(n.title, 'Aadhaar / Voter ID rejected');
  assert.match(n.body, /Number not readable/);
  assert.match(n.body, /by \w{3}, \d+ \w{3}/);
});

test('rejecting an optional document (insurance, licence, RC by default) only tells the rider', async () => {
  const p = await rider({ verificationStatus: 'approved', status: 'active', documents: allDocs() });
  for (const type of ['insurance_document', 'driving_license', 'vehicle_rc']) {
    const res = await reviewDoc(p._id, type, { status: 'rejected', reason: 'Not readable' });
    assert.equal(res.body.data.outcome, 'none', type);
  }
  const after = await fresh(p);
  assert.ok(after.documents.every((d) => d.reuploadBy === null));
  assert.equal(after.verificationStatus, 'approved');
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'document_rejected' }), 3);
  assert.deepEqual(await runPartnerDocumentTick({ now: new Date(Date.now() + 30 * 86400_000) }), { paused: 0, released: 0 });
});

test('per-rider requirements: admin makes a document required or optional for one rider', async () => {
  const p = await rider({ verificationStatus: 'approved', status: 'active', documents: allDocs('verified', { driving_license: 'rejected' }) });
  const set = (requirements) =>
    srv.request('PATCH', `/api/admin/delivery-partners/${p._id}/document-requirements`, { headers: asAdmin(), body: { requirements } });

  // Defaults shown to the admin and to the rider's app.
  let res = await srv.request('GET', `/api/admin/delivery-partners/${p._id}`, { headers: asAdmin() });
  assert.deepEqual(
    res.body.data.documentRequirements.map((r) => `${r.type}:${r.required}:${r.source}`),
    ['aadhar_card:true:default', 'driving_license:false:default', 'vehicle_rc:false:default', 'insurance_document:false:default', 'profile_photo:true:default']
  );
  res = await srv.request('GET', '/api/partner/onboarding/status', { headers: asRider(p) });
  assert.deepEqual(res.body.data.requiredDocuments, ['aadhar_card', 'profile_photo']);

  assert.equal((await set({ passport: true })).status, 400, 'unknown type refused');
  assert.equal((await set({})).status, 400, 'nothing to change refused');

  // The rejected licence becomes required: 3 working days to replace it, and the rider is told.
  res = await set({ driving_license: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.documentRequirements.find((r) => r.type === 'driving_license').source, 'admin');
  let after = await fresh(p);
  const dl = after.documents.find((d) => d.type === 'driving_license');
  assert.ok(dl.reuploadBy > new Date());
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, title: 'Driving licence needed' }), 1);
  res = await srv.request('GET', '/api/partner/onboarding/status', { headers: asRider(p) });
  assert.deepEqual(res.body.data.requiredDocuments, ['aadhar_card', 'driving_license', 'profile_photo']);

  // Past the deadline the rider is paused; making it optional again gives approval back.
  assert.equal((await runPartnerDocumentTick({ now: new Date(dl.reuploadBy.getTime() + 60_000) })).paused, 1);
  assert.equal((await fresh(p)).pausedForDocuments, true);
  res = await set({ driving_license: false });
  assert.equal(res.body.data.released, true);
  after = await fresh(p);
  assert.equal(after.verificationStatus, 'approved');
  assert.equal(after.pausedForDocuments, false);
  assert.equal(after.documents.find((d) => d.type === 'driving_license').reuploadBy, null);
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'document_unpaused' }), 1);

  // Selfie made optional for this rider: approval no longer waits for it. null = back to default.
  const q = await rider({ verificationStatus: 'under_review', documents: allDocs('verified', { profile_photo: 'pending' }) });
  assert.equal((await verify(q._id, { decision: 'approve' })).status, 409);
  await srv.request('PATCH', `/api/admin/delivery-partners/${q._id}/document-requirements`, {
    headers: asAdmin(),
    body: { requirements: { profile_photo: false } },
  });
  assert.equal((await verify(q._id, { decision: 'approve' })).status, 200);
  res = await srv.request('PATCH', `/api/admin/delivery-partners/${q._id}/document-requirements`, {
    headers: asAdmin(),
    body: { requirements: { profile_photo: null } },
  });
  assert.equal(res.body.data.documentRequirements.find((r) => r.type === 'profile_photo').source, 'default');
});

test('a rider paused for a licence before it became optional is released by the sweep', async () => {
  // Legacy data: paused under the old rules (licence required) with a passed deadline.
  const p = await rider({
    verificationStatus: 'resubmission_required',
    pausedForDocuments: true,
    status: 'inactive',
    documents: allDocs('verified', { driving_license: 'rejected' }),
  });
  await DeliveryPartner.updateOne(
    { _id: p._id, 'documents.type': 'driving_license' },
    { $set: { 'documents.$.reuploadBy': new Date(Date.now() - 1000) } }
  );
  const queue = await docs.reviewQueue();
  assert.equal(queue.waiting.length, 0, 'not in the waiting list');
  assert.deepEqual(await runPartnerDocumentTick(), { paused: 0, released: 1 });
  const after = await fresh(p);
  assert.equal(after.verificationStatus, 'approved');
  assert.equal(after.pausedForDocuments, false);
});

test('rejecting during review sends the application back to the rider', async () => {
  const p = await rider({ verificationStatus: 'under_review', documents: allDocs('pending') });
  const res = await reviewDoc(p._id, 'profile_photo', { status: 'rejected', reason: 'Face not visible' });
  assert.equal(res.body.data.outcome, 'resubmission');
  const after = await fresh(p);
  assert.equal(after.verificationStatus, 'resubmission_required');
  assert.match(after.verificationNotes, /Selfie: Face not visible/);
});

test('past the deadline: the sweep takes the rider offline once; re-uploading gives approval back', async () => {
  const p = await rider({ verificationStatus: 'approved', status: 'active', verifiedAt: new Date(), documents: allDocs() });
  const { body } = await reviewDoc(p._id, 'aadhar_card', { status: 'rejected', reason: 'Photo blurry' });
  const deadline = new Date(body.data.reuploadBy);

  assert.deepEqual(await runPartnerDocumentTick({ now: new Date(deadline.getTime() - 60_000) }), { paused: 0, released: 0 }, 'not yet');
  assert.deepEqual(await runPartnerDocumentTick({ now: new Date(deadline.getTime() + 60_000) }), { paused: 1, released: 0 });
  assert.deepEqual(await runPartnerDocumentTick({ now: new Date(deadline.getTime() + 120_000) }), { paused: 0, released: 0 }, 'only once');

  let after = await fresh(p);
  assert.equal(after.verificationStatus, 'resubmission_required');
  assert.equal(after.pausedForDocuments, true);
  assert.equal(after.status, 'inactive');
  assert.match(after.verificationNotes, /Aadhaar/);
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'document_overdue' }), 1);

  const duty = await srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });
  assert.equal(duty.status, 403, 'can’t go online while paused');

  assert.deepEqual(await replaceDoc(p, 'aadhar_card'), { restored: true, backToReview: false });
  after = await fresh(p);
  assert.equal(after.verificationStatus, 'approved', 'keeps working while the new file is checked');
  assert.equal(after.pausedForDocuments, false);
  assert.ok(after.verifiedAt, 'original approval date kept');
  assert.equal(after.documents.find((d) => d.type === 'aadhar_card').status, 'pending');
  const online = await srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });
  assert.equal(online.status, 200, JSON.stringify(online.body));
});

test('a busy rider past the deadline finishes the delivery (stays busy) but is paused', async () => {
  const p = await rider({ verificationStatus: 'approved', status: 'busy', documents: allDocs('verified', { aadhar_card: 'rejected' }) });
  await DeliveryPartner.updateOne({ _id: p._id, 'documents.type': 'aadhar_card' }, { $set: { 'documents.$.reuploadBy': new Date(Date.now() - 1000) } });
  assert.deepEqual(await docs.pauseOverdue(), { paused: 1 });
  const after = await fresh(p);
  assert.equal(after.status, 'busy');
  assert.equal(after.verificationStatus, 'resubmission_required');
});

test('re-upload: approved rider stays approved; an application sent back returns to review', async () => {
  const a = await rider({ verificationStatus: 'approved', status: 'active', documents: allDocs() });
  assert.deepEqual(await replaceDoc(a, 'vehicle_rc'), { restored: false, backToReview: false });
  const after = await fresh(a);
  assert.equal(after.verificationStatus, 'approved');
  assert.ok(after.documentsChangedAt);

  const b = await rider({ verificationStatus: 'resubmission_required', documents: allDocs('verified', { vehicle_rc: 'rejected', profile_photo: 'rejected' }) });
  assert.equal((await replaceDoc(b, 'vehicle_rc')).backToReview, false, 'selfie still rejected');
  assert.equal((await replaceDoc(b, 'profile_photo')).backToReview, true);
  assert.equal((await fresh(b)).verificationStatus, 'under_review');
});

test('verifying clears the reason and the deadline, and sends nothing', async () => {
  const p = await rider({ verificationStatus: 'approved', documents: allDocs('verified', { profile_photo: 'rejected' }) });
  await DeliveryPartner.updateOne(
    { _id: p._id, 'documents.type': 'profile_photo' },
    { $set: { 'documents.$.rejectionReason': 'Blurry', 'documents.$.reuploadBy': new Date() } }
  );
  const res = await reviewDoc(p._id, 'profile_photo', { status: 'verified' });
  assert.equal(res.status, 200);
  const doc = (await fresh(p)).documents.find((d) => d.type === 'profile_photo');
  assert.equal(doc.status, 'verified');
  assert.equal(doc.rejectionReason, null);
  assert.equal(doc.reuploadBy, null);
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id }), 0);
});

test('admin queue, summary counts and the riders list filter', async () => {
  const soon = new Date(Date.now() + 2 * 86_400_000);
  await rider({ fullName: 'Pending One', verificationStatus: 'approved', documents: allDocs('verified', { vehicle_rc: 'pending' }), documentsChangedAt: new Date() });
  const w = await rider({ fullName: 'Waiting One', verificationStatus: 'approved', documents: allDocs('verified', { aadhar_card: 'rejected' }) });
  await DeliveryPartner.updateOne({ _id: w._id, 'documents.type': 'aadhar_card' }, { $set: { 'documents.$.reuploadBy': soon, 'documents.$.rejectionReason': 'Cut off' } });
  await rider({ fullName: 'Fine', verificationStatus: 'approved', documents: allDocs() });

  let res = await srv.request('GET', '/api/admin/delivery-partners/document-review/summary', { headers: asAdmin() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, { toCheck: 1, rejected: 1, attention: 2, waitingReupload: 1 });

  res = await srv.request('GET', '/api/admin/delivery-partners/document-review', { headers: asAdmin() });
  assert.deepEqual(res.body.data.toCheck.map((p) => p.fullName), ['Pending One']);
  assert.deepEqual(res.body.data.toCheck[0].pendingDocuments.map((d) => d.type), ['vehicle_rc']);
  const [waiting] = res.body.data.waiting;
  assert.equal(waiting.fullName, 'Waiting One');
  assert.equal(waiting.overdue, false);
  assert.deepEqual(waiting.rejectedDocuments.map((d) => [d.type, d.reason]), [['aadhar_card', 'Cut off']]);

  res = await srv.request('GET', '/api/admin/delivery-partners?documents=attention', { headers: asAdmin() });
  assert.deepEqual(res.body.data.partners.map((p) => p.fullName).sort(), ['Pending One', 'Waiting One']);
  res = await srv.request('GET', '/api/admin/delivery-partners?documents=nope', { headers: asAdmin() });
  assert.equal(res.status, 400);
});

// ── Food safety fee ──────────────────────────────────────────────────────────

const payFor = async (p) => {
  const res = await srv.request('POST', '/api/partner/security-fee/checkout', { headers: asRider(p) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { orderId, url } = res.body.data;
  const payment = fake.addPayment({ id: `pay_${orderId}`, order_id: orderId, amount: 100000 });
  return { orderId, url, payment };
};

test('fee: unpaid riders can’t go online or get orders; the rule can be switched off', async () => {
  __setRiderFeeRequiredForTests(true);
  const p = await rider({ verificationStatus: 'approved', status: 'inactive', documents: allDocs() });

  let res = await srv.request('GET', '/api/partner/security-fee', { headers: asRider(p) });
  assert.deepEqual(res.body.data, { required: true, amountPaise: 100000, status: 'unpaid', paidAt: null, method: null });

  res = await srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });
  assert.equal(res.status, 403);
  assert.equal(res.body.code ?? res.body.error?.code ?? res.body.errorCode, 'SECURITY_FEE_UNPAID', JSON.stringify(res.body));

  __setRiderFeeRequiredForTests(false);
  res = await srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });
  assert.equal(res.status, 200, 'rule off → can go online');
});

test('fee: paid in the app — the checkout page confirms it with the signature', async () => {
  __setRiderFeeRequiredForTests(true);
  const p = await rider({ verificationStatus: 'approved', status: 'inactive', documents: allDocs() });
  const { orderId, url, payment } = await payFor(p);
  assert.match(url, /\/rider-fee\.html\?key=.+&order_id=order_fake_\d+&amount=100000/);
  assert.equal(fake.calls.ordersCreate[0].notes.kind, 'rider_security_fee');

  const bad = await srv.request('POST', '/api/rider-fee/verify', {
    body: { razorpay_order_id: orderId, razorpay_payment_id: payment.id, razorpay_signature: 'a'.repeat(64) },
  });
  assert.equal(bad.status, 400);
  assert.equal((await fresh(p)).securityFee.status, 'unpaid');

  const ok = await srv.request('POST', '/api/rider-fee/verify', {
    body: { razorpay_order_id: orderId, razorpay_payment_id: payment.id, razorpay_signature: checkoutSignature(orderId, payment.id) },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const fee = (await fresh(p)).securityFee;
  assert.equal(fee.status, 'paid');
  assert.equal(fee.method, 'online');
  assert.equal(fee.razorpayPaymentId, payment.id);
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'security_fee_paid' }), 1);

  const online = await srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });
  assert.equal(online.status, 200);

  // Same payment confirmed again: fine, nothing new. A second payment: owed back.
  const again = await srv.request('POST', '/api/rider-fee/verify', {
    body: { razorpay_order_id: orderId, razorpay_payment_id: payment.id, razorpay_signature: checkoutSignature(orderId, payment.id) },
  });
  assert.equal(again.status, 200);
  const second = fake.addPayment({ id: 'pay_second', order_id: orderId, amount: 100000 });
  const dup = await srv.request('POST', '/api/rider-fee/verify', {
    body: { razorpay_order_id: orderId, razorpay_payment_id: second.id, razorpay_signature: checkoutSignature(orderId, second.id) },
  });
  assert.equal(dup.status, 409);
  const stray = await StrayPayment.findOne({ razorpayPaymentId: 'pay_second' }).lean();
  assert.equal(stray.kind, 'rider_fee_duplicate_payment');
  assert.equal(String(stray.deliveryPartnerId), String(p._id));
});

test('fee: a wrong amount is refused and owed back', async () => {
  const p = await rider({ verificationStatus: 'approved' });
  const res = await srv.request('POST', '/api/partner/security-fee/checkout', { headers: asRider(p) });
  const { orderId } = res.body.data;
  fake.addPayment({ id: 'pay_short', order_id: orderId, amount: 100 });
  const v = await srv.request('POST', '/api/rider-fee/verify', {
    body: { razorpay_order_id: orderId, razorpay_payment_id: 'pay_short', razorpay_signature: checkoutSignature(orderId, 'pay_short') },
  });
  assert.equal(v.status, 400);
  assert.equal((await fresh(p)).securityFee.status, 'unpaid');
  assert.equal((await StrayPayment.findOne({ razorpayPaymentId: 'pay_short' }).lean()).kind, 'rider_fee_payment_refused');
});

test('fee: page closed early — the webhook, or the app’s status check, settles it', async () => {
  const a = await rider({ verificationStatus: 'approved' });
  const { payment } = await payFor(a);
  const raw = JSON.stringify(paymentCapturedEvent(payment));
  const hook = await srv.request('POST', '/api/webhooks/razorpay', {
    raw,
    headers: { 'x-razorpay-signature': webhookSignature(raw), 'x-razorpay-event-id': 'evt_fee_1' },
  });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));
  assert.equal((await fresh(a)).securityFee.status, 'paid');

  const b = await rider({ verificationStatus: 'approved' });
  await payFor(b);
  const res = await srv.request('GET', '/api/partner/security-fee', { headers: asRider(b) });
  assert.equal(res.body.data.status, 'paid');
  assert.equal(res.body.data.method, 'online');
});

test('fee: admin records a cash/UPI payment; can’t record it twice', async () => {
  const p = await rider({ verificationStatus: 'approved' });
  const url = `/api/admin/delivery-partners/${p._id}/security-fee`;
  let res = await srv.request('POST', url, { headers: asAdmin(), body: { method: 'cheque' } });
  assert.equal(res.status, 400);
  res = await srv.request('POST', url, { headers: asAdmin(), body: { method: 'upi', reference: 'UTR123456', note: 'Paid at hub' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const fee = (await fresh(p)).securityFee;
  assert.equal(fee.status, 'paid');
  assert.equal(fee.method, 'upi');
  assert.equal(fee.reference, 'UTR123456');
  assert.equal(String(fee.recordedBy), String(admin._id));
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'security_fee_paid' }), 1);
  res = await srv.request('POST', url, { headers: asAdmin(), body: { method: 'cash' } });
  assert.equal(res.status, 409);
});

test('fee: an admin waives it — the rider can work, nothing counts as paid, and it can be undone', async () => {
  __setRiderFeeRequiredForTests(true);
  const p = await rider({ verificationStatus: 'approved', status: 'inactive', documents: allDocs() });
  const url = `/api/admin/delivery-partners/${p._id}/security-fee/waiver`;
  const code = (res) => res.body.code ?? res.body.error?.code ?? res.body.errorCode;
  const goOnline = () => srv.request('POST', '/api/partner/duty/toggle', { headers: asRider(p), body: { online: true } });

  assert.ok([401, 403].includes((await srv.request('POST', url, { headers: asRider(p) })).status), 'riders can’t waive their own fee');
  assert.equal((await fresh(p)).securityFee.status, 'unpaid');

  let res = await srv.request('POST', url, { headers: asAdmin() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let fee = (await fresh(p)).securityFee;
  assert.equal(fee.status, 'waived');
  assert.equal(String(fee.waivedBy), String(admin._id));
  assert.ok(fee.waivedAt);
  assert.equal(fee.amountPaise, null);
  assert.equal(fee.paidAt, null);
  assert.equal(await DeliveryPartner.countDocuments({ 'securityFee.status': 'paid' }), 0, 'money reports count paid only');
  assert.equal(await AdminActivityLog.countDocuments({ action: 'DELIVERY_PARTNER_SECURITY_FEE_WAIVED', adminId: admin._id }), 1);
  assert.equal(await PartnerNotification.countDocuments({ partnerId: p._id, type: 'security_fee_waived' }), 1);

  res = await srv.request('GET', `/api/admin/delivery-partners/${p._id}`, { headers: asAdmin() });
  assert.equal(res.body.data.partner.securityFee.waivedBy.name, 'Admin');
  res = await srv.request('GET', '/api/partner/security-fee', { headers: asRider(p) });
  assert.equal(res.body.data.required, false, 'older app versions only look at `required` and "paid"');
  assert.equal(res.body.data.status, 'waived');
  res = await srv.request('POST', '/api/partner/security-fee/checkout', { headers: asRider(p) });
  assert.equal(code(res), 'FEE_WAIVED');
  res = await srv.request('POST', url, { headers: asAdmin() });
  assert.equal(code(res), 'ALREADY_WAIVED');
  assert.equal((await goOnline()).status, 200);
  assert.equal((await fresh(p)).status, 'active');

  res = await srv.request('DELETE', url, { headers: asAdmin() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = await fresh(p);
  assert.equal(after.securityFee.status, 'unpaid');
  assert.equal(after.status, 'inactive', 'taken offline');
  assert.equal(code(await goOnline()), 'SECURITY_FEE_UNPAID');
  res = await srv.request('DELETE', url, { headers: asAdmin() });
  assert.equal(code(res), 'NOT_WAIVED');
});

test('fee: undoing a waiver leaves a rider on a delivery busy', async () => {
  __setRiderFeeRequiredForTests(true);
  const p = await rider({ verificationStatus: 'approved', status: 'busy', securityFee: { status: 'waived' } });
  const res = await srv.request('DELETE', `/api/admin/delivery-partners/${p._id}/security-fee/waiver`, { headers: asAdmin() });
  assert.equal(res.status, 200);
  assert.equal((await fresh(p)).status, 'busy');
});

test('fee: a payment already made wins over a waiver', async () => {
  const p = await rider({ verificationStatus: 'approved' });
  await payFor(p); // paid at Razorpay, not confirmed here yet
  const url = `/api/admin/delivery-partners/${p._id}/security-fee/waiver`;
  const res = await srv.request('POST', url, { headers: asAdmin() });
  assert.equal(res.status, 409);
  const fee = (await fresh(p)).securityFee;
  assert.equal(fee.status, 'paid');
  assert.equal(fee.method, 'online');
  assert.equal((await srv.request('DELETE', url, { headers: asAdmin() })).status, 409, 'a paid fee can’t be un-waived');
  const missing = await srv.request('POST', '/api/admin/delivery-partners/0123456789abcdef01234567/security-fee/waiver', { headers: asAdmin() });
  assert.equal(missing.status, 404);
});

test('fee: the dispatcher offers orders to paid and waived riders only', async () => {
  __setRiderFeeRequiredForTests(true);
  const { feeBlocks, FEE_CLEARED } = await import('../services/riderFee.service.js');
  const on = { verificationStatus: 'approved', status: 'active' };
  const paid = await rider({ ...on, securityFee: { status: 'paid' } });
  const waived = await rider({ ...on, securityFee: { status: 'waived' } });
  const unpaid = await rider(on);
  assert.deepEqual([paid, waived, unpaid].map(feeBlocks), [false, false, true]);
  const { rankCandidates } = await import('../services/deliveryAssignment.service.js');
  const found = (await rankCandidates(null)).map((r) => String(r._id)).sort();
  assert.deepEqual(found, [paid, waived].map((r) => String(r._id)).sort());
  assert.deepEqual(FEE_CLEARED, ['paid', 'waived']);
});
