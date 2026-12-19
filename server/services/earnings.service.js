import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Restaurant from '../models/Restaurant.js';
import { getPeriod } from './payout.service.js';
import { getActiveSettings } from './financeSettings.service.js';

const PERIOD_LABELS = { today: 'today', weekly: 'this week', monthly: 'this month' };
const LINES_LIMIT = 100;
// A single day lists every delivery; this is only a safety stop.
const DAY_LINES_LIMIT = 500;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// A rider's earnings for today / this week / this month, any month ('YYYY-MM') or any day
// ('YYYY-MM-DD'), from the SAME frozen per-order
// earningsBreakdown (Order.deliveryAssignment.earningsBreakdown — base pay, distance pay and the
// customer's tip, fixed when they accepted the order) that their weekly payout is summed from
// (services/payout.service.js). So the total here and the payout for the same week agree, tips
// included — tips used to be shown as a placeholder 0 and never paid.
//
// `deliveries` lists each delivery's own lines, newest first (up to LINES_LIMIT; a single day lists
// all of them), so the app can show how every rupee was earned. `days` has the total of every day
// with a delivery and has no limit. Periods and days are in the settlement time zone (IST).
export const getEarningsForPeriod = async (partnerId, periodType = 'today', { month = null, date = null } = {}) => {
  // Midday UTC on that date (or mid-month) is inside the asked-for period in any settlement zone.
  const { start, end } = date
    ? await getPeriod('today', new Date(`${date}T12:00:00Z`))
    : month
      ? await getPeriod('monthly', new Date(`${month}-15T12:00:00Z`))
      : await getPeriod(periodType);
  const timezone = (await getActiveSettings()).settlementCycle?.timezone ?? 'Asia/Kolkata';
  const match = {
    'deliveryAssignment.partnerId': new mongoose.Types.ObjectId(String(partnerId)),
    type: 'delivery',
    'deliveryAssignment.status': 'delivered',
    deliveredAt: { $gte: start, $lte: end },
  };

  const part = (field) => ({ $ifNull: [`$deliveryAssignment.earningsBreakdown.${field}`, 0] });
  const [[agg], orders, byDay, first] = await Promise.all([
    Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          orders: { $sum: 1 },
          basePay: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.basePay', 0] } },
          distancePay: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.distancePay', 0] } },
          distanceIncentive: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.distanceIncentive', 0] } },
          peakSurge: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.surgePay', 0] } },
          tips: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.tip', 0] } },
          penalties: { $sum: { $ifNull: ['$deliveryAssignment.earningsBreakdown.penalty', 0] } },
        },
      },
    ]),
    Order.find(match)
      .sort({ deliveredAt: -1 })
      .limit(date ? DAY_LINES_LIMIT : LINES_LIMIT)
      .select('restaurantId deliveredAt deliveryAssignment.earningsBreakdown')
      .lean(),
    Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { date: '$deliveredAt', format: '%Y-%m-%d', timezone } },
          orders: { $sum: 1 },
          total: {
            $sum: {
              $subtract: [{ $add: [part('basePay'), part('distancePay'), part('distanceIncentive'), part('surgePay'), part('tip')] }, part('penalty')],
            },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    // How far back the app's calendar can go. Only the current month's view asks.
    periodType === 'monthly' && !month && !date
      ? Order.findOne({ ...match, deliveredAt: { $ne: null } }).sort({ deliveredAt: 1 }).select('deliveredAt').lean()
      : null,
  ]);

  const restaurants = await Restaurant.find({ _id: { $in: [...new Set(orders.map((o) => String(o.restaurantId)))] } })
    .select('name')
    .lean();
  const nameById = new Map(restaurants.map((r) => [String(r._id), r.name]));

  const deliveries = orders.map((o) => {
    const e = o.deliveryAssignment?.earningsBreakdown ?? {};
    const basePay = round2(e.basePay);
    const distancePay = round2(e.distancePay);
    const distanceIncentive = round2(e.distanceIncentive);
    const tip = round2(e.tip);
    const surgePay = round2(e.surgePay);
    const penalty = round2(e.penalty);
    return {
      orderId: o._id,
      restaurantName: nameById.get(String(o.restaurantId)) ?? null,
      deliveredAt: o.deliveredAt,
      distanceKm: e.distanceKm ?? null,
      basePay,
      distancePay,
      distanceIncentive,
      surgePay,
      tip,
      penalty,
      total: round2(basePay + distancePay + distanceIncentive + surgePay + tip - penalty),
    };
  });

  const basePay = round2(agg?.basePay);
  const distancePay = round2(agg?.distancePay);
  const peakSurge = round2(agg?.peakSurge);
  const tips = round2(agg?.tips);
  const penalties = round2(agg?.penalties);

  // The per-km distance incentive, the only incentive programme there is. Idle pay (the app's
  // veg-fleet row is a mock-up) doesn't exist yet — 0, not fabricated.
  const incentiveBonus = round2(agg?.distanceIncentive);
  const idlePay = 0;

  return {
    label: date ?? month ?? PERIOD_LABELS[periodType] ?? periodType,
    period: { start, end },
    totalEarned: round2(basePay + distancePay + peakSurge + tips + incentiveBonus + idlePay - penalties),
    orders: agg?.orders ?? 0,
    incentiveBonus,
    idlePay,
    basePay,
    distancePay,
    peakSurge,
    tips,
    penalties,
    days: byDay.map((d) => ({ date: d._id, orders: d.orders, total: round2(d.total) })),
    ...(periodType === 'monthly' && !month && !date ? { firstDeliveryAt: first?.deliveredAt ?? null } : {}),
    deliveries,
  };
};
