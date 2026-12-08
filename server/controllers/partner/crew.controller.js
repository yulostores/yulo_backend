import { z } from 'zod';
import DeliveryPartner from '../../models/DeliveryPartner.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as crew from '../../services/crew.service.js';

// Crew (services/crew.service.js). Every route here needs an approved rider.

const requireApproved = (req) => {
  if (req.partner.verificationStatus !== 'approved') {
    throw new ApiError(403, 'NOT_APPROVED', 'Crew opens once your account is approved');
  }
};

// GET /api/partner/crew — my code, my counts, friends, incoming and sent requests.
export const getCrew = asyncHandler(async (req, res) => {
  requireApproved(req);
  sendSuccess(res, 200, 'Crew', await crew.getCrew(req.partner._id));
});

// GET /api/partner/crew/search?q=<10-digit phone | crew code>
export const searchRider = asyncHandler(async (req, res) => {
  requireApproved(req);
  const rider = await crew.searchRider(req.partner._id, req.query.q);
  sendSuccess(res, 200, rider ? 'Rider found' : 'No rider found', { rider });
});

const requestSchema = z.union([
  z.object({ partnerId: z.string().min(1) }),
  z.object({ code: z.string().trim().min(4).max(12) }),
]);

// POST /api/partner/crew/requests — { partnerId } from a search result, or { code } typed in.
export const postRequest = asyncHandler(async (req, res) => {
  requireApproved(req);
  const result = requestSchema.safeParse(req.body);
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Send partnerId or code', result.error.flatten());
  let targetId = result.data.partnerId;
  if (!targetId) {
    const target = await DeliveryPartner.findOne({ crewCode: result.data.code.toUpperCase() }).select('_id').lean();
    if (!target) throw new ApiError(404, 'NOT_FOUND', 'No rider has that code');
    targetId = String(target._id);
  }
  const data = await crew.sendRequest(req.partner._id, targetId);
  sendSuccess(res, data.status === 'accepted' ? 200 : 201, data.status === 'accepted' ? 'You’re now friends' : 'Request sent', data);
});

// POST /api/partner/crew/requests/:requestId/accept
export const postAccept = asyncHandler(async (req, res) => {
  requireApproved(req);
  await crew.acceptRequest(req.partner._id, req.params.requestId);
  sendSuccess(res, 200, 'You’re now friends', { status: 'accepted' });
});

// DELETE /api/partner/crew/requests/:requestId — decline one sent to me, or cancel mine.
export const deleteRequest = asyncHandler(async (req, res) => {
  requireApproved(req);
  await crew.dropRequest(req.partner._id, req.params.requestId);
  sendSuccess(res, 200, 'Request removed', null);
});

// DELETE /api/partner/crew/friends/:partnerId
export const deleteFriend = asyncHandler(async (req, res) => {
  requireApproved(req);
  await crew.removeFriend(req.partner._id, req.params.partnerId);
  sendSuccess(res, 200, 'Removed from your crew', null);
});

// POST /api/partner/crew/friends/:partnerId/cheer — once per friend per day.
export const postCheer = asyncHandler(async (req, res) => {
  requireApproved(req);
  await crew.cheerFriend(req.partner._id, req.params.partnerId);
  sendSuccess(res, 200, 'Cheer sent', { cheeredToday: true });
});

const settingsSchema = z.object({ shareStats: z.boolean() });

// PATCH /api/partner/crew/settings — { shareStats }
export const patchSettings = asyncHandler(async (req, res) => {
  requireApproved(req);
  const result = settingsSchema.safeParse(req.body);
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR', 'shareStats must be true or false', result.error.flatten());
  sendSuccess(res, 200, 'Crew settings saved', await crew.setShareStats(req.partner._id, result.data.shareStats));
});

// GET /api/partner/crew/leaderboard?period=today|week
export const getLeaderboard = asyncHandler(async (req, res) => {
  requireApproved(req);
  sendSuccess(res, 200, 'Top 10', await crew.leaderboard(req.partner._id, req.query.period ?? 'week'));
});
