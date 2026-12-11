import mongoose from 'mongoose';

// A Razorpay settlement — money Razorpay moved from Yulo's Razorpay balance to Yulo's bank
// account. Copied from Razorpay's Settlements API when the super admin presses "Sync from
// Razorpay" on the Transactions page (services/transactionsOverview.service.js). One row per
// Razorpay settlement id; a re-sync updates it. All in PAISE.
const razorpaySettlementSchema = new mongoose.Schema(
  {
    settlementId: { type: String, required: true, unique: true },
    amountPaise: { type: Number, required: true },
    feesPaise: { type: Number, default: 0 },
    taxPaise: { type: Number, default: 0 },
    status: { type: String, default: null },
    utr: { type: String, default: null },
    // When Razorpay created the settlement (its created_at).
    settledAt: { type: Date, required: true },
  },
  { timestamps: true }
);

razorpaySettlementSchema.index({ settledAt: -1 });

export default mongoose.model('RazorpaySettlement', razorpaySettlementSchema);
