// Restaurant owner: forgot password (code to the login mobile → new password) and change
// password while signed in. Either one signs out every other session. In-memory MongoDB and
// Redis. The auth limiter allows 10 calls a minute per IP, so this file makes 10.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { fakeRedis } from '../test-utils/fakeRedis.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { env } = await import('../config/env.js');
const { default: User } = await import('../models/User.js');
const auth = await import('../services/auth.service.js');
const otp = await import('../services/otp.service.js');
const { passwordResetAvailable } = await import('../controllers/owner/auth.controller.js');

const OLD = 'Owner#2026';
const RESET = 'Reset#2027';
const CHANGED = 'Change#2028';
const redis = fakeRedis();
let mongo;
let srv;
let owner;

before(async () => {
  mongo = await startMemoryMongo();
  otp.__setOtpRedisForTests(redis);
  auth.__setAuthRedisForTests(redis);
  srv = await startTestServer();
  owner = await User.create({
    name: 'Owner', email: 'owner@test.local', phone: '9876543210',
    passwordHash: await auth.hashPassword(OLD), role: 'restaurant_owner',
  });
  await User.create({ name: 'Customer', phone: '9123456789', role: 'customer' });
});
after(async () => {
  otp.__setOtpRedisForTests(undefined);
  auth.__setAuthRedisForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});

// A session that started a few seconds ago (tokens carry whole-second iat).
const oldSession = () => {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const base = { userId: String(owner._id), role: 'restaurant_owner', iat };
  return {
    access: jwt.sign({ ...base, jti: randomUUID() }, env.JWT_ACCESS_SECRET, { expiresIn: '15m' }),
    refresh: jwt.sign({ ...base, jti: randomUUID() }, env.JWT_REFRESH_SECRET, { expiresIn: '7d' }),
  };
};
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const me = (token) => srv.request('GET', '/api/owner/restaurants', { headers: bearer(token) });
const refresh = (token) => srv.request('POST', '/api/auth/refresh?portal=owner', { body: { refreshToken: token } });
const passwordIs = async (plain) => auth.verifyPassword((await User.findById(owner._id)).passwordHash, plain);

test('reset is refused on production while any OTP code is accepted (SMS bypass)', () => {
  assert.equal(passwordResetAvailable('production', true), false);
  assert.equal(passwordResetAvailable('production', false), true);
  assert.equal(passwordResetAvailable('development', true), true);
});

test('forgot password: code to the owner mobile, new password, every old session signed out', async () => {
  const session = oldSession();
  assert.equal((await me(session.access)).status, 200);

  // Same answer for a number with no owner account (here a customer's) — and no code for it.
  const notOwner = await srv.request('POST', '/api/owner/auth/forgot-password/request', { body: { phone: '9123456789' } });
  assert.equal(notOwner.status, 200);
  assert.equal(notOwner.body.data.devOtp, undefined);

  const sent = await srv.request('POST', '/api/owner/auth/forgot-password/request', { body: { phone: '+91 98765 43210' } });
  assert.equal(sent.status, 200);
  const code = sent.body.data.devOtp;
  assert.match(code, /^\d{6}$/);

  const wrongCode = String((Number(code) + 1) % 1000000).padStart(6, '0');
  const bad = await srv.request('POST', '/api/owner/auth/forgot-password/reset', { body: { phone: '9876543210', otp: wrongCode, newPassword: RESET } });
  assert.equal(bad.status, 400);
  assert.equal(await passwordIs(OLD), true);

  const weak = await srv.request('POST', '/api/owner/auth/forgot-password/reset', { body: { phone: '9876543210', otp: code, newPassword: 'short' } });
  assert.equal(weak.status, 400);

  const ok = await srv.request('POST', '/api/owner/auth/forgot-password/reset', { body: { phone: '9876543210', otp: code, newPassword: RESET } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(await passwordIs(RESET), true);

  assert.equal((await me(session.access)).status, 401, 'the old access token stops working');
  assert.equal((await refresh(session.refresh)).status, 401, 'and the old session cannot refresh');

  const login = await srv.request('POST', '/api/owner/auth/login', { body: { phone: '9876543210', password: RESET } });
  assert.equal(login.status, 200);
});

test('forgot password: an older account with no isActive stored still gets a code (sign-in treats it as active)', async () => {
  const legacy = await User.create({ name: 'Old Owner', email: 'old@test.local', phone: '9811111111', role: 'restaurant_owner' });
  await User.collection.updateOne({ _id: legacy._id }, { $unset: { isActive: '' } });
  const sent = await srv.request('POST', '/api/owner/auth/forgot-password/request', { body: { phone: '9811111111' } });
  assert.equal(sent.status, 200);
  assert.match(sent.body.data.devOtp ?? '', /^\d{6}$/, 'a code was issued for the legacy owner');
});

test('change password: needs the current one, must differ, keeps this session and ends the others', async () => {
  // Sessions started after the reset above, a second before this change.
  const fresh = () => {
    const t = auth.generateTokens(owner._id, 'restaurant_owner');
    return { access: t.accessToken, refresh: t.refreshToken };
  };
  const mine = fresh();
  const other = fresh();
  await new Promise((r) => setTimeout(r, 1100));
  const change = (body) => srv.request('POST', '/api/owner/auth/change-password', { headers: bearer(mine.access), body });

  const wrong = await change({ currentPassword: 'Nope#2026', newPassword: CHANGED });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, 'INVALID_PASSWORD');

  const same = await change({ currentPassword: RESET, newPassword: RESET });
  assert.equal(same.status, 400);
  assert.equal(same.body.code, 'SAME_PASSWORD');

  const ok = await change({ currentPassword: RESET, newPassword: CHANGED });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(await passwordIs(CHANGED), true);

  assert.equal((await me(ok.body.data.accessToken)).status, 200, 'the new token works');
  assert.equal((await me(mine.access)).status, 401, 'the token used to change it is revoked');
  assert.equal((await me(other.access)).status, 401, 'other devices are signed out');
  assert.equal((await refresh(other.refresh)).status, 401);
});
