// The rider's in-app inbox (models/PartnerNotification.js) and the one way to notify a rider of
// something worth keeping: notifyPartner stores the message, then pushes it to the phone.
//
// Like push.service.js this never throws — a notification that fails must not fail the payout,
// decision or cancellation it reports.

import mongoose from 'mongoose';
import PartnerNotification from '../models/PartnerNotification.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { pushToPartner } from './push.service.js';
import { ApiError } from '../utils/ApiError.js';
import logger from '../utils/logger.js';

// Which of the rider's push switches (DeliveryPartner.notificationPreferences) governs each
// inbox category. The inbox entry is written either way.
const PUSH_KIND = {
  orders: 'orders',
  payments: 'payments',
  account: 'appUpdates',
  crew: 'promotions',
  announcements: 'appUpdates',
};

const stringData = (data = {}) =>
  Object.fromEntries(Object.entries(data).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));

/**
 * Stores a message in the rider's inbox and pushes it to their phone.
 * Resolves to the stored notification, or null if it could not be stored.
 */
export const notifyPartner = async (partnerId, { category, type, title, body = '', data = {}, sentBy = null, push = true }) => {
  try {
    const doc = await PartnerNotification.create({
      partnerId,
      category,
      type,
      title,
      body,
      data: stringData(data),
      sentBy,
    });
    if (push) {
      void pushToPartner(partnerId, {
        title,
        body,
        data: { ...stringData(data), type, notificationId: String(doc._id) },
        kind: PUSH_KIND[category] ?? 'appUpdates',
      });
    }
    return doc.toObject();
  } catch (err) {
    logger.warn({ err, partnerId, type }, 'Rider notification failed');
    return null;
  }
};

const MAX_LIMIT = 50;

/** Newest first; `before` is the createdAt of the last entry already shown (cursor). */
export const listInbox = async (partnerId, { limit = 20, before = null, unreadOnly = false } = {}) => {
  const n = Math.min(Math.max(Number(limit) || 20, 1), MAX_LIMIT);
  const filter = { partnerId };
  if (before) {
    const d = new Date(before);
    if (Number.isNaN(d.getTime())) throw new ApiError(400, 'VALIDATION_ERROR', 'before must be a date');
    filter.createdAt = { $lt: d };
  }
  if (unreadOnly) filter.readAt = null;

  const [rows, unreadCount] = await Promise.all([
    PartnerNotification.find(filter).sort({ createdAt: -1 }).limit(n + 1).select('-sentBy -__v').lean(),
    PartnerNotification.countDocuments({ partnerId, readAt: null }),
  ]);
  const hasMore = rows.length > n;
  const notifications = rows.slice(0, n);
  return {
    notifications,
    unreadCount,
    nextCursor: hasMore ? notifications[notifications.length - 1].createdAt : null,
  };
};

export const unreadCount = (partnerId) => PartnerNotification.countDocuments({ partnerId, readAt: null });

/** Marks the given ids read, or every unread entry when `ids` is empty. Returns the new unread count. */
export const markRead = async (partnerId, ids = []) => {
  const filter = { partnerId, readAt: null };
  if (ids.length) {
    if (!ids.every((id) => mongoose.isValidObjectId(id))) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid notification id');
    filter._id = { $in: ids };
  }
  const res = await PartnerNotification.updateMany(filter, { $set: { readAt: new Date() } });
  return { updated: res.modifiedCount, unreadCount: await unreadCount(partnerId) };
};

/**
 * A message typed by an admin: to the given riders, or to every approved rider when
 * `partnerIds` is empty. Returns how many inboxes it reached.
 */
export const sendAdminMessage = async ({ partnerIds = [], title, body, adminId }) => {
  const filter = partnerIds.length
    ? { _id: { $in: partnerIds } }
    : { verificationStatus: 'approved', status: { $ne: 'suspended' } };
  const riders = await DeliveryPartner.find(filter).select('_id').lean();
  let sent = 0;
  for (const r of riders) {
    const doc = await notifyPartner(r._id, { category: 'announcements', type: 'admin_message', title, body, sentBy: adminId });
    if (doc) sent += 1;
  }
  return { sent, requested: partnerIds.length || riders.length };
};
