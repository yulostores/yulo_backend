import { z } from 'zod';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { listInbox, markRead, unreadCount } from '../../services/partnerInbox.service.js';

// GET /api/partner/notifications?limit=20&before=<createdAt>&unread=true
export const getInbox = asyncHandler(async (req, res) => {
  const { limit, before, unread } = req.query;
  const data = await listInbox(req.partner._id, { limit, before, unreadOnly: unread === 'true' });
  sendSuccess(res, 200, 'Notifications', data);
});

// GET /api/partner/notifications/unread-count — the bell badge on Home.
export const getUnreadCount = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Unread notifications', { unreadCount: await unreadCount(req.partner._id) });
});

const markReadSchema = z.object({ ids: z.array(z.string()).max(200).optional() });

// POST /api/partner/notifications/read — { ids: [...] } marks those; no ids marks everything.
export const postMarkRead = asyncHandler(async (req, res) => {
  const result = markReadSchema.safeParse(req.body ?? {});
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid ids', result.error.flatten());
  const data = await markRead(req.partner._id, result.data.ids ?? []);
  sendSuccess(res, 200, 'Marked as read', data);
});
