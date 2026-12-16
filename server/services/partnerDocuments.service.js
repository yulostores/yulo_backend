// Rider document review: what blocks an approval, what a rejected document does to the rider,
// what a re-upload does, the admin's "Documents to check" queue, and the sweep that takes riders
// offline when a re-upload deadline passes. Rules: config/partnerDocuments.config.js.

import DeliveryPartner from '../models/DeliveryPartner.js';
import {
  DOCUMENT_LABELS,
  DOCUMENT_TYPES,
  NON_WORKING_WEEKDAYS,
  REUPLOAD_WORKING_DAYS,
  documentRequirementList,
  isDocumentRequired,
  requiredDocumentTypes,
} from '../config/partnerDocuments.config.js';
import { notifyPartner } from './partnerInbox.service.js';
import { ApiError } from '../utils/ApiError.js';
import logger from '../utils/logger.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const labelOf = (type) => DOCUMENT_LABELS[type] ?? type;
// Required for this rider (per-rider admin choice, else the default).
const isRequired = (partner, type) => isDocumentRequired(partner, type);
// Rejected required documents of this rider that carry a re-upload deadline.
const lateRequired = (partner, now = null) =>
  (partner.documents ?? []).filter(
    (d) =>
      isRequired(partner, d.type) &&
      d.status === 'rejected' &&
      d.reuploadBy &&
      (now === null || new Date(d.reuploadBy) <= now)
  );

export const prettyDeadline = (d) =>
  new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/**
 * The end (23:59:59.999 India time) of the Nth working day after `from`'s India date. Sundays
 * don't count: rejected on a Thursday with 3 days → Friday, Saturday, Monday → Monday night.
 */
export const reuploadDeadline = (from = new Date(), workingDays = REUPLOAD_WORKING_DAYS) => {
  // Midnight of the India date, expressed as a UTC instant of that wall-clock time.
  const istMidnight = Math.floor((from.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS;
  let day = istMidnight;
  let counted = 0;
  while (counted < workingDays) {
    day += DAY_MS;
    if (!NON_WORKING_WEEKDAYS.includes(new Date(day).getUTCDay())) counted += 1;
  }
  return new Date(day + DAY_MS - 1 - IST_OFFSET_MS);
};

/**
 * The required documents standing in the way of approval: missing, still pending, or rejected.
 * Empty when the account can be approved. Optional documents (per rider) never block.
 */
export const blockingDocuments = (partner) => {
  const blocking = [];
  for (const type of requiredDocumentTypes(partner)) {
    const doc = (partner.documents ?? []).find((d) => d.type === type);
    if (!doc) blocking.push({ type, label: labelOf(type), status: 'missing' });
    else if (doc.status !== 'verified') blocking.push({ type, label: labelOf(type), status: doc.status ?? 'pending' });
  }
  return blocking;
};

/** Throws 409 DOCUMENTS_NOT_VERIFIED, listing them, unless every required document is verified. */
export const assertDocumentsVerified = (partner) => {
  const blocking = blockingDocuments(partner);
  if (blocking.length) {
    throw new ApiError(
      409,
      'DOCUMENTS_NOT_VERIFIED',
      `Verify every required document first: ${blocking.map((b) => `${b.label} (${b.status})`).join(', ')}`,
      { blocking }
    );
  }
};

/**
 * Marks one document verified or rejected. A rejection needs a reason, saved on the document and
 * sent to the rider (inbox + push). What else a rejection does (`outcome`):
 *   'deadline'     a required document of an approved rider: they keep working and must upload a
 *                  new one within 3 working days (`reuploadBy`), or go offline (pauseOverdue);
 *   'resubmission' a required document of an account still under review: it goes back to the
 *                  rider (resubmission_required);
 *   'none'         a document that is optional for this rider, or an account in any other state.
 * `adminId` is null for a system decision.
 */
export const reviewDocument = async ({ partnerId, docType, status, reason = null, adminId = null, now = new Date() }) => {
  if (status === 'rejected' && !reason?.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'A reason is required to reject a document');
  }
  const partner = await DeliveryPartner.findById(partnerId);
  if (!partner) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
  const doc = partner.documents.find((d) => d.type === docType);
  if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner or document not found');

  const label = labelOf(docType);
  doc.status = status;
  doc.reviewedAt = now;
  doc.reviewedBy = adminId;
  doc.rejectionReason = status === 'rejected' ? reason.trim() : null;
  doc.reuploadBy = null;

  let outcome = 'none';
  if (status === 'rejected' && isRequired(partner, docType)) {
    if (partner.verificationStatus === 'approved') {
      outcome = 'deadline';
      doc.reuploadBy = reuploadDeadline(now);
    } else if (partner.verificationStatus === 'under_review') {
      outcome = 'resubmission';
      partner.verificationStatus = 'resubmission_required';
      partner.verificationNotes = `${label}: ${doc.rejectionReason}`;
    }
  }
  await partner.save();

  if (status === 'rejected') {
    const next =
      outcome === 'deadline'
        ? `Upload a new one from Profile > Documents by ${prettyDeadline(doc.reuploadBy)} to keep taking orders.`
        : 'Please upload a new one from Profile > Documents.';
    await notifyPartner(partner._id, {
      category: 'account',
      type: 'document_rejected',
      title: `${label} rejected`,
      body: `Reason: ${doc.rejectionReason}. ${next}`,
      data: { docType, ...(doc.reuploadBy ? { reuploadBy: doc.reuploadBy.toISOString() } : {}) },
    });
  }

  return { partner, outcome, reuploadBy: doc.reuploadBy };
};

/**
 * Applies a rider's upload to the (unsaved) partner. `replaced` is the documents the upload
 * replaced. An approved rider stays approved (the new file waits in the admin's queue). Once no
 * required document is still rejected:
 *   - a rider taken offline for a missed deadline gets their approval back (`restored`) — they
 *     keep working while the new file is checked;
 *   - an account sent back during review goes back to review (`backToReview`).
 */
export const applyRiderUpload = (partner, replaced, now = new Date()) => {
  partner.documentsChangedAt = now;
  const stillRejected = partner.documents.some((d) => isRequired(partner, d.type) && d.status === 'rejected');
  if (stillRejected) return { restored: false, backToReview: false };

  if (partner.pausedForDocuments && partner.verificationStatus === 'resubmission_required') {
    partner.verificationStatus = 'approved';
    partner.pausedForDocuments = false;
    partner.verificationNotes = null;
    return { restored: true, backToReview: false };
  }
  const replacedRejected = replaced.some((d) => d.status === 'rejected');
  if (partner.verificationStatus === 'resubmission_required' && replacedRejected) {
    partner.verificationStatus = 'under_review';
    return { restored: false, backToReview: true };
  }
  return { restored: false, backToReview: false };
};

// Which documents are required differs per rider, so the database query matches any rejected
// document with a deadline and the rider's own rules are applied in code (lateRequired).
const overdueMatch = (now) => ({
  $elemMatch: { status: 'rejected', reuploadBy: { $ne: null, $lte: now } },
});

/**
 * Takes offline every approved rider whose re-upload deadline for a required document has
 * passed: the account becomes resubmission_required (pausedForDocuments), an 'active' rider goes
 * 'inactive' (a 'busy' one finishes the delivery first; no new orders reach them), and the rider
 * is told why. Each rider is claimed with a conditional update, so two server instances never
 * pause or message twice. A rejected document that is optional for the rider never pauses them.
 */
export const pauseOverdue = async (now = new Date()) => {
  const candidates = await DeliveryPartner.find({ verificationStatus: 'approved', documents: overdueMatch(now) })
    .select('_id documents documentRequirements')
    .lean();
  let paused = 0;
  for (const candidate of candidates) {
    const { _id } = candidate;
    if (!lateRequired(candidate, now).length) continue;
    try {
      const rider = await DeliveryPartner.findOneAndUpdate(
        { _id, verificationStatus: 'approved', documents: overdueMatch(now) },
        { $set: { verificationStatus: 'resubmission_required', pausedForDocuments: true } },
        { new: true }
      );
      if (!rider) continue;
      const late = lateRequired(rider).map((d) => labelOf(d.type));
      rider.verificationNotes = `Re-upload deadline passed: ${late.join(', ')}`;
      if (rider.status === 'active') rider.status = 'inactive';
      await rider.save();
      await notifyPartner(rider._id, {
        category: 'account',
        type: 'document_overdue',
        title: 'You’re offline until you upload your documents',
        body: `The time to replace your ${late.join(', ')} has run out. Upload a new one from Profile > Documents and you can go online again straight away.`,
      });
      paused += 1;
    } catch (err) {
      logger.error({ err, partnerId: _id }, 'Could not pause rider for an overdue document');
    }
  }
  return { paused };
};

/**
 * Gives approval back to riders who were taken offline for a missed deadline but no longer have
 * a rejected required document, because an admin made that document optional for them (or the
 * default changed). Runs with the overdue sweep and after an admin changes a rider's rules.
 */
export const releaseUnblocked = async ({ partnerId = null } = {}) => {
  const filter = { verificationStatus: 'resubmission_required', pausedForDocuments: true };
  if (partnerId) filter._id = partnerId;
  const candidates = await DeliveryPartner.find(filter).select('_id documents documentRequirements').lean();
  let released = 0;
  for (const candidate of candidates) {
    const blocked = (candidate.documents ?? []).some((d) => isRequired(candidate, d.type) && d.status === 'rejected');
    if (blocked) continue;
    const rider = await DeliveryPartner.findOneAndUpdate(
      { _id: candidate._id, verificationStatus: 'resubmission_required', pausedForDocuments: true },
      { $set: { verificationStatus: 'approved', pausedForDocuments: false, verificationNotes: null } },
      { new: true }
    );
    if (!rider) continue;
    released += 1;
    await notifyPartner(rider._id, {
      category: 'account',
      type: 'document_unpaused',
      title: 'You can go online again',
      body: 'The document you were asked to replace is no longer required. You can take orders again.',
    });
  }
  return { released };
};

/**
 * Admin sets which documents are required for one rider. `changes` maps a document type to true
 * (required), false (optional) or null (back to the default). What follows for this rider:
 *   - a rejected document that becomes optional loses its re-upload deadline, and a rider who
 *     was taken offline for it gets their approval back;
 *   - a rejected document that becomes required for an approved rider gets the usual 3 working
 *     day deadline, and the rider is told.
 * An account still under review simply can't be approved until every required document is
 * verified (blockingDocuments).
 */
export const setDocumentRequirements = async ({ partnerId, changes, now = new Date() }) => {
  const partner = await DeliveryPartner.findById(partnerId);
  if (!partner) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');

  const before = Object.fromEntries(DOCUMENT_TYPES.map((t) => [t, isRequired(partner, t)]));
  for (const [type, value] of Object.entries(changes)) {
    partner.set(`documentRequirements.${type}`, value);
  }

  const nowRequired = [];
  for (const doc of partner.documents) {
    const required = isRequired(partner, doc.type);
    if (doc.status !== 'rejected' || required === before[doc.type]) continue;
    if (!required) {
      doc.reuploadBy = null;
    } else if (partner.verificationStatus === 'approved' && !doc.reuploadBy) {
      doc.reuploadBy = reuploadDeadline(now);
      nowRequired.push(doc);
    }
  }
  await partner.save();

  for (const doc of nowRequired) {
    await notifyPartner(partner._id, {
      category: 'account',
      type: 'document_rejected',
      title: `${labelOf(doc.type)} needed`,
      body: `Your ${labelOf(doc.type)} is now required and the one we have was rejected${
        doc.rejectionReason ? ` (${doc.rejectionReason})` : ''
      }. Upload a new one from Profile > Documents by ${prettyDeadline(doc.reuploadBy)} to keep taking orders.`,
      data: { docType: doc.type, reuploadBy: doc.reuploadBy.toISOString() },
    });
  }
  const { released } = await releaseUnblocked({ partnerId: partner._id });

  const fresh = released ? await DeliveryPartner.findById(partner._id) : partner;
  return { partner: fresh, requirements: documentRequirementList(fresh), released: released > 0 };
};

const QUEUE_FIELDS =
  'fullName phone verificationStatus status pausedForDocuments documents documentRequirements documentsChangedAt updatedAt';
const QUEUE_LIMIT = 200;
// Narrowed in code to documents that are required for the rider (lateRequired).
const waitingFilter = () => ({
  verificationStatus: { $in: ['approved', 'resubmission_required'] },
  documents: { $elemMatch: { status: 'rejected', reuploadBy: { $ne: null } } },
});
const findWaiting = async (fields) =>
  (await DeliveryPartner.find(waitingFilter()).select(fields).lean()).filter((p) => lateRequired(p).length);

/** Counts for the admin's badge and riders list. */
export const reviewSummary = async () => {
  const [toCheck, rejected, attention, waiting] = await Promise.all([
    DeliveryPartner.countDocuments({ 'documents.status': 'pending' }),
    DeliveryPartner.countDocuments({ 'documents.status': 'rejected' }),
    DeliveryPartner.countDocuments({ 'documents.status': { $in: ['pending', 'rejected'] } }),
    findWaiting('_id documents documentRequirements'),
  ]);
  return { toCheck, rejected, attention, waitingReupload: waiting.length };
};

/**
 * The admin's "Documents to check" page: riders with an uploaded document nobody has checked yet
 * (newest upload first), and riders with a rejected required document waiting to be replaced
 * (earliest deadline first; `overdue` once it has passed and they were taken offline).
 */
export const reviewQueue = async (now = new Date()) => {
  const [toCheckRows, waitingRows] = await Promise.all([
    DeliveryPartner.find({ 'documents.status': 'pending' })
      .select(QUEUE_FIELDS)
      .sort({ documentsChangedAt: -1, updatedAt: -1 })
      .limit(QUEUE_LIMIT)
      .lean(),
    findWaiting(QUEUE_FIELDS),
  ]);
  const toCheck = toCheckRows.map((p) => ({
    ...p,
    pendingDocuments: p.documents
      .filter((d) => d.status === 'pending')
      .map((d) => ({ type: d.type, label: labelOf(d.type), uploadedAt: d.uploadedAt })),
  }));
  const waiting = waitingRows
    .map((p) => {
      const rejected = lateRequired(p);
      const reuploadBy = rejected.map((d) => new Date(d.reuploadBy)).sort((a, b) => a - b)[0];
      return {
        ...p,
        rejectedDocuments: rejected.map((d) => ({ type: d.type, label: labelOf(d.type), reason: d.rejectionReason, reuploadBy: d.reuploadBy })),
        reuploadBy,
        overdue: reuploadBy <= now,
      };
    })
    .sort((a, b) => a.reuploadBy - b.reuploadBy)
    .slice(0, QUEUE_LIMIT);
  return { toCheck, waiting };
};
