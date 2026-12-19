import crypto from 'crypto';
import { INDIAN_STATES } from '../config/invoice.config.js';
import { issueForSourceSafely } from './invoice.service.js';
import mongoose from 'mongoose';
import PartnerApplication from '../models/PartnerApplication.js';
import { nextSequence } from '../models/Counter.js';
import { env } from '../config/env.js';
import { paymentSimulationEnabled } from '../config/payments.config.js';
import {
  MAX_EMPLOYEES,
  PARTNER_APPLICATION_FEE_PAISE,
  PARTNER_APPLICATION_STATUSES,
  PARTNER_CATEGORIES,
  PARTNER_REVIEW_STATUSES,
  partnerCategoryLabel,
} from '../config/partnerApplication.config.js';
import { isMetaCapiEnabled, sendEvent, userDataOf } from './metaCapi.service.js';
import { ApiError } from '../utils/ApiError.js';
import { now } from '../utils/clock.js';
import { csvCell } from '../utils/csv.js';
import logger from '../utils/logger.js';
import { createRazorpayOrder, confirmCapturedPayment } from './payment.service.js';
import { recordStrayPayment } from './refund.service.js';
import { getRazorpay } from './razorpayClient.js';
import { logActivity } from './activityLog.service.js';
import * as followUp from './applicationFollowUp.service.js';
import { employeeDirectory, employeesByCode, findByEmployeeId } from './adminTeam.service.js';

// "Choose your business" on the careers portal: a shop applying to become a Yulo coupon partner,
// with a ₹100 form fee — the same flow as a job application (services/jobApplication.service.js):
//
//   create   POST /api/careers/partner-applications — saved unpaid (pending_payment), a Razorpay
//            order opened, and an access token handed to the browser.
//   pay      POST …/:id/pay — a fresh Razorpay order for a retry.
//   verify   POST …/:id/verify — Checkout's three fields; or the payment webhook
//            (settleFromWebhook). Either makes it `new`, numbered YB-000001.
//
// The super admin's Partner Applications page works the leads: contacted → onboarded / rejected.

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmacHex = (payload, secret) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
const sameHex = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ── Form ──────────────────────────────────────────────────────────────────────

/** GET /api/careers/partner-form — the categories and the fee. */
export const formInfo = () => ({
  categories: PARTNER_CATEGORIES,
  feePaise: PARTNER_APPLICATION_FEE_PAISE,
  feeRupees: PARTNER_APPLICATION_FEE_PAISE / 100,
  maxEmployees: MAX_EMPLOYEES,
  states: INDIAN_STATES.map((s) => s.name),
});

// ── Views ─────────────────────────────────────────────────────────────────────

const categoryOf = (a) => partnerCategoryLabel(a.category, a.otherCategory);

/** What the applicant's browser sees. */
export const publicView = (a) => ({
  id: String(a._id),
  applicationNumber: a.applicationNumber ?? null,
  paid: a.payment?.status === 'paid',
  businessName: a.businessName,
  ownerName: a.ownerName,
  categoryLabel: categoryOf(a),
  feePaise: a.payment?.amountPaise ?? PARTNER_APPLICATION_FEE_PAISE,
  submittedAt: a.submittedAt ?? null,
});

/** A row in the admin list. */
export const adminListView = (a) => ({
  _id: String(a._id),
  applicationNumber: a.applicationNumber ?? null,
  businessName: a.businessName,
  category: a.category,
  otherCategory: a.otherCategory ?? null,
  categoryLabel: categoryOf(a),
  city: a.city,
  state: a.state ?? null,
  ownerName: a.ownerName,
  phone: a.phone,
  employees: a.employees,
  hasGst: a.hasGst,
  gstNumber: a.gstNumber ?? null,
  status: a.status,
  paid: a.payment?.status === 'paid',
  submittedAt: a.submittedAt ?? null,
  createdAt: a.createdAt,
  referenceId: a.referenceId ?? null,
  ...followUp.followUpView(a),
});

/** The full record for the admin detail screen. */
export const adminDetailView = (a) => ({
  ...adminListView(a),
  address: a.address,
  alternatePhone: a.alternatePhone ?? null,
  questions: a.questions ?? null,
  referenceSetBy: a.referenceSetBy ?? null,
  statusChangedAt: a.statusChangedAt ?? null,
  notes: (a.notes ?? [])
    .map((n) => ({ _id: String(n._id), text: n.text, status: n.status ?? null, by: n.by ? String(n.by) : null, at: n.at }))
    .reverse(),
  payment: {
    amountPaise: a.payment?.amountPaise ?? null,
    status: a.payment?.status ?? 'pending',
    razorpayPaymentId: a.payment?.razorpayPaymentId ?? null,
    confirmedVia: a.payment?.confirmedVia ?? null,
    paidAt: a.payment?.paidAt ?? null,
  },
});

// ── Create ────────────────────────────────────────────────────────────────────

/** `fields` is the controller's validated body. Returns { application, accessToken, razorpayOrder, paymentSimulated }. */
// A Reference ID must be the employee ID of a team account (Team & roles).
const UNKNOWN_REFERENCE = 'No Yulo team member has this Reference ID. Check it, or leave it empty.';
const checkedReference = async (referenceId) => {
  const code = String(referenceId ?? '').trim().toUpperCase();
  if (!code) return null;
  if (!(await findByEmployeeId(code))) {
    throw new ApiError(400, 'VALIDATION_ERROR', UNKNOWN_REFERENCE, { fieldErrors: { referenceId: [UNKNOWN_REFERENCE] } });
  }
  return code;
};

/** Adds referredBy ({ employeeId, name } or null) to viewed rows, from their referenceId. */
const withReferrers = async (views) => {
  const people = await employeesByCode(views.map((v) => v.referenceId));
  return views.map((v) => ({ ...v, referredBy: v.referenceId ? people.get(v.referenceId) ?? null : null }));
};

export const createApplication = async (fields, { adTracking = null } = {}) => {
  if (fields.category === 'other' && !fields.otherCategory) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tell us what kind of store it is', {
      fieldErrors: { otherCategory: ['Tell us what kind of store it is'] },
    });
  }
  // One live application per business mobile: a second paid one is refused up front, so nobody
  // pays the fee twice by mistake. A rejected business can apply again.
  const existing = await PartnerApplication.exists({ phone: fields.phone, 'payment.status': 'paid', status: { $ne: 'rejected' } });
  if (existing) {
    throw new ApiError(409, 'ALREADY_APPLIED', 'This mobile number has already applied — our team will call you');
  }

  const referenceId = await checkedReference(fields.referenceId);
  const accessToken = crypto.randomBytes(32).toString('hex');
  const application = await PartnerApplication.create({
    ...fields,
    referenceId,
    referenceSetBy: referenceId ? 'applicant' : null,
    otherCategory: fields.category === 'other' ? fields.otherCategory : null,
    gstNumber: fields.hasGst ? fields.gstNumber ?? null : null,
    status: 'pending_payment',
    accessTokenHash: sha256(accessToken),
    payment: { amountPaise: PARTNER_APPLICATION_FEE_PAISE, status: 'pending' },
    adTracking,
  });
  const razorpayOrder = await openOrder(application);
  return {
    application: publicView(application),
    accessToken,
    razorpayOrder,
    paymentSimulated: !razorpayOrder && paymentSimulationEnabled,
  };
};

const openOrder = async (application) => {
  const razorpayOrder = await createRazorpayOrder({
    amountPaise: application.payment.amountPaise,
    receipt: `partner_${application._id}`,
    notes: { kind: 'partner_application', applicationId: String(application._id) },
  });
  if (razorpayOrder) {
    await PartnerApplication.updateOne(
      { _id: application._id },
      { $set: { 'payment.razorpayOrderId': razorpayOrder.id }, $addToSet: { 'payment.razorpayOrderHistory': razorpayOrder.id } }
    );
  }
  return razorpayOrder;
};

// ── Access (no accounts: the token from create) ───────────────────────────────

const loadOwned = async (id, token) => {
  if (!mongoose.isValidObjectId(id) || typeof token !== 'string' || !token) {
    throw new ApiError(404, 'NOT_FOUND', 'Application not found');
  }
  const application = await PartnerApplication.findById(id).select('+accessTokenHash').lean();
  if (!application || !sameHex(application.accessTokenHash, sha256(token))) {
    throw new ApiError(404, 'NOT_FOUND', 'Application not found');
  }
  return application;
};

export const getOwned = async (id, token) => publicView(await loadOwned(id, token));

export const retryPayment = async (id, token) => {
  const application = await loadOwned(id, token);
  if (application.payment?.status === 'paid') throw new ApiError(409, 'ALREADY_PAID', 'The form fee is already paid');
  const razorpayOrder = await openOrder(application);
  return { application: publicView(application), razorpayOrder, paymentSimulated: !razorpayOrder && paymentSimulationEnabled };
};

// ── Payment ───────────────────────────────────────────────────────────────────

const orderIdsOf = (a) => new Set([a.payment?.razorpayOrderId, ...(a.payment?.razorpayOrderHistory ?? [])].filter(Boolean));

const refuse = async (application, { payment, reason }, kind = 'partner_application_payment_refused') => {
  logger.error({ partnerApplicationId: String(application._id), razorpayPaymentId: payment?.id, reason }, 'Partner application payment refused');
  if (payment?.status === 'captured') {
    await recordStrayPayment({ kind, payment, partnerApplicationId: application._id, reason });
  }
};

const formatNumber = (n) => `YB-${String(n).padStart(6, '0')}`;

const markPaid = async (application, payment, via) => {
  const number = formatNumber(await nextSequence('partner_application'));
  const at = now();
  const updated = await PartnerApplication.findOneAndUpdate(
    { _id: application._id, 'payment.status': 'pending' },
    {
      $set: {
        applicationNumber: number,
        status: 'new',
        statusChangedAt: at,
        submittedAt: at,
        'payment.status': 'paid',
        'payment.razorpayPaymentId': payment?.id ?? null,
        'payment.confirmedVia': via,
        'payment.paidAt': at,
        // Paid after an admin deleted it as unpaid: it comes back (applicationFollowUp.service.js).
        deletedAt: null,
        deletedBy: null,
      },
    },
    { new: true }
  ).lean();
  if (updated) {
    // The form fee's tax invoice (never fails the payment).
    await issueForSourceSafely('partner_application', updated._id);
    // Tell Meta about the sale (Conversions API) — in the background; never delays or fails the payment.
    reportPurchaseToMeta(updated._id).catch(() => {});
    return { application: updated };
  }
  const current = await PartnerApplication.findById(application._id).lean();
  if (payment?.id && current?.payment?.razorpayPaymentId !== payment.id) {
    await refuse(current, { payment: await withGatewayState(payment), reason: 'A second payment for an application already paid' }, 'partner_application_duplicate_payment');
    return { application: current, duplicate: true };
  }
  return { application: current };
};

// The same event_id as the careers site's browser Purchase (yulo_careers/src/screens/Submitted.jsx),
// so Meta counts the sale once.
export const metaPurchaseEventId = (id) => `partner_fee_${id}`;

const reportPurchaseToMeta = async (id) => {
  if (!isMetaCapiEnabled()) return null;
  const a = await PartnerApplication.findById(id).select('+adTracking').lean();
  if (!a) return null;
  return sendEvent({
    eventName: 'Purchase',
    eventId: metaPurchaseEventId(a._id),
    eventTime: a.payment?.paidAt ?? new Date(),
    sourceUrl: a.adTracking?.sourceUrl || 'https://yulo-career.vercel.app/business',
    userData: userDataOf({ phone: a.phone, name: a.ownerName, city: a.city, state: a.state, externalId: a._id, tracking: a.adTracking ?? {} }),
    customData: {
      currency: 'INR',
      value: (a.payment?.amountPaise ?? 0) / 100,
      content_name: 'Coupon partner application fee',
      content_category: categoryOf(a),
      order_id: a.applicationNumber ?? String(a._id),
    },
  });
};

const withGatewayState = async (payment) => {
  if (payment?.status) return payment;
  try {
    return (await getRazorpay()?.payments.fetch(payment.id)) ?? payment;
  } catch (err) {
    logger.error({ razorpayPaymentId: payment?.id, err: err?.error?.description ?? err?.message }, 'Could not fetch a duplicate partner application payment');
    return payment;
  }
};

const settle = async (application, payment, via) => {
  if (application.payment?.status === 'paid') {
    if (application.payment.razorpayPaymentId !== payment.id) {
      await refuse(application, { payment: await withGatewayState(payment), reason: 'A second payment for an application already paid' }, 'partner_application_duplicate_payment');
      return { application, duplicate: true };
    }
    return { application };
  }
  const result = await confirmCapturedPayment({
    paymentId: payment.id,
    razorpayOrderId: payment.order_id,
    expectedPaise: application.payment.amountPaise,
  });
  if (!result.ok) {
    await refuse(application, result);
    return { refused: true, reason: result.reason };
  }
  return markPaid(application, result.payment, via);
};

export const verifyPayment = async (id, token, body) => {
  const application = await loadOwned(id, token);
  if (!orderIdsOf(application).has(body.razorpay_order_id)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'This payment does not belong to this application');
  }
  if (!env.RAZORPAY_KEY_SECRET) throw new ApiError(503, 'PAYMENT_GATEWAY_UNAVAILABLE', 'Payment verification is not configured');
  const expected = hmacHex(`${body.razorpay_order_id}|${body.razorpay_payment_id}`, env.RAZORPAY_KEY_SECRET);
  if (!sameHex(expected, body.razorpay_signature)) {
    throw new ApiError(400, 'PAYMENT_VERIFICATION_FAILED', 'Payment signature verification failed');
  }
  const result = await settle(application, { id: body.razorpay_payment_id, order_id: body.razorpay_order_id }, 'verify');
  if (result.refused) throw new ApiError(400, 'PAYMENT_VERIFICATION_FAILED', 'This payment could not be accepted for this application');
  if (result.duplicate) throw new ApiError(409, 'ALREADY_PAID', 'This application was already paid — the second payment will be refunded');
  return publicView(result.application);
};

/** The payment webhook's branch for partner applications. False when the order isn't one. */
export const settleFromWebhook = async (payment) => {
  const application = await PartnerApplication.findOne({
    $or: [{ 'payment.razorpayOrderId': payment.order_id }, { 'payment.razorpayOrderHistory': payment.order_id }],
  }).lean();
  if (!application) return false;
  await settle(application, payment, 'webhook');
  return true;
};

export const isPartnerApplicationOrder = (razorpayOrderId) =>
  PartnerApplication.exists({
    $or: [{ 'payment.razorpayOrderId': razorpayOrderId }, { 'payment.razorpayOrderHistory': razorpayOrderId }],
  });

/** Local development only (ALLOW_PAYMENT_SIMULATION, never production). */
export const simulatePayment = async (id, token) => {
  if (!paymentSimulationEnabled) throw new ApiError(404, 'NOT_FOUND', 'Not found');
  const application = await loadOwned(id, token);
  if (application.payment?.status === 'paid') return publicView(application);
  const { application: updated } = await markPaid(application, null, 'simulation');
  return publicView(updated);
};

// ── Admin ─────────────────────────────────────────────────────────────────────

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const listFilter = ({ q, category, status, city, called, interest, reference } = {}) => {
  const filter = followUp.followUpFilter({ called, interest });
  // Referred by: 'any' (has a Reference ID), 'none' (no Reference ID) or one employee ID.
  if (reference === 'any') filter.referenceId = { $type: 'string' };
  else if (reference === 'none') filter.referenceId = null;
  else if (reference) filter.referenceId = String(reference).trim().toUpperCase();
  if (status) filter.status = status;
  if (category) filter.category = category;
  if (city) filter.city = new RegExp(`^${escapeRegex(city.trim())}`, 'i');
  if (q?.trim()) {
    const text = q.trim();
    const digits = text.replace(/\D/g, '');
    const or = [
      { businessName: new RegExp(escapeRegex(text), 'i') },
      { ownerName: new RegExp(escapeRegex(text), 'i') },
      { applicationNumber: new RegExp(`^${escapeRegex(text)}`, 'i') },
      { referenceId: new RegExp(`^${escapeRegex(text)}`, 'i') },
    ];
    if (digits.length >= 3) or.push({ phone: new RegExp(escapeRegex(digits)) }, { alternatePhone: new RegExp(escapeRegex(digits)) });
    filter.$or = or;
  }
  return filter;
};

const fullFilter = async (filters) => ({ ...listFilter(filters), ...(await followUp.duplicatePhoneFilter(PartnerApplication, filters.duplicate)) });

// The detail with the other applications that use the same owner mobile number.
const detailOut = async (a) => {
  const samePhone = await followUp.samePhoneOthers(PartnerApplication, a, (o) => ({ name: o.businessName, label: o.ownerName }));
  const [view] = await withReferrers([adminDetailView(a)]);
  return { ...view, samePhoneCount: samePhone.length, samePhone };
};

/** GET /api/admin/partner-applications — newest first, with counts per status. */
export const adminList = async ({ page = 1, limit = 20, ...filters }) => {
  const p = Math.max(1, Number.parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
  const filter = await fullFilter(filters);
  const [rows, total, counts] = await Promise.all([
    PartnerApplication.find(filter).sort({ submittedAt: -1, createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
    PartnerApplication.countDocuments(filter),
    PartnerApplication.aggregate([{ $match: await fullFilter({ ...filters, status: undefined }) }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const byStatus = Object.fromEntries(PARTNER_APPLICATION_STATUSES.map((s) => [s, 0]));
  for (const c of counts) byStatus[c._id] = c.n;
  const applications = await withReferrers(await followUp.withSamePhoneCounts(PartnerApplication, rows, adminListView));
  return { applications, employees: await employeeDirectory(), total, page: p, pages: Math.ceil(total / l), counts: byStatus, categories: PARTNER_CATEGORIES };
};

const loadForAdmin = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'NOT_FOUND', 'Application not found');
  const a = await PartnerApplication.findOne({ _id: id, deletedAt: null }).lean();
  if (!a) throw new ApiError(404, 'NOT_FOUND', 'Application not found');
  return a;
};

export const adminDetail = async (id) => detailOut(await loadForAdmin(id));

/** PATCH …/:id/status { status, note? } — only paid applications move through review. */
export const setStatus = async (id, adminId, { status, note }) => {
  if (!PARTNER_REVIEW_STATUSES.includes(status)) throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown status');
  const a = await loadForAdmin(id);
  if (a.payment?.status !== 'paid') throw new ApiError(409, 'NOT_PAID', 'The form fee is not paid yet');
  const set = { status, statusChangedAt: now() };
  const push = note?.trim() ? { notes: { text: note.trim(), status, by: adminId, at: now() } } : null;
  const updated = await PartnerApplication.findByIdAndUpdate(id, { $set: set, ...(push ? { $push: push } : {}) }, { new: true }).lean();
  await logActivity({ adminId, action: 'PARTNER_APPLICATION_STATUS', targetType: 'partner_application', targetId: id, metadata: { from: a.status, to: status } });
  return detailOut(updated);
};

/** POST …/:id/notes { text } */
export const addNote = async (id, adminId, text) => {
  const clean = String(text ?? '').trim();
  if (!clean) throw new ApiError(400, 'VALIDATION_ERROR', 'Write a note');
  await loadForAdmin(id);
  const updated = await PartnerApplication.findByIdAndUpdate(
    id,
    { $push: { notes: { text: clean.slice(0, 2000), by: adminId, at: now() } } },
    { new: true }
  ).lean();
  return detailOut(updated);
};

/** PATCH …/:id/reference { referenceId } — super admin adds, changes or (null / "") clears it. */
export const setReference = async (id, adminId, referenceId) => {
  const a = await loadForAdmin(id);
  const code = await checkedReference(referenceId);
  const updated = await PartnerApplication.findByIdAndUpdate(
    id,
    { $set: { referenceId: code, referenceSetBy: code ? 'admin' : null } },
    { new: true }
  ).lean();
  await logActivity({ adminId, action: 'PARTNER_APPLICATION_REFERENCE', targetType: 'partner_application', targetId: id, metadata: { from: a.referenceId ?? null, to: code } });
  return detailOut(updated);
};

/** GET …/export.csv — the filtered list. */
export const exportCsv = async (filters) => {
  const rows = await PartnerApplication.find(await fullFilter(filters)).sort({ submittedAt: -1, createdAt: -1 }).limit(5000).lean();
  const counted = new Map((await followUp.withSamePhoneCounts(PartnerApplication, rows, (a) => ({ id: String(a._id) }))).map((r) => [r.id, r.samePhoneCount]));
  const people = await employeesByCode(rows.map((a) => a.referenceId));
  const header = [
    'Application No', 'Submitted', 'Business Name', 'Category', 'Address', 'City', 'State', 'GST', 'GST Number', 'Employees',
    'Owner Name', 'Owner Mobile', 'Alternate Mobile', 'Questions', 'Status', 'Fee Paid', 'Called', 'Interest',
    'Number Already Exists', 'Reference ID', 'Referred By',
  ];
  const lines = rows.map((a) =>
    [
      a.applicationNumber ?? '', a.submittedAt ? a.submittedAt.toISOString() : '', a.businessName, categoryOf(a), a.address,
      a.city, a.state ?? '', a.hasGst ? 'Yes' : 'No', a.gstNumber ?? '', a.employees, a.ownerName, a.phone, a.alternatePhone ?? '', a.questions ?? '',
      a.status, a.payment?.status === 'paid' ? 'Yes' : 'No',
      a.followUp?.calledAt ? 'Yes' : 'No', INTEREST_LABEL[a.followUp?.interest] ?? '',
      counted.get(String(a._id)) ? `Yes (${counted.get(String(a._id)) + 1} applications)` : 'No',
      a.referenceId ?? '', a.referenceId ? people.get(a.referenceId)?.name ?? '(no such employee now)' : '',
    ].map(csvCell).join(',')
  );
  return [header.map(csvCell).join(','), ...lines].join('\r\n');
};

const MODEL = PartnerApplication;
const TARGET = 'partner_application';
const INTEREST_LABEL = { interested: 'Interested', not_interested: 'Not interested' };

// ── Follow-up: called, interested / not, delete unpaid (services/applicationFollowUp.service.js) ──

/** POST …/:id/call { called } */
export const markCalled = async (id, adminId, called) => detailOut(await followUp.setCalled(MODEL, id, adminId, called));

/** PATCH …/:id/interest { interest } */
export const setInterest = async (id, adminId, interest) => detailOut(await followUp.setInterest(MODEL, id, adminId, interest));

/** DELETE …/:id — only while the fee is unpaid. */
export const deleteApplication = (id, adminId) => followUp.deleteUnpaid(MODEL, id, adminId, TARGET);
