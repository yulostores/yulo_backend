import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeRedis } from '../test-utils/fakeRedis.mjs';

// SMS_PROVIDER=2factor: send stores 2Factor's session id, verify asks 2Factor, the API key
// never shows up in a log line. fetch is stubbed — no request leaves the machine.
process.env.SMS_PROVIDER = '2factor';
process.env.TWOFACTOR_API_KEY = 'test-key-123';

const { requestOtp, verifyOtp, __setOtpRedisForTests } = await import('../services/otp.service.js');

const realFetch = globalThis.fetch;
let calls;
let replies;
const reply = (status, body) => replies.push({ status, body });

before(() => {
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const next = replies.shift();
    if (!next) throw new Error('unexpected fetch');
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
});
after(() => {
  globalThis.fetch = realFetch;
  __setOtpRedisForTests(undefined);
});
beforeEach(() => {
  calls = [];
  replies = [];
  __setOtpRedisForTests(fakeRedis());
});

test('send calls AUTOGEN with 91-prefixed number and verify passes the session id', async () => {
  reply(200, { Status: 'Success', Details: 'sess-1' });
  const sent = await requestOtp('9876543210');
  assert.deepEqual(sent, { phone: '9876543210' });
  assert.equal(calls[0], 'https://2factor.in/API/V1/test-key-123/SMS/919876543210/AUTOGEN');

  reply(200, { Status: 'Success', Details: 'OTP Matched' });
  await verifyOtp('9876543210', '123456');
  assert.equal(calls[1], 'https://2factor.in/API/V1/test-key-123/SMS/VERIFY/sess-1/123456');

  // single use
  await assert.rejects(verifyOtp('9876543210', '123456'), { code: 'OTP_EXPIRED' });
});

test('wrong code counts down attempts', async () => {
  reply(200, { Status: 'Success', Details: 'sess-2' });
  await requestOtp('9876543211');
  reply(400, { Status: 'Error', Details: 'OTP Mismatch' });
  await assert.rejects(verifyOtp('9876543211', '000000'), { code: 'INVALID_OTP', details: { attemptsLeft: 4 } });
});

test('expired at 2Factor → OTP_EXPIRED and the pending code is dropped', async () => {
  reply(200, { Status: 'Success', Details: 'sess-3' });
  await requestOtp('9876543212');
  reply(400, { Status: 'Error', Details: 'OTP Expired' });
  await assert.rejects(verifyOtp('9876543212', '111111'), { code: 'OTP_EXPIRED' });
  assert.equal(calls.length, 2);
  await assert.rejects(verifyOtp('9876543212', '111111'), { code: 'OTP_EXPIRED' });
  assert.equal(calls.length, 2); // no second provider call
});

test('send failure → 503, balance wording → SMS_QUOTA_EXHAUSTED', async () => {
  reply(400, { Status: 'Error', Details: 'Insufficient balance' });
  await assert.rejects(requestOtp('9876543213'), { statusCode: 503, code: 'SMS_QUOTA_EXHAUSTED' });
  reply(400, { Status: 'Error', Details: 'Invalid API Key' });
  await assert.rejects(requestOtp('9876543214'), { statusCode: 503, code: 'SMS_PROVIDER_ERROR' });
});
