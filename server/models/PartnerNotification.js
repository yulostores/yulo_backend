import mongoose from 'mongoose';

// One message in a rider's in-app inbox (GET /api/partner/notifications). Written alongside the
// push for anything the rider may want to read again later — a cancelled order, a verification
// decision, a payout, a fleet change, a friend request, a message from Yulo. Order OFFERS are not
// stored: an offer is only useful inside its acceptance window.
//
// The inbox keeps every entry whatever the rider's push preferences are: switching a category's
// push off stops the phone buzzing, not the record.

export const PARTNER_NOTIFICATION_CATEGORIES = ['orders', 'payments', 'account', 'crew', 'announcements'];

const partnerNotificationSchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner', required: true },
    category: { type: String, enum: PARTNER_NOTIFICATION_CATEGORIES, required: true },
    // Machine-readable kind the app routes on, e.g. 'order_cancelled', 'payout_paid'.
    type: { type: String, required: true },
    title: { type: String, required: true, maxlength: 120 },
    body: { type: String, default: '', maxlength: 1000 },
    // Small routing payload (orderId, payoutId, requestId…) — strings only.
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    readAt: { type: Date, default: null },
    // Admin who sent it, for messages typed in the admin panel; null for system messages.
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

partnerNotificationSchema.index({ partnerId: 1, createdAt: -1 });
partnerNotificationSchema.index({ partnerId: 1, readAt: 1 });

export default mongoose.model('PartnerNotification', partnerNotificationSchema);
