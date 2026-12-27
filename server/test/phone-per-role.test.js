// One mobile number can hold a customer account AND a restaurant owner account (User.phone is
// unique per role — models/User.js, scripts/migrateUserPhoneIndex.js). Each login only ever sees
// its own account. In-memory MongoDB and Redis (SMS_PROVIDER=mock → devOtp in responses).

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { fakeRedis } from '../test-utils/fakeRedis.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const auth = await import('../services/auth.service.js');
const otp = await import('../services/otp.service.js');

const PASSWORD = 'Owner#2026';
const NUMBER = '9555544444';
const redis = fakeRedis();
let mongo;
let srv;
let owner;

before(async () => {
  mongo = await startMemoryMongo();
  otp.__setOtpRedisForTests(redis);
  auth.__setAuthRedisForTests(redis);
  srv = await startTestServer();
  await User.init();
  owner = await User.create({
    name: 'Owner', email: 'owner@test.local', phone: NUMBER,
    passwordHash: await auth.hashPassword(PASSWORD), role: 'restaurant_owner',
  });
});
after(async () => {
  otp.__setOtpRedisForTests(undefined);
  auth.__setAuthRedisForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});

test("customer app: a restaurant owner's number signs in to its own, separate customer account", async () => {
  const sent = await srv.request('POST', '/api/auth/customer/otp/send', { body: { phone: NUMBER } });
  assert.equal(sent.status, 200);
  const verified = await srv.request('POST', '/api/auth/customer/otp/verify', { body: { phone: NUMBER, code: sent.body.data.devOtp, tosAccepted: true } });
  assert.equal(verified.status, 201, 'a new customer account');
  const customer = verified.body.data.user;
  assert.equal(customer.role, 'customer');
  assert.notEqual(String(customer._id), String(owner._id), 'a new customer account, not the owner one');

  const owners = await srv.request('POST', '/api/owner/auth/login', { body: { phone: NUMBER, password: PASSWORD } });
  assert.equal(owners.status, 200);
  assert.equal(String(owners.body.data.user._id), String(owner._id), 'owner login still finds the owner account');
});

test('the database still refuses two accounts of the SAME role on one number', async () => {
  await assert.rejects(
    User.create({ name: 'Second owner', email: 'two@test.local', phone: NUMBER, role: 'restaurant_owner' }),
    (err) => err.code === 11000
  );
  assert.equal(await User.countDocuments({ phone: NUMBER }), 2);
});
