import mongoose from 'mongoose';

// One document: how Yulo's invoices are issued — the supplier details printed on every invoice,
// the number prefix, and the items it sells (config/invoice.config.js gives the defaults).
// Edited by the super admin in Invoices → Settings. An invoice copies these at issue, so a later
// change never alters an invoice already issued.

const itemSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: ['service', 'product'], default: 'service' },
    hsnSac: { type: String, trim: true, default: '' },
    unit: { type: String, trim: true, default: 'Nos' },
    gstPercent: { type: Number, required: true, min: 0 },
    gstRates: { type: [Number], default: undefined },
  },
  { _id: false }
);

const invoiceSettingsSchema = new mongoose.Schema(
  {
    _id: { type: String, default: 'invoice' },
    prefix: { type: String, trim: true, default: 'YS' },
    supplier: {
      legalName: { type: String, trim: true, default: null },
      gstin: { type: String, trim: true, uppercase: true, default: null },
      address: { type: String, trim: true, default: null },
      state: { type: String, trim: true, default: null },
      email: { type: String, trim: true, default: null },
      phone: { type: String, trim: true, default: null },
    },
    items: { type: [itemSchema], default: undefined },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, versionKey: false }
);

export default mongoose.model('InvoiceSettings', invoiceSettingsSchema);
