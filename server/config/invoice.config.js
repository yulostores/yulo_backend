// Tax invoices Yulo issues for everything it sells (services/invoice.service.js).
//
// The items below are the defaults the super admin starts with. Their name, HSN/SAC code, unit
// and GST rate are edited in Invoices → Settings and stored on InvoiceSettings; `key` never
// changes. HSN/SAC codes here are starting values — confirm them with the company's CA.

export const INVOICE_ITEMS = [
  // Sold automatically when a coupon seller's plan is paid.
  { key: 'partner_coupons', name: 'Partner Coupons (Plan)', kind: 'service', hsnSac: '998399', unit: 'Plan', gstPercent: 18, gstRates: [18] },
  { key: 'sms_credits', name: 'Reminder SMS credits', kind: 'service', hsnSac: '998599', unit: 'Nos', gstPercent: 18, gstRates: [18] },
  // Sold by the super admin with a manual invoice.
  { key: 'platform_fee', name: 'Restaurant Platform Fee (Plan)', kind: 'service', hsnSac: '998599', unit: 'Plan', gstPercent: 18, gstRates: [18] },
  // The careers portal's ₹100 forms — the fee includes GST.
  { key: 'application_form', name: 'Paid Application Form', kind: 'service', hsnSac: '998599', unit: 'Nos', gstPercent: 18, gstRates: [18] },
  { key: 'interest_form', name: 'Paid Interest Form', kind: 'service', hsnSac: '998599', unit: 'Nos', gstPercent: 18, gstRates: [18] },
  { key: 'qr_stand', name: 'QR Stand', kind: 'product', hsnSac: '3926', unit: 'Nos', gstPercent: 18, gstRates: [0, 5, 18] },
  // Anything else the super admin types in.
  { key: 'other', name: 'Other', kind: 'service', hsnSac: '', unit: 'Nos', gstPercent: 18, gstRates: [0, 5, 12, 18, 28] },
];
export const INVOICE_ITEM_KEYS = INVOICE_ITEMS.map((i) => i.key);
export const GST_RATES = [0, 5, 12, 18, 28];
export const INVOICE_UNITS = ['Nos', 'Plan', 'Pcs', 'Month', 'Year', 'Set', 'Box', 'Kg'];

// Who bought it — the "Buyer Type" column of the tax report. Free text is allowed too.
export const BUYER_TYPES = ['Restaurant', 'Cafe', 'Cloud Kitchen', 'Salon', 'Spa', 'Grocery', 'Clothes', 'Job applicant', 'Business', 'Other'];

// What an invoice is linked to. `manual` = created by the super admin.
export const INVOICE_SOURCES = ['seller_plan', 'sms_credits', 'job_application', 'partner_application', 'manual'];
export const INVOICE_BUYER_KINDS = ['seller', 'restaurant', 'job_applicant', 'business_applicant', 'other'];

// GST state codes (first two digits of a GSTIN). CGST + SGST when the buyer is in Yulo's state,
// IGST otherwise.
export const INDIAN_STATES = [
  ['01', 'Jammu and Kashmir'], ['02', 'Himachal Pradesh'], ['03', 'Punjab'], ['04', 'Chandigarh'],
  ['05', 'Uttarakhand'], ['06', 'Haryana'], ['07', 'Delhi'], ['08', 'Rajasthan'], ['09', 'Uttar Pradesh'],
  ['10', 'Bihar'], ['11', 'Sikkim'], ['12', 'Arunachal Pradesh'], ['13', 'Nagaland'], ['14', 'Manipur'],
  ['15', 'Mizoram'], ['16', 'Tripura'], ['17', 'Meghalaya'], ['18', 'Assam'], ['19', 'West Bengal'],
  ['20', 'Jharkhand'], ['21', 'Odisha'], ['22', 'Chhattisgarh'], ['23', 'Madhya Pradesh'], ['24', 'Gujarat'],
  ['26', 'Dadra and Nagar Haveli and Daman and Diu'], ['27', 'Maharashtra'], ['29', 'Karnataka'], ['30', 'Goa'],
  ['31', 'Lakshadweep'], ['32', 'Kerala'], ['33', 'Tamil Nadu'], ['34', 'Puducherry'],
  ['35', 'Andaman and Nicobar Islands'], ['36', 'Telangana'], ['37', 'Andhra Pradesh'], ['38', 'Ladakh'],
].map(([code, name]) => ({ code, name }));

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');
const STATE_ALIASES = { orissa: 'Odisha', pondicherry: 'Puducherry', newdelhi: 'Delhi', nctofdelhi: 'Delhi', bangalore: 'Karnataka', jk: 'Jammu and Kashmir' };

/** "karnataka" / "KA"-less free text → "Karnataka"; unknown → the text as typed (trimmed) or null. */
export const canonicalState = (text) => {
  if (!text) return null;
  const n = norm(text);
  const hit = INDIAN_STATES.find((s) => norm(s.name) === n);
  if (hit) return hit.name;
  if (STATE_ALIASES[n]) return STATE_ALIASES[n];
  return String(text).trim() || null;
};

/** The state a GSTIN was issued in, or null. */
export const stateFromGstin = (gstin) => {
  const code = String(gstin ?? '').slice(0, 2);
  return INDIAN_STATES.find((s) => s.code === code)?.name ?? null;
};

export const GSTIN_PATTERN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
