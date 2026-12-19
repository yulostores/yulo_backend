import { z } from 'zod';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { logActivity } from '../../services/activityLog.service.js';
import * as trainingVideos from '../../services/trainingVideo.service.js';

const url = z.string().trim().min(1).max(500);
const title = z.string().trim().max(120);
const description = z.string().trim().max(500);

// A blank title means "use YouTube's".
const createSchema = z.object({ url, title: title.optional(), description: description.optional() }).strict();
const updateSchema = z
  .object({ url, title: title.min(1), description, isActive: z.boolean() })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
const orderSchema = z.object({ ids: z.array(z.string()).max(200) }).strict();

const parse = (schema, body) => {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid training video', result.error.flatten());
  return result.data;
};

const log = (req, action, video, metadata = {}) =>
  logActivity({ adminId: req.user._id, action, targetType: 'training_video', targetId: video._id, metadata: { title: video.title, ...metadata } });

export const list = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Training videos', { videos: await trainingVideos.listForAdmin() });
});

export const create = asyncHandler(async (req, res) => {
  const video = await trainingVideos.addVideo({ ...parse(createSchema, req.body), adminId: req.user._id });
  await log(req, 'TRAINING_VIDEO_ADDED', video);
  sendSuccess(res, 201, 'Training video added', { video });
});

export const update = asyncHandler(async (req, res) => {
  const body = parse(updateSchema, req.body);
  const video = await trainingVideos.updateVideo(req.params.videoId, body);
  await log(req, 'TRAINING_VIDEO_UPDATED', video, { fields: Object.keys(body) });
  sendSuccess(res, 200, 'Training video updated', { video });
});

export const remove = asyncHandler(async (req, res) => {
  const video = await trainingVideos.removeVideo(req.params.videoId);
  await log(req, 'TRAINING_VIDEO_REMOVED', video, { youtubeId: video.youtubeId });
  sendSuccess(res, 200, 'Training video removed', { video });
});

export const reorder = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Training videos reordered', { videos: await trainingVideos.reorderVideos(parse(orderSchema, req.body).ids) });
});
