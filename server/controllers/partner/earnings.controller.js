import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getCashInHand } from '../../services/cashLedger.service.js';
import { getEarningsForPeriod } from '../../services/earnings.service.js';
import { partnerPayoutHistory } from '../../services/payout.service.js';

export const getCashInHandHandler = asyncHandler(async (req, res) => {
  const cashInHand = await getCashInHand(req.partner._id);
  sendSuccess(res, 200, 'Cash in hand', { cashInHand });
});

const VALID_PERIODS = ['today', 'weekly', 'monthly'];

const isMonth = (v) => typeof v === 'string' && /^20\d{2}-(0[1-9]|1[0-2])$/.test(v);
// The round trip refuses dates that don't exist, such as 2026-02-30.
const isDate = (v) => {
  if (typeof v !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

export const getEarningsHandler = asyncHandler(async (req, res) => {
  const { period = 'today', month, date } = req.query;
  if ([req.query.period, month, date].filter((v) => v !== undefined).length > 1) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Send only one of period, month, date');
  }
  if (month !== undefined && !isMonth(month)) throw new ApiError(400, 'VALIDATION_ERROR', 'month must be YYYY-MM');
  if (date !== undefined && !isDate(date)) throw new ApiError(400, 'VALIDATION_ERROR', 'date must be a real date, YYYY-MM-DD');
  if (!VALID_PERIODS.includes(period)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'period must be one of today, weekly, monthly');
  }

  const data = await getEarningsForPeriod(req.partner._id, period, { month, date });
  sendSuccess(res, 200, 'Earnings', data);
});

// GET /api/partner/earnings/payouts — the rider's weekly payouts, newest first: what each week
// came to, and whether Yulo has paid it (with the date and the bank / UPI reference).
export const getPayoutsHandler = asyncHandler(async (req, res) => {
  const payouts = await partnerPayoutHistory(req.partner._id, { limit: 12 });
  sendSuccess(res, 200, 'Payouts', { payouts });
});
