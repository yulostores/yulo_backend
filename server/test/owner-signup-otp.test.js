// Restaurant owner signup verifies the mobile number with a 6-digit code first:
// POST /api/owner/auth/signup/request-otp → POST /api/owner/auth/signup with `otp`.
// In-memory MongoDB and Redis (SMS_PROVIDER=mock, so responses carry devOtp). The auth limiter
// allows 10 calls a minute per IP, so this file makes 10.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { fakeRedis } from '../test-utils/fakeRedis.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const auth = await import('../services/auth.service.js');
const otp = await import('../services/otp.service.js');

const PASSWORD = 'Owner#2026';
const redis = fakeRedis();
let mongo;
let srv;

before(async () => {
  mongo = await startMemoryMongo();
  otp.__setOtpRedisForTests(redis);
  auth.__setAuthRedisForTests(redis);
  srv = await startTestServer();
  await User.init(); // build the per-role phone index before the tests rely on it
  await User.create({ name: 'Customer', phone: '9123456789', role: 'customer' });
  await User.create({ name: 'Owner', email: 'owner@test.local', phone: '9000011111', role: 'restaurant_owner' });
});
after(async () => {
  otp.__setOtpRedisForTests(undefined);
  auth.__setAuthRedisForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});

const requestCode = (phone) => srv.request('POST', '/api/owner/auth/signup/request-otp', { body: { phone } });
const signup = (body) => srv.request('POST', '/api/owner/auth/signup', { body });
const base = { name: 'New Owner', email: 'new@test.local', password: PASSWORD };

test('owner signup: a number that already has an OWNER account gets no code and cannot sign up', async () => {
  const sent = await requestCode('9000011111');
  assert.equal(sent.status, 409);
  assert.equal(sent.body.message, 'This mobile number is already registered');

  const taken = await signup({ ...base, phone: '9000011111', otp: '123456' });
  assert.equal(taken.status, 409);
});

test("owner signup: a customer's number can also be a restaurant owner's (separate accounts)", async () => {
  const sent = await requestCode('9123456789');
  assert.equal(sent.status, 200);
  const ok = await signup({ ...base, email: 'both@test.local', phone: '9123456789', otp: sent.body.data.devOtp });
  assert.equal(ok.status, 201);
  const accounts = await User.find({ phone: '9123456789' }).select('role').lean();
  assert.deepEqual(accounts.map((a) => a.role).sort(), ['customer', 'restaurant_owner']);
});

test('owner signup: needs the code; a wrong or missing code is refused', async () => {
  const noCode = await signup({ ...base, phone: '8888777766' });
  assert.equal(noCode.status, 400, 'otp is required');

  const neverSent = await signup({ ...base, phone: '8888777766', otp: '123456' });
  assert.equal(neverSent.status, 400, 'no code was requested for this number');
  assert.equal(await User.exists({ phone: '8888777766' }), null);
});

test('owner signup: the code sent to the number creates a verified account that can sign in', async () => {
  const sent = await requestCode('+91 88887 77766');
  assert.equal(sent.status, 200);
  const code = sent.body.data.devOtp;
  assert.match(code, /^\d{6}$/);

  const wrong = await signup({ ...base, phone: '8888777766', otp: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);

  const ok = await signup({ ...base, phone: '8888777766', otp: code });
  assert.equal(ok.status, 201);
  const user = await User.findOne({ email: 'new@test.local' }).lean();
  assert.equal(user.phone, '8888777766');
  assert.equal(user.role, 'restaurant_owner');
  assert.ok(user.phoneVerifiedAt, 'the number is marked verified');

  const back = await srv.request('POST', '/api/owner/auth/login', { body: { phone: '8888777766', password: PASSWORD } });
  assert.equal(back.status, 200);
});
