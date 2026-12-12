import mongoose from 'mongoose';
import { ENTRY_KINDS, ENTRY_MODES } from '../config/transactions.config.js';

// A money entry the super admin types in, for the parts of the Transactions page the system can't
// see by itself (client answers, 11 Dec 2026):
//
//   expense          Outward  — a cost Yulo paid: amount + the GST on it (GST input), a category
//                               ('product' = Product cost line; the rest = Expenses)
//   gst_payment      Outward  — GST paid to the government, with the challan number
//   money_received   Cash in hand — money into Yulo's bank outside Razorpay (seller transfer,
//                               rider cash deposit, owner investment…)
//   bank_correction  Cash in hand — + or − to make the calculated bank balance match the statement
//   opening_balance  Cash in hand — the bank balance on the day counting starts (latest one wins)
//
// Never edited or deleted: a wrong entry is voided (with a reason) and typed again. All in PAISE.
const financeEntrySchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ENTRY_KINDS, required: true },
    // The day the money moved (IST midnight).
    date: { type: Date, required: true },
    amountPaise: { type: Number, required: true, min: 0, validate: Number.isInteger },
    // expense only: GST charged on it (0 when none, e.g. salary).
    gstPaise: { type: Number, default: 0, min: 0, validate: Number.isInteger },
    // expense: EXPENSE_CATEGORIES key; money_received: MONEY_RECEIVED_SOURCES key.
    category: { type: String, default: null },
    // bank_correction only.
    direction: { type: String, enum: ['in', 'out', null], default: null },
    mode: { type: String, enum: [...ENTRY_MODES, null], default: null },
    // Challan number (gst_payment), UTR / bill number (others).
    reference: { type: String, trim: true, default: '' },
    note: { type: String, trim: true, default: '' },
    // The Yulo bank account it moved through (models/YuloBankAccount.js). Null = the account that
    // was primary on `date`.
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'YuloBankAccount', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    voidedAt: { type: Date, default: null },
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    voidReason: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

financeEntrySchema.index({ kind: 1, date: -1 });
financeEntrySchema.index({ voidedAt: 1, date: -1 });

export default mongoose.model('FinanceEntry', financeEntrySchema);
