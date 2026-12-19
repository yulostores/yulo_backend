import mongoose from 'mongoose';
import TrainingVideo from '../models/TrainingVideo.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { ApiError } from '../utils/ApiError.js';
import { checkYoutubeVideo, youtubeIdFrom } from '../utils/youtube.js';

// The rider app's training videos. Watching them is never required to go online (client,
// 2026-12-20). services/training.service.js is the old fixed curriculum, still served to app
// versions from before this.

const inOrder = { displayOrder: 1, createdAt: 1 };

const adminView = (v) => ({
  _id: v._id,
  title: v.title,
  description: v.description,
  youtubeId: v.youtubeId,
  url: `https://www.youtube.com/watch?v=${v.youtubeId}`,
  isActive: v.isActive,
  createdAt: v.createdAt,
});

const assertId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid video id');
};

// The link's video id, plus YouTube's title for it. Refuses a video riders couldn't play.
const resolveLink = async (url) => {
  const youtubeId = youtubeIdFrom(url);
  if (!youtubeId) throw new ApiError(400, 'INVALID_YOUTUBE_LINK', 'That isn’t a link to a YouTube video');
  const { state, title = null } = await checkYoutubeVideo(youtubeId);
  if (state === 'missing') throw new ApiError(400, 'VIDEO_NOT_FOUND', 'YouTube has no video at that link');
  if (state === 'blocked') {
    throw new ApiError(
      400,
      'VIDEO_NOT_PLAYABLE',
      'This video is private or can’t be shown outside YouTube. Set it to Public or Unlisted and allow embedding.'
    );
  }
  return { youtubeId, title };
};

const onDuplicate = (err) => {
  if (err?.code === 11000) throw new ApiError(409, 'VIDEO_ALREADY_ADDED', 'This video is already in the list');
  throw err;
};

export const listForAdmin = async () => (await TrainingVideo.find().sort(inOrder).lean()).map(adminView);

export const addVideo = async ({ url, title, description = '', adminId }) => {
  const link = await resolveLink(url);
  const name = title || link.title?.slice(0, 120);
  if (!name) throw new ApiError(400, 'TITLE_REQUIRED', 'Enter a title for this video');
  const last = await TrainingVideo.findOne().sort({ displayOrder: -1 }).select('displayOrder').lean();
  const video = await TrainingVideo.create({
    title: name,
    description,
    youtubeId: link.youtubeId,
    displayOrder: (last?.displayOrder ?? 0) + 1,
    createdBy: adminId,
  }).catch(onDuplicate);
  return adminView(video);
};

export const updateVideo = async (id, { url, title, description, isActive }) => {
  assertId(id);
  const current = await TrainingVideo.findById(id).lean();
  if (!current) throw new ApiError(404, 'NOT_FOUND', 'Video not found');
  const set = {};
  if (title !== undefined) set.title = title;
  if (description !== undefined) set.description = description;
  if (isActive !== undefined) set.isActive = isActive;
  // Only a changed link is checked again, so an edit to the title never depends on YouTube.
  if (url !== undefined && youtubeIdFrom(url) !== current.youtubeId) set.youtubeId = (await resolveLink(url)).youtubeId;
  const video = await TrainingVideo.findByIdAndUpdate(id, { $set: set }, { new: true }).lean().catch(onDuplicate);
  if (!video) throw new ApiError(404, 'NOT_FOUND', 'Video not found');
  // A different video: riders who watched the old one haven't watched this.
  if (set.youtubeId) await forgetWatched(id);
  return adminView(video);
};

const forgetWatched = (id) =>
  DeliveryPartner.updateMany({ 'training.watchedVideos.videoId': id }, { $pull: { 'training.watchedVideos': { videoId: id } } });

export const removeVideo = async (id) => {
  assertId(id);
  const video = await TrainingVideo.findByIdAndDelete(id).lean();
  if (!video) throw new ApiError(404, 'NOT_FOUND', 'Video not found');
  await forgetWatched(id);
  return adminView(video);
};

/** `ids`: every video, in the new order. Refused if the list changed since the admin loaded it. */
export const reorderVideos = async (ids) => {
  const existing = (await TrainingVideo.find().select('_id').lean()).map((v) => String(v._id));
  if (new Set(ids).size !== existing.length || ids.length !== existing.length || !existing.every((id) => ids.includes(id))) {
    throw new ApiError(409, 'LIST_CHANGED', 'The list has changed. Reload the page and try again.');
  }
  if (ids.length) {
    await TrainingVideo.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { displayOrder: i + 1 } } } })));
  }
  return listForAdmin();
};

/** What a rider sees: the active videos in order, and which they have watched. */
export const listForPartner = async (partnerId) => {
  const [videos, partner] = await Promise.all([
    TrainingVideo.find({ isActive: true }).sort(inOrder).lean(),
    DeliveryPartner.findById(partnerId).select('training.watchedVideos').lean(),
  ]);
  const watched = new Set((partner?.training?.watchedVideos ?? []).map((w) => String(w.videoId)));
  return videos.map((v) => ({
    id: v._id,
    title: v.title,
    description: v.description,
    youtubeId: v.youtubeId,
    watched: watched.has(String(v._id)),
  }));
};

export const markWatched = async (partnerId, id) => {
  assertId(id);
  if (!(await TrainingVideo.exists({ _id: id, isActive: true }))) throw new ApiError(404, 'NOT_FOUND', 'Video not found');
  // Conditional, so watching it again (or a repeated request) is recorded once.
  await DeliveryPartner.updateOne(
    { _id: partnerId, 'training.watchedVideos.videoId': { $ne: id } },
    { $push: { 'training.watchedVideos': { videoId: id, watchedAt: new Date() } } }
  );
  return listForPartner(partnerId);
};
