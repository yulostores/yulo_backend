import { z } from 'zod';
import Restaurant from '../../models/Restaurant.js';
import SupportTicket from '../../models/SupportTicket.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

// Store Settings → Plan & billing and Account (restaurant_redesign.html). The plan is only its
// name (Restaurant.plan) — there are no prices or renewal dates to show yet. "Close this
// restaurant's account" never closes anything: it opens a support ticket and Yulo support calls
// the owner. One open request at a time; asking again returns the open one.

export const CLOSURE_SUBJECT = 'Restaurant account closure request';
const OPEN = ['open', 'in_review', 'awaiting_restaurant', 'in_progress'];

const closureView = (t) =>
  t ? { ticketId: t._id, status: t.status, requestedAt: t.createdAt } : null;

const openClosure = (restaurantId) =>
  SupportTicket.findOne({ restaurantId, kind: 'general', category: 'account', subject: CLOSURE_SUBJECT, status: { $in: OPEN } })
    .sort({ createdAt: -1 })
    .lean();

// GET /api/owner/:restaurantId/settings/account
export const getAccount = asyncHandler(async (req, res) => {
  const [restaurant, closure] = await Promise.all([
    Restaurant.findById(req.restaurant._id).select('plan').lean(),
    openClosure(req.restaurant._id),
  ]);
  if (!restaurant) throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found');
  sendSuccess(res, 200, 'Account', { plan: restaurant.plan ?? 'trial', closureRequest: closureView(closure) });
});

const closureSchema = z.object({ reason: z.string().trim().max(1000).optional() }).strict();

// POST /api/owner/:restaurantId/settings/account/closure-request { reason? }
export const requestClosure = asyncHandler(async (req, res) => {
  const parsed = closureSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid request', parsed.error.flatten());

  const existing = await openClosure(req.restaurant._id);
  if (existing) return sendSuccess(res, 200, 'Closure already requested', { closureRequest: closureView(existing), alreadyRequested: true });

  const reason = parsed.data.reason || 'No reason given.';
  const ticket = await SupportTicket.create({
    raisedByType: 'owner',
    raisedBy: req.user._id,
    restaurantId: req.restaurant._id,
    subject: CLOSURE_SUBJECT,
    description: `The owner asked to close "${req.restaurant.name ?? 'this restaurant'}" from Store Settings. Call them before anything is closed.\n\nReason: ${reason}`,
    category: 'account',
    priority: 'high',
  });
  sendSuccess(res, 201, 'Closure requested', { closureRequest: closureView(ticket), alreadyRequested: false });
});
