import mongoose from 'mongoose';
import { INVOICE_BUYER_KINDS, INVOICE_SOURCES } from '../config/invoice.config.js';

// A tax invoice Yulo issued (services/invoice.service.js): one for every paid sale — a coupon
// seller's plan or SMS credits, a careers-portal form fee — created automatically, plus the
// ones the super admin writes by hand (a restaurant's platform-fee plan, QR stands, …).
//
// Everything printed is stored here, frozen at issue: the supplier, the buyer and each line with
// its tax. The super admin may edit an invoice (each edit is kept in `edits`); its number never
// changes. A cancelled invoice keeps its number and is left out of the tax report.
// All amounts in PAISE.

const lineSchema = new mongoose.Schema(
  {
    itemKey: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: '' },
    kind: { type: String, enum: ['service', 'product'], default: 'service' },
    hsnSac: { type: String, trim: true, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    unit: { type: String, trim: true, default: 'Nos' },
    unitPricePaise: { type: Number, required: true, min: 0 },
    discountPaise: { type: Number, default: 0, min: 0 },
    // The price already includes GST (the ₹100 forms): GST is taken out of it, not added.
    priceIncludesGst: { type: Boolean, default: false },
    // (quantity × unit price) − discount, less any GST inside it: what GST is charged on.
    taxablePaise: { type: Number, required: true },
    gstPercent: { type: Number, required: true, min: 0 },
    cgstPaise: { type: Number, default: 0 },
    sgstPaise: { type: Number, default: 0 },
    igstPaise: { type: Number, default: 0 },
    totalPaise: { type: Number, required: true },
  },
  { _id: false }
);

const invoiceSchema = new mongoose.Schema(
  {
    // "YS/2627/00001" — the prefix, the financial year, a running number per year. Given right after
    // the invoice is saved (services/invoice.service.js), so a sale confirmed twice at once, or a
    // save that fails, never uses up a number: the series has no gaps.
    invoiceNumber: { type: String, default: null },
    financialYear: { type: String, required: true },
    issuedAt: { type: Date, required: true },

    // What it was for. Automatic invoices are unique per source, so a repeated payment
    // confirmation never issues a second one.
    source: {
      kind: { type: String, enum: INVOICE_SOURCES, required: true },
      id: { type: mongoose.Schema.Types.ObjectId, default: null },
    },

    supplier: {
      legalName: { type: String, default: null },
      gstin: { type: String, default: null },
      address: { type: String, default: null },
      state: { type: String, default: null },
      email: { type: String, default: null },
      phone: { type: String, default: null },
    },

    buyer: {
      kind: { type: String, enum: INVOICE_BUYER_KINDS, required: true },
      // The Seller / Restaurant / application it belongs to — sellers and restaurants see their
      // own invoices in their apps.
      refId: { type: mongoose.Schema.Types.ObjectId, default: null },
      type: { type: String, trim: true, default: null },
      businessName: { type: String, trim: true, default: null },
      contactName: { type: String, trim: true, default: null },
      phone: { type: String, trim: true, default: null },
      email: { type: String, trim: true, default: null },
      gstin: { type: String, trim: true, uppercase: true, default: null },
      address: { type: String, trim: true, default: null },
      city: { type: String, trim: true, default: null },
      state: { type: String, trim: true, default: null },
      pincode: { type: String, trim: true, default: null },
      storeCode: { type: String, trim: true, default: null },
    },

    lines: { type: [lineSchema], validate: [(v) => v.length > 0, 'An invoice needs at least one item'] },
    // True: CGST + SGST (buyer in the supplier's state). False: IGST.
    intraState: { type: Boolean, required: true },

    subtotalPaise: { type: Number, required: true },
    discountPaise: { type: Number, default: 0 },
    taxablePaise: { type: Number, required: true },
    cgstPaise: { type: Number, default: 0 },
    sgstPaise: { type: Number, default: 0 },
    igstPaise: { type: Number, default: 0 },
    totalPaise: { type: Number, required: true },

    payment: {
      status: { type: String, enum: ['paid', 'unpaid'], default: 'paid' },
      method: { type: String, trim: true, default: null },
      reference: { type: String, trim: true, default: null },
      paidAt: { type: Date, default: null },
    },
    notes: { type: String, trim: true, default: '' },

    status: { type: String, enum: ['issued', 'cancelled'], default: 'issued' },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, trim: true, default: null },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    edits: [
      {
        _id: false,
        at: { type: Date, required: true },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        fields: [String],
        note: { type: String, default: null },
      },
    ],
  },
  { timestamps: true }
);

invoiceSchema.index({ invoiceNumber: 1 }, { unique: true, partialFilterExpression: { invoiceNumber: { $type: 'string' } } });
invoiceSchema.index({ issuedAt: -1 });
invoiceSchema.index({ 'buyer.kind': 1, 'buyer.refId': 1, issuedAt: -1 });
invoiceSchema.index(
  { 'source.kind': 1, 'source.id': 1 },
  { unique: true, partialFilterExpression: { 'source.id': { $type: 'objectId' } } }
);

export default mongoose.model('Invoice', invoiceSchema);
