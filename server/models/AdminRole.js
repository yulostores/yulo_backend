import mongoose from 'mongoose';
import { ADMIN_SECTION_KEYS } from '../config/adminSections.js';

// A role for super admin portal team accounts ("Accounts", "HR", "Coupon desk"…): the sidebar
// pages its accounts may see and use (config/adminSections.js). Made by the super admin.
const adminRoleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    sections: { type: [{ type: String, enum: ADMIN_SECTION_KEYS }], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// Names are compared case-insensitively.
adminRoleSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export default mongoose.model('AdminRole', adminRoleSchema);
