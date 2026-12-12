import mongoose from 'mongoose';

// Yulo's own bank accounts (client, 12 Dec 2026). One is primary at a time: from the moment an
// account is made primary, new Razorpay settlements, money entries and payouts are counted on it.
// Each account keeps the periods it was primary, so old transactions stay on the account they went
// to (each account's balance then matches its own bank statement).
const primaryPeriodSchema = new mongoose.Schema(
  {
    from: { type: Date, required: true },
    to: { type: Date, default: null }, // null = still primary
  },
  { _id: false }
);

const yuloBankAccountSchema = new mongoose.Schema(
  {
    bankName: { type: String, required: true, trim: true },
    accountNumber: { type: String, required: true, trim: true },
    ifsc: { type: String, required: true, trim: true, uppercase: true },
    holderName: { type: String, required: true, trim: true },
    // A short name shown on the page, e.g. "HDFC current".
    label: { type: String, trim: true, default: '' },
    isPrimary: { type: Boolean, default: false },
    primaryPeriods: { type: [primaryPeriodSchema], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

yuloBankAccountSchema.index({ accountNumber: 1, ifsc: 1 }, { unique: true });
// At most one primary account.
yuloBankAccountSchema.index({ isPrimary: 1 }, { unique: true, partialFilterExpression: { isPrimary: true } });

export default mongoose.model('YuloBankAccount', yuloBankAccountSchema);
