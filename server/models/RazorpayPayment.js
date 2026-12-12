import mongoose from 'mongoose';

// A payment as Razorpay recorded it, copied in by "Sync from Razorpay" (services/razorpaySync.service.js).
// Used for two things on the Transactions page:
//   • Held at Razorpay = payments captured − Razorpay's fees − refunds − settled to the bank,
//     all from Razorpay's own figures;
//   • payments that match no Yulo record (trial payments, client 12 Dec 2026) are listed as
//     "Other Razorpay payments", with a description the super admin can edit.
// One row per Razorpay payment id; a re-sync refreshes Razorpay's fields and never touches the
// super admin's description. All in PAISE.
const razorpayPaymentSchema = new mongoose.Schema(
  {
    paymentId: { type: String, required: true, unique: true },
    orderId: { type: String, default: null },
    amountPaise: { type: Number, required: true },
    // Razorpay's fee on it, GST included (its `fee`), and the GST part (its `tax`).
    feePaise: { type: Number, default: 0 },
    taxPaise: { type: Number, default: 0 },
    amountRefundedPaise: { type: Number, default: 0 },
    status: { type: String, required: true }, // captured | refunded | authorized | failed
    method: { type: String, default: null },
    email: { type: String, default: null },
    contact: { type: String, default: null },
    // Razorpay's own description of the payment.
    gatewayDescription: { type: String, default: null },
    // The super admin's note, e.g. "Trial payment".
    description: { type: String, trim: true, default: '' },
    descriptionBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    descriptionAt: { type: Date, default: null },
    // When the customer paid (Razorpay's created_at).
    paidAt: { type: Date, required: true },
  },
  { timestamps: true }
);

razorpayPaymentSchema.index({ paidAt: -1 });

export default mongoose.model('RazorpayPayment', razorpayPaymentSchema);
