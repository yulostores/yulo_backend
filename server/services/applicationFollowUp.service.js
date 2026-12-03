import mongoose from 'mongoose';
import { ApiError } from '../utils/ApiError.js';
import { now } from '../utils/clock.js';
import { logActivity } from './activityLog.service.js';

// The super admin's follow-up on careers-portal entries — job applications
// (services/jobApplication.service.js) and seller applications ("Choose your business",
// services/partnerApplication.service.js) work the same way:
//
//   called      the Call button marks the entry called (green) — a reminder, can be undone. It
//               doesn't dial: it only records that the applicant was called.
//   marked      job applications only: Mark / Marked (amber), a free flag to pick entries out
//   interest    interested (blue) / not interested (red) / not set
//   delete      only an entry whose ₹100 fee is unpaid. Hidden, not erased (deletedAt): if the
//               applicant still pays from a tab left open, the payment lands on it and brings it
//               back as paid — the money is never orphaned.

export const INTERESTS = ['interested', 'not_interested'];

/** The fields both application models carry. */
export const followUpSchemaFields = {
  followUp: {
    calledAt: { type: Date, default: null },
    calledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Job applications only (seller applications never set it).
    markedAt: { type: Date, default: null },
    markedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    interest: { type: String, enum: [...INTERESTS, null], default: null },
    interestAt: { type: Date, default: null },
    interestBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  deletedAt: { type: Date, default: null },
  deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
};

export const followUpView = (a) => ({
  called: !!a.followUp?.calledAt,
  calledAt: a.followUp?.calledAt ?? null,
  interest: a.followUp?.interest ?? null,
});

/** Mongo conditions for the list filters: called 'yes' | 'no', interest 'interested' | 'not_interested' | 'none'. */
export const followUpFilter = ({ called, interest } = {}) => {
  const filter = { deletedAt: null };
  if (called === 'yes') filter['followUp.calledAt'] = { $ne: null };
  if (called === 'no') filter['followUp.calledAt'] = null;
  if (interest === 'none') filter['followUp.interest'] = null;
  else if (INTERESTS.includes(interest)) filter['followUp.interest'] = interest;
  return filter;
};

const load = async (Model, id) => {
  const doc = mongoose.isValidObjectId(id) ? await Model.findOne({ _id: id, deletedAt: null }).lean() : null;
  if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Application not found');
  return doc;
};

/** Job applications' Mark / Marked: the view fields and the list filter ('yes' | 'no'). */
export const markedView = (a) => ({ marked: !!a.followUp?.markedAt, markedAt: a.followUp?.markedAt ?? null });
export const markedFilter = (marked) =>
  marked === 'yes' ? { 'followUp.markedAt': { $ne: null } } : marked === 'no' ? { 'followUp.markedAt': null } : {};

/** Mark (or unmark). Returns the updated document. */
export const setMarked = async (Model, id, adminId, marked) => {
  await load(Model, id);
  const set = marked
    ? { 'followUp.markedAt': now(), 'followUp.markedBy': adminId }
    : { 'followUp.markedAt': null, 'followUp.markedBy': null };
  return Model.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
};

/** Mark called (or undo). Returns the updated document. */
export const setCalled = async (Model, id, adminId, called) => {
  await load(Model, id);
  const set = called
    ? { 'followUp.calledAt': now(), 'followUp.calledBy': adminId }
    : { 'followUp.calledAt': null, 'followUp.calledBy': null };
  return Model.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
};

/** interested / not_interested / null (clear). Returns the updated document. */
export const setInterest = async (Model, id, adminId, interest) => {
  await load(Model, id);
  return Model.findByIdAndUpdate(
    id,
    { $set: { 'followUp.interest': interest, 'followUp.interestAt': interest ? now() : null, 'followUp.interestBy': interest ? adminId : null } },
    { new: true }
  ).lean();
};

/** Delete an unpaid entry (hidden — see the top of this file). */
export const deleteUnpaid = async (Model, id, adminId, targetType) => {
  await load(Model, id);
  const deleted = await Model.findOneAndUpdate(
    { _id: id, deletedAt: null, 'payment.status': { $ne: 'paid' } },
    { $set: { deletedAt: now(), deletedBy: adminId } },
    { new: true }
  ).lean();
  if (!deleted) throw new ApiError(409, 'ALREADY_PAID', 'This application has paid the form fee, so it cannot be deleted');
  await logActivity({ adminId, action: `${targetType}_deleted`, targetType, targetId: deleted._id, metadata: {} });
  return { deleted: true };
};

// ── Same mobile number on several entries ─────────────────────────────────────
//
// Anyone may apply more than once with one mobile number; the super admin just sees it: each list
// row carries samePhoneCount (how many OTHER entries — paid or not, deleted ones left out — use this
// number), the detail lists those entries, and the list can be filtered to them (duplicate 'yes' |
// 'no').

/** phone → how many entries (deleted left out) use it, for the given numbers. */
const phoneTotals = async (Model, phones) => {
  const list = [...new Set(phones.filter(Boolean))];
  if (!list.length) return new Map();
  const rows = await Model.aggregate([
    { $match: { phone: { $in: list }, deletedAt: null } },
    { $group: { _id: '$phone', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
};

/** Adds samePhoneCount (other entries with the same number) to each viewed row. */
export const withSamePhoneCounts = async (Model, docs, view) => {
  const totals = await phoneTotals(Model, docs.map((d) => d.phone));
  return docs.map((d) => ({ ...view(d), samePhoneCount: Math.max(0, (totals.get(d.phone) ?? 1) - 1) }));
};

/** The other entries with this entry's number, newest first (at most 20), shaped by `view`. */
export const samePhoneOthers = async (Model, doc, view) => {
  const others = await Model.find({ phone: doc.phone, deletedAt: null, _id: { $ne: doc._id } })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();
  return others.map((o) => ({
    id: String(o._id),
    applicationNumber: o.applicationNumber ?? null,
    paid: o.payment?.status === 'paid',
    status: o.status,
    createdAt: o.createdAt,
    submittedAt: o.submittedAt ?? null,
    ...view(o),
  }));
};

/** List filter: 'yes' → only numbers used by more than one entry, 'no' → only numbers used once. */
export const duplicatePhoneFilter = async (Model, duplicate) => {
  if (duplicate !== 'yes' && duplicate !== 'no') return {};
  const phones = (
    await Model.aggregate([
      { $match: { deletedAt: null } },
      { $group: { _id: '$phone', n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ])
  ).map((r) => r._id);
  return { phone: duplicate === 'yes' ? { $in: phones } : { $nin: phones } };
};
