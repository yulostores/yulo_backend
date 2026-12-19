import mongoose from 'mongoose';

// The rider app's training videos (client, 2026-12-20): YouTube links an admin adds, in the order
// riders see them. Which ones a rider has watched is on DeliveryPartner.training.watchedVideos.
const trainingVideoSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: '' },
    youtubeId: { type: String, required: true, unique: true },
    displayOrder: { type: Number, default: 0 },
    // Off = kept in the admin's list, hidden from riders.
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

trainingVideoSchema.index({ isActive: 1, displayOrder: 1 });

export default mongoose.model('TrainingVideo', trainingVideoSchema);
