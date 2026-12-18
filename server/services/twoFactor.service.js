import { env } from '../config/env.js';
import logger from '../utils/logger.js';
import { maskPhone } from '../utils/maskPhone.js';
import { ApiError } from '../utils/ApiError.js';

// 2Factor.in SMS OTP (https://documenter.getpostman.com/view/301893/TWDamFGh).
//
//   send    GET /API/V1/{key}/SMS/{phone}/AUTOGEN[/{template}]
//           200 {"Status":"Success","Details":"<session id>"} — 2Factor generates and texts a
//           6-digit code; we keep only the session id.
//   verify  GET /API/V1/{key}/SMS/VERIFY/{session id}/{code}
//           200 {"Status":"Success","Details":"OTP Matched"}
//           400 {"Status":"Error","Details":"OTP Mismatch" | "OTP Expired" | "Invalid API / SessionId ..."}
//
// The API key is a path segment, so the URL is a secret: it is never logged — only the
// action, HTTP status and 2Factor's own response body are.

const PROVIDER_TIMEOUT_MS = 10_000; // same reasoning as messageCentral.service.js

if (env.SMS_PROVIDER === '2factor' && !env.TWOFACTOR_API_KEY) {
  throw new Error('SMS_PROVIDER=2factor requires TWOFACTOR_API_KEY to be set');
}

const looksLikeQuotaProblem = (body) =>
  /balance|credit|insufficient|top.?up|quota|recharge|limit exceeded/i.test(JSON.stringify(body ?? ''));

const seg = (value) => encodeURIComponent(String(value));

const buildUrl = (...parts) =>
  `${env.TWOFACTOR_BASE_URL.replace(/\/+$/, '')}/API/V1/${seg(env.TWOFACTOR_API_KEY)}/SMS/${parts.map(seg).join('/')}`;

async function providerFetch(url, action) {
  let res;
  try {
    res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    logger.error(
      { action, err: { name: err?.name }, timedOut },
      timedOut ? '2Factor request timed out before any response' : '2Factor request failed at the network layer'
    );
    throw new ApiError(503, 'SMS_PROVIDER_UNAVAILABLE', "We couldn't reach the SMS service. Please try again in a moment.");
  }

  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  return { res, body };
}

function throwProviderError(action, res, body, context = {}) {
  const quota = looksLikeQuotaProblem(body);
  logger.error(
    { action, status: res.status, body, quota, ...context },
    quota ? '2Factor rejected the request — looks like an account balance problem' : '2Factor request failed'
  );
  throw new ApiError(
    503,
    quota ? 'SMS_QUOTA_EXHAUSTED' : 'SMS_PROVIDER_ERROR',
    'SMS delivery is temporarily unavailable. Please try again shortly, or contact support if it keeps happening.'
  );
}

// `phone` is the 10-digit Indian mobile number every auth route normalises to (utils/phone.js).
export async function sendSms(phone) {
  const parts = [`91${phone}`, 'AUTOGEN'];
  if (env.TWOFACTOR_OTP_TEMPLATE) parts.push(env.TWOFACTOR_OTP_TEMPLATE);

  const { res, body } = await providerFetch(buildUrl(...parts), 'send');
  const sessionId = body?.Status === 'Success' ? body?.Details : null;
  if (!res.ok || typeof sessionId !== 'string' || !sessionId) {
    throwProviderError('send', res, body, { phone: maskPhone(phone) });
  }
  return sessionId;
}

// true = matched, false = wrong code. An expired code throws OTP_EXPIRED so the customer is
// told to request a new one rather than shown a countdown of attempts that can't succeed.
export async function validateSms(sessionId, code) {
  const { res, body } = await providerFetch(buildUrl('VERIFY', sessionId, code), 'validate');
  const details = String(body?.Details ?? '');

  if (res.ok && body?.Status === 'Success' && /otp matched/i.test(details)) return true;
  if (/otp mismatch/i.test(details)) return false;
  if (/otp expired|no entry exists/i.test(details)) {
    throw new ApiError(400, 'OTP_EXPIRED', 'That code has expired. Please request a new one.');
  }
  return throwProviderError('validate', res, body);
}
