// Crew: a rider's friends and the Top 10 board (rider app Crew screen; client decision
// 2026-12-07: build friends + Top 10 for real; "Yulo rewards" stays UI-only for now).
//
// Counts are DELIVERED orders only (Order.deliveryAssignment.status 'delivered'), today and this
// week in the settlement time zone — the same periods the Earnings screen uses.
//
// Privacy:
//  - Other riders are shown by first name + last initial ("Suresh M."), never phone or full name.
//  - A rider who turns "Share my stats" off (crewShareStats) is left off the Top 10 for everyone
//    else, and friends see them without counts. They still see their own rank.
//  - Search finds a rider only by their exact 10-digit phone or their crew code, and only
//    approved, active riders.

import crypto from 'crypto';
import mongoose from 'mongoose';
import DeliveryPartner from '../models/DeliveryPartner.js';
import CrewFriendship, { pairKeyOf } from '../models/CrewFriendship.js';
import Order from '../models/Order.js';
import { ApiError } from '../utils/ApiError.js';
import { getPeriod } from './payout.service.js';
import { isLocationFresh } from './geo.service.js';
import { notifyPartner } from './partnerInbox.service.js';

export const MAX_FRIENDS = 50;
export const MAX_PENDING_SENT = 20;
const BOARD_SIZE = 10;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

const oid = (id) => new mongoose.Types.ObjectId(String(id));

// "Suresh Mehta Kumar" → "Suresh K."
export const displayName = (fullName) => {
  const parts = String(fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Yulo rider';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

export const initialsOf = (fullName) =>
  String(fullName ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || '?';

// IST calendar day, for one-cheer-a-day.
const dayKey = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const newCode = () => {
  const bytes = crypto.randomBytes(6);
  return 'Y' + Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
};

/** The rider's crew code, created on first use. */
export const ensureCrewCode = async (partnerId) => {
  const p = await DeliveryPartner.findById(partnerId).select('crewCode').lean();
  if (!p) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
  if (p.crewCode) return p.crewCode;
  for (let i = 0; i < 5; i += 1) {
    const code = newCode();
    try {
      const res = await DeliveryPartner.updateOne({ _id: partnerId, crewCode: null }, { $set: { crewCode: code } });
      if (res.modifiedCount) return code;
      const again = await DeliveryPartner.findById(partnerId).select('crewCode').lean();
      if (again?.crewCode) return again.crewCode;
    } catch (err) {
      if (err?.code !== 11000) throw err; // duplicate code: try another
    }
  }
  throw new ApiError(500, 'CREW_CODE_FAILED', 'Could not create a crew code, try again');
};

/** Delivered counts today and this week, per rider: Map<id, { today, week, lastDeliveredAt }>. */
const countsFor = async (partnerIds = null) => {
  const [today, week] = await Promise.all([getPeriod('today'), getPeriod('weekly')]);
  const from = today.start < week.start ? today.start : week.start;
  const match = {
    type: 'delivery',
    'deliveryAssignment.status': 'delivered',
    deliveredAt: { $gte: from, $lte: new Date() },
  };
  if (partnerIds) match['deliveryAssignment.partnerId'] = { $in: partnerIds.map(oid) };
  const rows = await Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$deliveryAssignment.partnerId',
        week: { $sum: { $cond: [{ $gte: ['$deliveredAt', week.start] }, 1, 0] } },
        today: { $sum: { $cond: [{ $gte: ['$deliveredAt', today.start] }, 1, 0] } },
        lastDeliveredAt: { $max: '$deliveredAt' },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), { today: r.today, week: r.week, lastDeliveredAt: r.lastDeliveredAt }]));
};

const presenceOf = (p) => {
  if (p.status === 'inactive' || p.status === 'suspended') return 'offline';
  return isLocationFresh(p.currentLocationUpdatedAt) ? 'online' : 'offline';
};

const PUBLIC_FIELDS = 'fullName status currentLocationUpdatedAt crewShareStats verificationStatus';

const riderCard = (p) => ({ id: p._id, name: displayName(p.fullName), initials: initialsOf(p.fullName) });

const assertCrewRider = (partner) => {
  if (partner?.verificationStatus !== 'approved') {
    throw new ApiError(403, 'NOT_APPROVED', 'Crew opens once your account is approved');
  }
};

/** Everything the Crew screen's Friends tab needs, in one call. */
export const getCrew = async (partnerId) => {
  const me = await DeliveryPartner.findById(partnerId).select(`${PUBLIC_FIELDS} crewCode`).lean();
  assertCrewRider(me);
  const code = me.crewCode ?? (await ensureCrewCode(partnerId));

  const links = await CrewFriendship.find({ $or: [{ requester: partnerId }, { addressee: partnerId }] }).lean();
  const otherOf = (l) => (String(l.requester) === String(partnerId) ? l.addressee : l.requester);
  const others = await DeliveryPartner.find({ _id: { $in: links.map(otherOf) } }).select(PUBLIC_FIELDS).lean();
  const byId = new Map(others.map((o) => [String(o._id), o]));

  const accepted = links.filter((l) => l.status === 'accepted');
  const counts = await countsFor([partnerId, ...accepted.map(otherOf)]);
  const today = dayKey();

  const friends = accepted
    .map((l) => {
      const o = byId.get(String(otherOf(l)));
      if (!o) return null;
      const iAmRequester = String(l.requester) === String(partnerId);
      const c = counts.get(String(o._id));
      const shares = o.crewShareStats !== false;
      return {
        ...riderCard(o),
        status: presenceOf(o),
        today: shares ? (c?.today ?? 0) : null,
        week: shares ? (c?.week ?? 0) : null,
        lastDeliveredAt: shares ? (c?.lastDeliveredAt ?? null) : null,
        sharesStats: shares,
        cheeredToday: (iAmRequester ? l.requesterCheeredOn : l.addresseeCheeredOn) === today,
        friendsSince: l.acceptedAt,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.today ?? -1) - (a.today ?? -1) || a.name.localeCompare(b.name));

  const pending = links.filter((l) => l.status === 'pending');
  const incoming = pending
    .filter((l) => String(l.addressee) === String(partnerId))
    .map((l) => byId.get(String(l.requester)) && { requestId: l._id, ...riderCard(byId.get(String(l.requester))), sentAt: l.createdAt })
    .filter(Boolean);
  const outgoing = pending
    .filter((l) => String(l.requester) === String(partnerId))
    .map((l) => byId.get(String(l.addressee)) && { requestId: l._id, ...riderCard(byId.get(String(l.addressee))), sentAt: l.createdAt })
    .filter(Boolean);

  const mine = counts.get(String(partnerId));
  return {
    me: {
      code,
      shareStats: me.crewShareStats !== false,
      initials: initialsOf(me.fullName),
      today: mine?.today ?? 0,
      week: mine?.week ?? 0,
    },
    friends,
    incoming,
    outgoing,
    limits: { maxFriends: MAX_FRIENDS },
  };
};

const relationBetween = async (a, b) => {
  const link = await CrewFriendship.findOne({ pairKey: pairKeyOf(a, b) }).lean();
  if (!link) return { link: null, relation: null };
  if (link.status === 'accepted') return { link, relation: 'friend' };
  return { link, relation: String(link.requester) === String(a) ? 'sent' : 'received' };
};

/** Find a rider by exact 10-digit phone or crew code. Null when nobody matches. */
export const searchRider = async (partnerId, query) => {
  const q = String(query ?? '').trim();
  const digits = q.replace(/\D/g, '');
  let filter;
  if (/^[A-Za-z0-9]{7}$/.test(q) && /[A-Za-z]/.test(q)) filter = { crewCode: q.toUpperCase() };
  else if (digits.length >= 10) {
    const last10 = digits.slice(-10);
    filter = { phone: { $in: [last10, `91${last10}`, `+91${last10}`, `0${last10}`] } };
  } else {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Enter a 10-digit phone number or a crew code');
  }
  const p = await DeliveryPartner.findOne({
    ...filter,
    verificationStatus: 'approved',
    status: { $ne: 'suspended' },
  })
    .select(PUBLIC_FIELDS)
    .lean();
  if (!p) return null;
  if (String(p._id) === String(partnerId)) return { ...riderCard(p), relation: 'self' };
  const { relation, link } = await relationBetween(partnerId, p._id);
  return { ...riderCard(p), relation, requestId: link?._id ?? null };
};

const friendCount = (id) => CrewFriendship.countDocuments({ status: 'accepted', $or: [{ requester: id }, { addressee: id }] });

/**
 * Sends a friend request (or accepts theirs, if they already sent one to this rider).
 * Returns { status: 'sent' | 'accepted', requestId }.
 */
export const sendRequest = async (partnerId, targetId) => {
  if (!mongoose.isValidObjectId(targetId)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid rider id');
  if (String(targetId) === String(partnerId)) throw new ApiError(400, 'VALIDATION_ERROR', 'You can’t add yourself');
  const [me, target] = await Promise.all([
    DeliveryPartner.findById(partnerId).select('fullName verificationStatus').lean(),
    DeliveryPartner.findById(targetId).select('fullName verificationStatus status').lean(),
  ]);
  assertCrewRider(me);
  if (!target || target.verificationStatus !== 'approved' || target.status === 'suspended') {
    throw new ApiError(404, 'NOT_FOUND', 'Rider not found');
  }

  const { link, relation } = await relationBetween(partnerId, targetId);
  if (relation === 'friend') throw new ApiError(409, 'ALREADY_FRIENDS', 'You’re already friends');
  if (relation === 'sent') return { status: 'sent', requestId: link._id };
  if (relation === 'received') {
    await acceptRequest(partnerId, link._id);
    return { status: 'accepted', requestId: link._id };
  }

  if ((await friendCount(partnerId)) >= MAX_FRIENDS) {
    throw new ApiError(409, 'CREW_FULL', `You can have up to ${MAX_FRIENDS} friends`);
  }
  if ((await CrewFriendship.countDocuments({ requester: partnerId, status: 'pending' })) >= MAX_PENDING_SENT) {
    throw new ApiError(409, 'TOO_MANY_REQUESTS', 'Wait for some of your requests to be answered first');
  }

  let created;
  try {
    created = await CrewFriendship.create({ requester: partnerId, addressee: targetId, pairKey: pairKeyOf(partnerId, targetId) });
  } catch (err) {
    if (err?.code === 11000) throw new ApiError(409, 'REQUEST_EXISTS', 'A request between you already exists');
    throw err;
  }
  await notifyPartner(targetId, {
    category: 'crew',
    type: 'crew_request',
    title: `${displayName(me.fullName)} wants to join your crew`,
    body: 'Open Crew to accept or decline.',
    data: { requestId: created._id },
  });
  return { status: 'sent', requestId: created._id };
};

const loadRequest = async (requestId) => {
  if (!mongoose.isValidObjectId(requestId)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid request id');
  const link = await CrewFriendship.findById(requestId);
  if (!link || link.status !== 'pending') throw new ApiError(404, 'NOT_FOUND', 'Request not found');
  return link;
};

export const acceptRequest = async (partnerId, requestId) => {
  const link = await loadRequest(requestId);
  if (String(link.addressee) !== String(partnerId)) throw new ApiError(404, 'NOT_FOUND', 'Request not found');
  if ((await friendCount(partnerId)) >= MAX_FRIENDS) {
    throw new ApiError(409, 'CREW_FULL', `You can have up to ${MAX_FRIENDS} friends`);
  }
  link.status = 'accepted';
  link.acceptedAt = new Date();
  await link.save();
  const me = await DeliveryPartner.findById(partnerId).select('fullName').lean();
  await notifyPartner(link.requester, {
    category: 'crew',
    type: 'crew_accepted',
    title: `${displayName(me?.fullName)} accepted your crew request`,
    body: 'You can now see each other’s orders today and this week.',
    data: { friendId: partnerId },
  });
  return link.toObject();
};

/** Decline one sent to me, or cancel one I sent. */
export const dropRequest = async (partnerId, requestId) => {
  const link = await loadRequest(requestId);
  const mine = [String(link.addressee), String(link.requester)].includes(String(partnerId));
  if (!mine) throw new ApiError(404, 'NOT_FOUND', 'Request not found');
  await link.deleteOne();
};

export const removeFriend = async (partnerId, friendId) => {
  if (!mongoose.isValidObjectId(friendId)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid rider id');
  const res = await CrewFriendship.deleteOne({ pairKey: pairKeyOf(partnerId, friendId), status: 'accepted' });
  if (!res.deletedCount) throw new ApiError(404, 'NOT_FOUND', 'Not in your crew');
};

/** One cheer per friend per day: a little "keep going" in their inbox. */
export const cheerFriend = async (partnerId, friendId) => {
  if (!mongoose.isValidObjectId(friendId)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid rider id');
  const link = await CrewFriendship.findOne({ pairKey: pairKeyOf(partnerId, friendId), status: 'accepted' });
  if (!link) throw new ApiError(404, 'NOT_FOUND', 'Not in your crew');
  const field = String(link.requester) === String(partnerId) ? 'requesterCheeredOn' : 'addresseeCheeredOn';
  const today = dayKey();
  const res = await CrewFriendship.updateOne({ _id: link._id, [field]: { $ne: today } }, { $set: { [field]: today } });
  if (!res.modifiedCount) throw new ApiError(409, 'ALREADY_CHEERED', 'You’ve already cheered them today');
  const me = await DeliveryPartner.findById(partnerId).select('fullName').lean();
  await notifyPartner(friendId, {
    category: 'crew',
    type: 'crew_cheer',
    title: `${displayName(me?.fullName)} cheered you on 👏`,
    body: 'Keep going — your crew is watching the board.',
    data: { friendId: partnerId },
  });
};

export const setShareStats = async (partnerId, on) => {
  await DeliveryPartner.updateOne({ _id: partnerId }, { $set: { crewShareStats: Boolean(on) } });
  return { shareStats: Boolean(on) };
};

/**
 * The Top 10 for 'today' or 'week': every approved rider who shares their stats, by delivered
 * orders (ties share a rank). `me` is the asking rider's own place, even when they're not in the
 * top 10 or don't share. Pass `forAdmin` to get every row with full names and phones.
 */
export const leaderboard = async (partnerId, period = 'week', { forAdmin = false, size = BOARD_SIZE } = {}) => {
  if (!['today', 'week'].includes(period)) throw new ApiError(400, 'VALIDATION_ERROR', 'period must be today or week');
  const counts = await countsFor(null);
  const ids = [...counts.keys()];
  const riders = await DeliveryPartner.find({ _id: { $in: ids }, verificationStatus: 'approved' })
    .select(`${PUBLIC_FIELDS} phone`)
    .lean();

  const friendIds = new Set();
  if (partnerId) {
    const links = await CrewFriendship.find({ status: 'accepted', $or: [{ requester: partnerId }, { addressee: partnerId }] }).lean();
    links.forEach((l) => friendIds.add(String(String(l.requester) === String(partnerId) ? l.addressee : l.requester)));
  }

  const ranked = riders
    .filter((r) => forAdmin || r.crewShareStats !== false || String(r._id) === String(partnerId))
    .map((r) => ({ r, value: counts.get(String(r._id))?.[period] ?? 0 }))
    .filter((x) => x.value > 0)
    .sort((a, b) => b.value - a.value || String(a.r._id).localeCompare(String(b.r._id)));

  let rank = 0;
  let prev = null;
  const rows = ranked.map((x, i) => {
    if (x.value !== prev) {
      rank = i + 1;
      prev = x.value;
    }
    const base = {
      rank,
      value: x.value,
      ...riderCard(x.r),
      me: String(x.r._id) === String(partnerId),
      friend: friendIds.has(String(x.r._id)),
    };
    return forAdmin ? { ...base, fullName: x.r.fullName ?? null, phone: x.r.phone } : base;
  });

  const myRow = rows.find((r) => r.me) ?? null;
  let me = null;
  if (partnerId) {
    me = myRow
      ? { rank: myRow.rank, value: myRow.value }
      : { rank: null, value: counts.get(String(partnerId))?.[period] ?? 0 };
  }
  return {
    period,
    area: null, // no delivery zones yet: one board for every rider
    totalRiders: rows.length,
    rows: rows.slice(0, size),
    me,
  };
};
