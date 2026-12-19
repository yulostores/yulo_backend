// Meta Conversions API — the server-side copy of the careers site's Meta Pixel events
// (yulo_careers/index.html, pixel 1148520427771592). Sent when a coupon partner pays the form fee
// ("Select your business" form), so the sale reaches Meta even when the browser's pixel is
// blocked. The browser sends the same Purchase with the same event_id; Meta keeps one of them.
//
//   META_PIXEL_ID            the dataset / pixel id
//   META_CAPI_ACCESS_TOKEN   Events Manager → the pixel → Settings → Conversions API → Generate token
//   META_CAPI_TEST_EVENT_CODE optional: Events Manager → Test events code, to see events there live
//
// Unset → nothing is sent. Never throws and never slows the payment: errors are only logged.
// Personal data is SHA-256 hashed as Meta requires; IP, browser and Meta's own cookies are not.

import crypto from 'crypto';
import logger from '../utils/logger.js';

const GRAPH_VERSION = 'v21.0';
const TIMEOUT_MS = 5000;

let fetchImpl = (...args) => fetch(...args);
/** Test-only: swap the HTTP call. */
export const __setMetaFetchForTests = (fn) => {
  fetchImpl = fn ?? ((...args) => fetch(...args));
};

const config = () => ({
  pixelId: process.env.META_PIXEL_ID?.trim() || null,
  token: process.env.META_CAPI_ACCESS_TOKEN?.trim() || null,
  testCode: process.env.META_CAPI_TEST_EVENT_CODE?.trim() || null,
});
export const isMetaCapiEnabled = () => Boolean(config().pixelId && config().token);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
/** Meta's normalisation: trimmed, lower case; `squash` also drops spaces and punctuation. */
const norm = (v, { squash = false } = {}) => {
  if (v == null) return null;
  let s = String(v).trim().toLowerCase();
  if (squash) s = s.replace(/[^\p{L}\p{N}]/gu, '');
  return s || null;
};
const hashed = (v, opts) => {
  const s = norm(v, opts);
  return s ? [sha256(s)] : undefined;
};
/** Indian 10-digit mobile → "91XXXXXXXXXX", hashed. */
const hashedPhone = (phone) => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length < 10) return undefined;
  return [sha256(`91${digits.slice(-10)}`)];
};

/** The user_data block for a business owner (no email on that form). */
export const userDataOf = ({ phone, name, city, state, externalId, tracking = {} }) => {
  const [first, ...rest] = String(name ?? '').trim().split(/\s+/);
  const data = {
    ph: hashedPhone(phone),
    fn: hashed(first),
    ln: rest.length ? hashed(rest.join(' ')) : undefined,
    ct: hashed(city, { squash: true }),
    st: hashed(state, { squash: true }),
    country: hashed('in'),
    external_id: externalId ? [sha256(String(externalId))] : undefined,
    client_ip_address: tracking.ip || undefined,
    client_user_agent: tracking.userAgent || undefined,
    fbp: tracking.fbp || undefined,
    fbc: tracking.fbc || undefined,
  };
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
};

/**
 * Send one event. Returns Meta's reply ({ events_received, fbtrace_id }) or null when disabled or
 * when it failed (logged).
 */
export const sendEvent = async ({ eventName, eventId, eventTime = new Date(), sourceUrl, userData, customData }) => {
  const { pixelId, token, testCode } = config();
  if (!pixelId || !token) return null;
  const body = {
    data: [
      {
        event_name: eventName,
        event_time: Math.floor(new Date(eventTime).getTime() / 1000),
        event_id: eventId,
        action_source: 'website',
        ...(sourceUrl ? { event_source_url: sourceUrl } : {}),
        user_data: userData,
        custom_data: customData,
      },
    ],
    ...(testCode ? { test_event_code: testCode } : {}),
  };
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const reply = await res.json().catch(() => null);
    if (!res.ok) {
      logger.error({ eventName, eventId, status: res.status, error: reply?.error?.message }, 'Meta Conversions API refused the event');
      return null;
    }
    logger.info({ eventName, eventId, received: reply?.events_received }, 'Meta Conversions API event sent');
    return reply;
  } catch (err) {
    logger.error({ eventName, eventId, err: err?.message }, 'Meta Conversions API call failed');
    return null;
  } finally {
    clearTimeout(timer);
  }
};
