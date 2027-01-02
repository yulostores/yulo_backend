import mongoose from 'mongoose';

// Where Yulo delivers, as H3 hexagons (services/serviceArea.service.js) an admin picks on a map.
const serviceAreaSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    // draft = only the admin sees it; coming_soon = announced to customers, no orders yet.
    status: { type: String, enum: ['draft', 'coming_soon', 'live'], default: 'draft' },
    cells: { type: [String], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

serviceAreaSchema.index({ cells: 1, status: 1 });
serviceAreaSchema.index({ status: 1 });

export default mongoose.model('ServiceArea', serviceAreaSchema);
