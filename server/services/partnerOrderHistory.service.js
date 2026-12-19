// A rider's past orders (GET /api/partner/orders/history): every delivery they completed, plus
// the ones cancelled while they held them — newest first, with the frozen earnings of each.
//
// Privacy: past orders show only the drop AREA (locality, city), never the customer's name,
// phone or house address. The rider needed those during the trip, not afterwards.

import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Restaurant from '../models/Restaurant.js';
import { ApiError } from '../utils/ApiError.js';

const MAX_LIMIT = 50;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const shortId = (id) => String(id).slice(-6).toUpperCase();

const historyFilter = (partnerId) => {
  const me = new mongoose.Types.ObjectId(String(partnerId));
  return {
    type: 'delivery',
    $or: [
      // Delivered, or cancelled after pickup (status 'failed' keeps the rider on the order).
      { 'deliveryAssignment.partnerId': me, 'deliveryAssignment.status': { $in: ['delivered', 'failed'] } },
      // Cancelled before pickup: the rider was released, the history entry remembers them.
      { 'deliveryAssignment.history': { $elemMatch: { partnerId: me, reason: 'order_cancelled' } } },
    ],
  };
};

const outcomeOf = (o, partnerId) => {
  const da = o.deliveryAssignment ?? {};
  if (String(da.partnerId) === String(partnerId) && da.status === 'delivered') return 'delivered';
  return 'cancelled';
};

const earningsOf = (o) => {
  const e = o.deliveryAssignment?.earningsBreakdown ?? {};
  const basePay = round2(e.basePay);
  const distancePay = round2(e.distancePay);
  const distanceIncentive = round2(e.distanceIncentive);
  const surgePay = round2(e.surgePay);
  const tip = round2(e.tip);
  const penalty = round2(e.penalty);
  return {
    basePay,
    distancePay,
    distanceIncentive,
    surgePay,
    tip,
    penalty,
    total: round2(basePay + distancePay + distanceIncentive + surgePay + tip - penalty),
  };
};

const dropAreaOf = (addr) => {
  if (!addr) return null;
  return [addr.area, addr.city].filter(Boolean).join(', ') || null;
};

const toRow = (o, partnerId, restaurantsById) => {
  const outcome = outcomeOf(o, partnerId);
  const r = restaurantsById.get(String(o.restaurantId));
  const isCod = o.paymentMethod === 'cash';
  return {
    orderId: o._id,
    shortId: shortId(o._id),
    outcome, // 'delivered' | 'cancelled'
    restaurant: { name: r?.name ?? null, area: r?.address?.city ?? null },
    dropArea: dropAreaOf(o.deliveryAddress),
    placedAt: o.createdAt,
    deliveredAt: outcome === 'delivered' ? o.deliveredAt : null,
    cancelledAt: outcome === 'cancelled' ? (o.cancelledAt ?? o.updatedAt) : null,
    payment: isCod ? 'cod' : 'prepaid',
    // Cash the rider said they collected (only for delivered cash orders).
    codCollected: outcome === 'delivered' && isCod ? (o.deliveryAssignment?.codCollected ?? null) : null,
    itemsCount: (o.items ?? []).reduce((n, i) => n + (i.quantity ?? 1), 0),
    distanceKm: o.deliveryAssignment?.earningsBreakdown?.distanceKm ?? null,
    // Only a delivered order earns; a cancelled one shows null, not ₹0.
    earnings: outcome === 'delivered' ? earningsOf(o) : null,
  };
};

const SELECT =
  'restaurantId createdAt updatedAt deliveredAt cancelledAt cancellationReason paymentMethod items deliveryAddress.area deliveryAddress.city deliveryAssignment.partnerId deliveryAssignment.status deliveryAssignment.codCollected deliveryAssignment.earningsBreakdown deliveryAssignment.assignedAt deliveryAssignment.pickupOtpVerifiedAt deliveryAssignment.history';

const restaurantsFor = async (orders) => {
  const ids = [...new Set(orders.map((o) => String(o.restaurantId)))];
  const rows = await Restaurant.find({ _id: { $in: ids } }).select('name address.city').lean();
  return new Map(rows.map((r) => [String(r._id), r]));
};

/**
 * One page of past orders. `before` = the placedAt of the last row already shown.
 * `outcome` = 'delivered' | 'cancelled' to filter.
 */
export const listOrderHistory = async (partnerId, { limit = 20, before = null, outcome = null } = {}) => {
  const n = Math.min(Math.max(Number(limit) || 20, 1), MAX_LIMIT);
  const filter = historyFilter(partnerId);
  const me = new mongoose.Types.ObjectId(String(partnerId));
  if (outcome === 'delivered') {
    delete filter.$or;
    Object.assign(filter, { 'deliveryAssignment.partnerId': me, 'deliveryAssignment.status': 'delivered' });
  } else if (outcome === 'cancelled') {
    filter.$or = filter.$or.map((c) =>
      c['deliveryAssignment.status'] ? { ...c, 'deliveryAssignment.status': 'failed' } : c
    );
  } else if (outcome) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'outcome must be delivered or cancelled');
  }
  if (before) {
    const d = new Date(before);
    if (Number.isNaN(d.getTime())) throw new ApiError(400, 'VALIDATION_ERROR', 'before must be a date');
    filter.createdAt = { $lt: d };
  }

  const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(n + 1).select(SELECT).lean();
  const hasMore = orders.length > n;
  const page = orders.slice(0, n);
  const restaurantsById = await restaurantsFor(page);
  return {
    orders: page.map((o) => toRow(o, partnerId, restaurantsById)),
    nextCursor: hasMore ? page[page.length - 1].createdAt : null,
  };
};

/** One past order with its items and timeline. 404 unless this rider delivered or held it. */
export const getOrderHistoryDetail = async (partnerId, orderId) => {
  if (!mongoose.isValidObjectId(orderId)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid order id');
  const order = await Order.findOne({ _id: orderId, ...historyFilter(partnerId) }).select(SELECT).lean();
  if (!order) throw new ApiError(404, 'NOT_FOUND', 'Order not found in your history');
  const restaurantsById = await restaurantsFor([order]);
  const row = toRow(order, partnerId, restaurantsById);
  const da = order.deliveryAssignment ?? {};
  const mine = (da.history ?? []).filter((h) => String(h.partnerId) === String(partnerId)).at(-1);
  return {
    ...row,
    items: (order.items ?? []).map((i) => ({ name: i.name, qty: i.quantity })),
    cancellationReason: row.outcome === 'cancelled' ? (order.cancellationReason ?? null) : null,
    timeline: {
      acceptedAt: da.assignedAt ?? mine?.assignedAt ?? null,
      pickedUpAt: da.pickupOtpVerifiedAt ?? null,
      deliveredAt: row.deliveredAt,
      cancelledAt: row.cancelledAt,
    },
  };
};
