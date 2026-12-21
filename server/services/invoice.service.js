import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { env } from '../config/env.js';
import { ABOUT } from '../config/appConfig.config.js';
import {
  BUYER_TYPES,
  GST_RATES,
  GSTIN_PATTERN,
  INDIAN_STATES,
  INVOICE_BUYER_KINDS,
  INVOICE_ITEMS,
  INVOICE_ITEM_KEYS,
  INVOICE_SOURCES,
  INVOICE_UNITS,
  canonicalState,
  stateFromGstin,
} from '../config/invoice.config.js';
import { partnerCategoryLabel } from '../config/partnerApplication.config.js';
import Invoice from '../models/Invoice.js';
import InvoiceSettings from '../models/InvoiceSettings.js';
import { nextSequence } from '../models/Counter.js';
import Seller from '../models/Seller.js';
import Restaurant from '../models/Restaurant.js';
import CouponCategory from '../models/CouponCategory.js';
import SellerSubscription from '../models/SellerSubscription.js';
import SmsCreditPurchase from '../models/SmsCreditPurchase.js';
import JobApplication from '../models/JobApplication.js';
import PartnerApplication from '../models/PartnerApplication.js';
import { ApiError } from '../utils/ApiError.js';
import { percentOf, splitInclusiveGst } from '../utils/money.js';
import logger from '../utils/logger.js';
import { createDocument, day, facts, heading, money, note, table } from './pdf/document.js';

// Tax invoices for everything Yulo sells (models/Invoice.js).
//
//   automatic  a coupon seller's plan or SMS credits, a careers-portal form fee — issued the moment
//              the payment is confirmed (hooks in sellerSubscription / smsCredits / jobApplication /
//              partnerApplication services) and, for anything paid before invoices existed or a hook
//              that failed, the next time the super admin opens the invoice list.
//   manual     written by the super admin (a restaurant's platform-fee plan, QR stands, …).
//
// Either kind can be edited by the super admin; the number never changes. GST: CGST + SGST when
// the buyer is in Yulo's state (or either state is unknown), IGST otherwise.

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const istDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const parse = (schema, data) => {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const flat = r.error.flatten();
    const first = Object.entries(flat.fieldErrors).map(([k, v]) => (v?.[0] ? `${k}: ${v[0]}` : null)).find(Boolean);
    throw new ApiError(400, 'VALIDATION_ERROR', first ?? flat.formErrors[0] ?? 'Invalid invoice', flat);
  }
  return r.data;
};

// ── Settings ──────────────────────────────────────────────────────────────────

const defaultSupplier = () => ({
  legalName: ABOUT.legalName,
  gstin: env.YULO_GSTIN || null,
  address: env.YULO_BILLING_ADDRESS || null,
  state: stateFromGstin(env.YULO_GSTIN) ?? null,
  email: ABOUT.supportEmail,
  phone: null,
});

/** The settings in force: stored values over the defaults; every default item is always present. */
export const getSettings = async () => {
  const stored = await InvoiceSettings.findById('invoice').lean();
  const supplier = { ...defaultSupplier() };
  for (const [k, v] of Object.entries(stored?.supplier ?? {})) if (v) supplier[k] = v;
  const storedItems = new Map((stored?.items ?? []).map((i) => [i.key, i]));
  const items = INVOICE_ITEMS.map((d) => {
    const s = storedItems.get(d.key);
    return s ? { ...d, ...s, gstRates: d.gstRates } : { ...d };
  });
  return { prefix: stored?.prefix || 'YS', supplier, items };
};

const settingsSchema = z.object({
  prefix: z.string().trim().regex(/^[A-Za-z0-9]{1,4}$/, 'Up to 4 letters or digits').transform((s) => s.toUpperCase()).optional(),
  supplier: z
    .object({
      legalName: z.string().trim().min(2).max(120),
      gstin: z.string().trim().toUpperCase().regex(GSTIN_PATTERN, 'Not a valid GSTIN').or(z.literal('')).nullable().optional(),
      address: z.string().trim().max(300).nullable().optional(),
      state: z.string().trim().max(60).nullable().optional(),
      email: z.string().trim().max(120).nullable().optional(),
      phone: z.string().trim().max(20).nullable().optional(),
    })
    .optional(),
  items: z
    .array(
      z.object({
        key: z.enum(INVOICE_ITEM_KEYS),
        name: z.string().trim().min(2).max(80),
        hsnSac: z.string().trim().regex(/^\d{0,8}$/, 'HSN/SAC is digits only').optional().default(''),
        unit: z.string().trim().min(1).max(20),
        gstPercent: z.number().refine((n) => GST_RATES.includes(n), 'GST rate must be 0, 5, 12, 18 or 28'),
      })
    )
    .optional(),
});

export const updateSettings = async (body, adminId) => {
  const data = parse(settingsSchema, body);
  const current = await getSettings();
  const $set = { updatedBy: adminId };
  if (data.prefix) $set.prefix = data.prefix;
  if (data.supplier) {
    $set.supplier = {
      ...data.supplier,
      gstin: data.supplier.gstin || null,
      state: canonicalState(data.supplier.state) ?? stateFromGstin(data.supplier.gstin) ?? null,
    };
  }
  if (data.items) {
    const byKey = new Map(data.items.map((i) => [i.key, i]));
    $set.items = current.items.map((d) => {
      const edit = byKey.get(d.key);
      if (edit && !d.gstRates.includes(edit.gstPercent)) {
        throw new ApiError(400, 'VALIDATION_ERROR', `${d.name}: GST can be ${d.gstRates.join(', ')} %`);
      }
      return { key: d.key, name: edit?.name ?? d.name, kind: d.kind, hsnSac: edit?.hsnSac ?? d.hsnSac, unit: edit?.unit ?? d.unit, gstPercent: edit?.gstPercent ?? d.gstPercent };
    });
  }
  await InvoiceSettings.updateOne({ _id: 'invoice' }, { $set }, { upsert: true });
  return getSettings();
};

/**
 * POST /api/admin/invoices/settings/apply-to-all — puts Yulo's details from Settings on every
 * invoice already issued (e.g. after testing with placeholder details, or a change of address).
 * The tax is split again for Yulo's state (CGST + SGST vs IGST); amounts don't change. Each
 * invoice changed records it in its history. Super admin only.
 */
export const applySupplierToAll = async (adminId) => {
  const { supplier } = await getSettings();
  const all = await Invoice.find({}).lean();
  let updated = 0;
  for (const inv of all) {
    if (JSON.stringify(canonical(inv.supplier)) === JSON.stringify(canonical(supplier))) continue;
    const totals = priced(inv.lines, supplier, inv.buyer);
    await Invoice.updateOne(
      { _id: inv._id },
      { $set: { supplier, ...totals }, $push: { edits: { at: new Date(), by: adminId, fields: ['supplier'], note: "Yulo's details updated from Settings" } } }
    );
    updated += 1;
  }
  return { updated, total: all.length };
};

// ── Numbers and money ─────────────────────────────────────────────────────────

/** Indian financial year (April–March, IST) of a date: 15 Nov 2026 → "2627". */
export const financialYearOf = (date) => {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
};

const nextNumber = async (prefix, fy) => `${prefix}/${fy}/${String(await nextSequence(`invoice:${fy}`)).padStart(5, '0')}`;

/**
 * One line's money. Exclusive prices (the default): taxable = qty × price − discount, GST on top.
 * GST-inclusive prices (`priceIncludesGst`, e.g. the ₹100 forms): the GST is taken out of
 * qty × price − discount, so the total stays exactly that amount.
 */
export const priceLine = (line, intraState) => {
  const gross = Math.round(line.quantity * line.unitPricePaise);
  const discount = Math.min(line.discountPaise ?? 0, gross);
  const net = gross - discount;
  let taxable;
  let gst;
  if (line.priceIncludesGst) {
    const split = splitInclusiveGst(net, line.gstPercent);
    taxable = split.base;
    gst = split.gst;
  } else {
    taxable = net;
    gst = percentOf(net, line.gstPercent);
  }
  const cgst = intraState ? Math.floor(gst / 2) : 0;
  const sgst = intraState ? gst - cgst : 0;
  const igst = intraState ? 0 : gst;
  return { ...line, discountPaise: discount, taxablePaise: taxable, cgstPaise: cgst, sgstPaise: sgst, igstPaise: igst, totalPaise: taxable + gst };
};

const sumOf = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);

const isIntraState = (supplierState, buyerState) => {
  const a = canonicalState(supplierState);
  const b = canonicalState(buyerState);
  return !a || !b || a.toLowerCase() === b.toLowerCase();
};

/** Lines + totals for a supplier/buyer pair. */
const priced = (lines, supplier, buyer) => {
  const intraState = isIntraState(supplier.state, buyer.state);
  const out = lines.map((l) => priceLine(l, intraState));
  return {
    intraState,
    lines: out,
    subtotalPaise: out.reduce((n, l) => n + Math.round(l.quantity * l.unitPricePaise), 0),
    discountPaise: sumOf(out, 'discountPaise'),
    taxablePaise: sumOf(out, 'taxablePaise'),
    cgstPaise: sumOf(out, 'cgstPaise'),
    sgstPaise: sumOf(out, 'sgstPaise'),
    igstPaise: sumOf(out, 'igstPaise'),
    totalPaise: sumOf(out, 'totalPaise'),
  };
};

// ── Buyers ────────────────────────────────────────────────────────────────────

/**
 * The store code printed on invoices — the same one the super admin portal shows on the store
 * pages ("STORE-1A2B", yulo_super_admin src/lib/format.js storeCode) and "SELLER-…" for sellers.
 */
export const storeCodeOf = (kind, id) => {
  const tail = String(id ?? '').slice(-4).toUpperCase();
  if (!tail) return null;
  return kind === 'restaurant' ? `STORE-${tail}` : kind === 'seller' ? `SELLER-${tail}` : null;
};

const restaurantType = (category) => {
  const c = String(category ?? '').toLowerCase();
  if (c.includes('cloud')) return 'Cloud Kitchen';
  if (c.includes('cafe') || c.includes('café')) return 'Cafe';
  return 'Restaurant';
};

const sellerBuyer = async (sellerId) => {
  const s = await Seller.findById(sellerId).select('businessName gstNumber address businessPhone owner.name owner.phone categoryId').lean();
  if (!s) return null;
  const category = s.categoryId ? await CouponCategory.findById(s.categoryId).select('name').lean() : null;
  const a = s.address ?? {};
  return {
    kind: 'seller',
    refId: s._id,
    type: category?.name ?? 'Business',
    businessName: s.businessName,
    contactName: s.owner?.name ?? null,
    phone: s.businessPhone ?? s.owner?.phone ?? null,
    gstin: s.gstNumber ?? null,
    address: [a.line1, a.line2].filter(Boolean).join(', ') || null,
    city: a.city ?? null,
    state: canonicalState(a.state) ?? stateFromGstin(s.gstNumber),
    pincode: a.pincode ?? null,
    storeCode: storeCodeOf('seller', s._id),
  };
};

const restaurantBuyer = async (restaurantId) => {
  const r = await Restaurant.findById(restaurantId).select('name category address phone email settings.gstNumber settings.gstLegalName settings.ownerName').lean();
  if (!r) return null;
  const a = r.address ?? {};
  return {
    kind: 'restaurant',
    refId: r._id,
    type: restaurantType(r.category),
    // Billed to the registered business behind the GSTIN ("AR Trading"), not the brand the
    // customers see ("KFC"); the store code still says which store it is.
    businessName: r.settings?.gstLegalName?.trim() || r.name,
    contactName: r.settings?.ownerName ?? null,
    phone: r.phone ?? null,
    email: r.email ?? null,
    gstin: r.settings?.gstNumber ? String(r.settings.gstNumber).toUpperCase() : null,
    address: a.street ?? null,
    city: a.city ?? null,
    state: canonicalState(a.state) ?? stateFromGstin(r.settings?.gstNumber),
    pincode: a.pincode ?? null,
    storeCode: storeCodeOf('restaurant', r._id),
  };
};

/** Super admin "Bill to" search: sellers and restaurants by name, with their details filled in. */
export const searchBuyers = async ({ q, kind } = {}) => {
  const text = String(q ?? '').trim().slice(0, 60);
  const rx = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const [sellers, restaurants] = await Promise.all([
    kind === 'restaurant' ? [] : Seller.find(rx ? { businessName: rx } : {}).select('businessName address.city').sort({ businessName: 1 }).limit(10).lean(),
    kind === 'seller' ? [] : Restaurant.find(rx ? { $or: [{ name: rx }, { 'settings.gstLegalName': rx }] } : {}).select('name address.city settings.gstLegalName').sort({ name: 1 }).limit(10).lean(),
  ]);
  return {
    buyers: [
      ...restaurants.map((r) => ({
        kind: 'restaurant',
        id: String(r._id),
        // "KFC (AR Trading)" so the super admin finds the store by either name.
        name: r.settings?.gstLegalName?.trim() && r.settings.gstLegalName.trim() !== r.name ? `${r.name} (${r.settings.gstLegalName.trim()})` : r.name,
        city: r.address?.city ?? null,
        storeCode: storeCodeOf('restaurant', r._id),
      })),
      ...sellers.map((s) => ({ kind: 'seller', id: String(s._id), name: s.businessName, city: s.address?.city ?? null, storeCode: storeCodeOf('seller', s._id) })),
    ],
  };
};

/** The full details of one seller / restaurant, to fill the "Bill to" form. */
export const buyerDetails = async (kind, id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'NOT_FOUND', 'Buyer not found');
  const buyer = kind === 'seller' ? await sellerBuyer(id) : kind === 'restaurant' ? await restaurantBuyer(id) : null;
  if (!buyer) throw new ApiError(404, 'NOT_FOUND', 'Buyer not found');
  return { buyer: { ...buyer, refId: String(buyer.refId) } };
};

// ── Automatic invoices ────────────────────────────────────────────────────────

const itemOf = (settings, key) => settings.items.find((i) => i.key === key);
const lineFor = (item, fields) => ({ itemKey: item.key, name: item.name, kind: item.kind, hsnSac: item.hsnSac, unit: item.unit, gstPercent: item.gstPercent, quantity: 1, discountPaise: 0, ...fields });

/**
 * The line for a priced sale. Normally the price before GST, as sold. When the super admin
 * recorded an offline payment of a different amount ("Amount Received" with a reason), the
 * invoice is for the money actually received, GST taken out of it.
 */
const paidLine = (item, { description, pricePaise, totalPaise, gstPercent, paidPaise }) =>
  paidPaise != null && paidPaise !== totalPaise
    ? lineFor(item, { description: `${description} — amount received`, unitPricePaise: paidPaise, gstPercent, priceIncludesGst: true })
    : lineFor(item, { description, unitPricePaise: pricePaise, gstPercent });

const PAYMENT_LABEL = (p) => (p?.method === 'manual' ? `Amount received${p.manual?.mode ? ` (${p.manual.mode.toUpperCase()})` : ''}` : 'Online (Razorpay)');
const referenceOf = (p) => (p?.method === 'manual' ? p.manual?.reference ?? null : p?.razorpayPaymentId ?? null);

// Each builder: the source document → { issuedAt, buyer, lines, payment } or null when not paid.
const BUILDERS = {
  seller_plan: {
    Model: SellerSubscription,
    paidFilter: { activatedAt: { $ne: null }, status: { $in: ['active', 'exhausted'] } },
    build: async (s, settings) => {
      const p = s.planSnapshot;
      const item = itemOf(settings, 'partner_coupons');
      const handling = p.handlingFeePaise ?? 0;
      const description = `${p.name} plan — ${p.couponAllocation.toLocaleString('en-IN')} coupons${handling ? ` (incl. ₹${(handling / 100).toFixed(2)} payment handling fee)` : ''}`;
      return {
        issuedAt: s.activatedAt,
        buyer: await sellerBuyer(s.sellerId),
        // The rate the plan was sold at, so the invoice matches what was paid.
        lines: [paidLine(item, { description, pricePaise: p.basePricePaise + handling, totalPaise: p.totalPaise, gstPercent: p.gstPercent, paidPaise: s.payment?.amountPaise })],
        payment: { status: 'paid', method: PAYMENT_LABEL(s.payment), reference: referenceOf(s.payment), paidAt: s.activatedAt },
      };
    },
  },
  sms_credits: {
    Model: SmsCreditPurchase,
    paidFilter: { status: 'paid' },
    build: async (p, settings) => {
      const item = itemOf(settings, 'sms_credits');
      return {
        issuedAt: p.paidAt ?? p.updatedAt,
        buyer: await sellerBuyer(p.sellerId),
        lines: [paidLine(item, { description: `${p.credits.toLocaleString('en-IN')} SMS credits`, pricePaise: p.pricePaise, totalPaise: p.totalPaise, gstPercent: p.gstPercent, paidPaise: p.payment?.amountPaise })],
        payment: { status: 'paid', method: PAYMENT_LABEL(p.payment), reference: referenceOf(p.payment), paidAt: p.paidAt },
      };
    },
  },
  job_application: {
    Model: JobApplication,
    paidFilter: { 'payment.status': 'paid' },
    build: async (a, settings) => {
      const item = itemOf(settings, 'application_form');
      return {
        issuedAt: a.payment.paidAt ?? a.submittedAt ?? a.updatedAt,
        buyer: { kind: 'job_applicant', refId: a._id, type: 'Job applicant', businessName: null, contactName: a.fullName, phone: a.phone, email: a.email ?? null, city: a.city ?? null, state: canonicalState(a.state) },
        lines: [lineFor(item, { description: a.applicationNumber ? `Application ${a.applicationNumber}` : '', unitPricePaise: a.payment.amountPaise, priceIncludesGst: true })],
        payment: { status: 'paid', method: 'Online (Razorpay)', reference: a.payment.razorpayPaymentId ?? null, paidAt: a.payment.paidAt },
      };
    },
  },
  partner_application: {
    Model: PartnerApplication,
    paidFilter: { 'payment.status': 'paid' },
    build: async (a, settings) => {
      const item = itemOf(settings, 'interest_form');
      return {
        issuedAt: a.payment.paidAt ?? a.submittedAt ?? a.updatedAt,
        buyer: {
          kind: 'business_applicant',
          refId: a._id,
          type: partnerCategoryLabel(a.category, a.otherCategory) ?? 'Business',
          businessName: a.businessName,
          contactName: a.ownerName,
          phone: a.phone,
          gstin: a.gstNumber ?? null,
          address: a.address ?? null,
          city: a.city ?? null,
          state: canonicalState(a.state) ?? stateFromGstin(a.gstNumber),
        },
        lines: [lineFor(item, { description: a.applicationNumber ? `Seller application ${a.applicationNumber}` : '', unitPricePaise: a.payment.amountPaise, priceIncludesGst: true })],
        payment: { status: 'paid', method: 'Online (Razorpay)', reference: a.payment.razorpayPaymentId ?? null, paidAt: a.payment.paidAt },
      };
    },
  },
};

// Only numbered invoices are shown anywhere: one saved a moment ago gets its number next.
const NUMBERED = { invoiceNumber: { $type: 'string' } };

/** Gives a saved invoice its number, once (guarded on still having none). Returns the invoice. */
const assignNumber = async (invoice, prefix) => {
  if (invoice.invoiceNumber) return invoice;
  const invoiceNumber = await nextNumber(prefix, invoice.financialYear);
  const updated = await Invoice.findOneAndUpdate({ _id: invoice._id, invoiceNumber: null }, { $set: { invoiceNumber } }, { new: true }).lean();
  return updated ?? Invoice.findById(invoice._id).lean();
};

// Saved first, numbered second: a duplicate (the same sale confirmed twice at once) is refused by
// the unique source index before it can take a number, so the series never has a gap.
const insertInvoice = async ({ settings, issuedAt, source, buyer, lines, payment, notes = '', createdBy = null }) => {
  const supplier = { ...settings.supplier };
  const totals = priced(lines, supplier, buyer);
  const financialYear = financialYearOf(issuedAt);
  const saved = await Invoice.create({ invoiceNumber: null, financialYear, issuedAt, source, supplier, buyer, ...totals, payment, notes, createdBy });
  return assignNumber(saved.toObject(), settings.prefix);
};

/**
 * The invoice for a paid sale — created once. Safe to call repeatedly or concurrently: a second
 * call finds the first one (or loses the unique index race and reads it). Returns null when the
 * source isn't paid.
 */
export const issueForSource = async (kind, id) => {
  const builder = BUILDERS[kind];
  if (!builder || !id) return null;
  const existing = await Invoice.findOne({ 'source.kind': kind, 'source.id': id }).lean();
  if (existing) return existing;
  const doc = await builder.Model.findOne({ _id: id, ...builder.paidFilter }).lean();
  if (!doc) return null;
  const settings = await getSettings();
  const built = await builder.build(doc, settings);
  if (!built.buyer) return null;
  try {
    return await insertInvoice({ settings, ...built, source: { kind, id: doc._id } });
  } catch (err) {
    if (err?.code === 11000 && /source/.test(err.message)) return Invoice.findOne({ 'source.kind': kind, 'source.id': id }).lean();
    throw err;
  }
};

/** For the payment hooks: issue the invoice, never failing the payment if it can't be. */
export const issueForSourceSafely = async (kind, id) => {
  try {
    return await issueForSource(kind, id);
  } catch (err) {
    logger.error({ kind, id: String(id), err: err?.message ?? String(err) }, 'Could not issue the invoice — it will be issued when the invoice list is next opened');
    return null;
  }
};

/** Invoices for every paid sale that has none yet (paid before invoices existed, or a failed hook). */
// When each kind of sale was paid — the backfill numbers them in that order.
const PAID_AT = {
  seller_plan: (d) => d.activatedAt,
  sms_credits: (d) => d.paidAt ?? d.updatedAt,
  job_application: (d) => d.payment?.paidAt ?? d.submittedAt ?? d.updatedAt,
  partner_application: (d) => d.payment?.paidAt ?? d.submittedAt ?? d.updatedAt,
};
const PAID_AT_FIELDS = 'activatedAt paidAt updatedAt submittedAt payment.paidAt';

// One backfill at a time in this process: two admins opening the list together share it.
let backfill = null;
export const issueMissing = () => {
  backfill ??= runBackfill().finally(() => {
    backfill = null;
  });
  return backfill;
};

const runBackfill = async () => {
  // An invoice saved but never numbered (the server stopped in between) gets its number — only
  // once it is a minute old, so one being numbered right now is left to its own request.
  const stale = await Invoice.find({ invoiceNumber: null, createdAt: { $lt: new Date(Date.now() - 60_000) } }).sort({ issuedAt: 1 }).lean();
  if (stale.length) {
    const { prefix } = await getSettings();
    for (const inv of stale) await assignNumber(inv, prefix);
  }
  const missing = [];
  for (const [kind, builder] of Object.entries(BUILDERS)) {
    const have = await Invoice.distinct('source.id', { 'source.kind': kind });
    const docs = await builder.Model.find({ ...builder.paidFilter, _id: { $nin: have } }).select(PAID_AT_FIELDS).lean();
    for (const d of docs) missing.push({ kind, id: d._id, at: new Date(PAID_AT[kind](d) ?? 0) });
  }
  // Oldest sale first, so the numbers run in the order the sales happened.
  missing.sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id)));
  let created = 0;
  for (const m of missing) if (await issueForSourceSafely(m.kind, m.id)) created += 1;
  return created;
};

// ── Manual invoices and edits ─────────────────────────────────────────────────

const paise = z.number().int().min(0).max(1_000_000_000);
const lineInput = z.object({
  itemKey: z.enum(INVOICE_ITEM_KEYS),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(200).optional().default(''),
  hsnSac: z.string().trim().regex(/^\d{0,8}$/, 'HSN/SAC is digits only').optional(),
  quantity: z.number().positive().max(100000),
  unit: z.string().trim().min(1).max(20).optional(),
  unitPricePaise: paise,
  discountPaise: paise.optional().default(0),
  gstPercent: z.number().refine((n) => GST_RATES.includes(n), 'GST rate must be 0, 5, 12, 18 or 28'),
  priceIncludesGst: z.boolean().optional().default(false),
});
const buyerInput = z.object({
  kind: z.enum(INVOICE_BUYER_KINDS),
  refId: objectId.nullable().optional(),
  type: z.string().trim().max(60).nullable().optional(),
  businessName: z.string().trim().max(120).nullable().optional(),
  contactName: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(20).nullable().optional(),
  email: z.string().trim().max(120).nullable().optional(),
  gstin: z.string().trim().toUpperCase().regex(GSTIN_PATTERN, 'Buyer GSTIN is not valid').or(z.literal('')).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  state: z.string().trim().max(60).nullable().optional(),
  pincode: z.string().trim().max(10).nullable().optional(),
  storeCode: z.string().trim().max(20).nullable().optional(),
});
const invoiceInput = z.object({
  issuedAt: z.coerce.date().optional(),
  buyer: buyerInput,
  lines: z.array(lineInput).min(1, 'Add at least one item').max(50),
  payment: z
    .object({
      status: z.enum(['paid', 'unpaid']).default('paid'),
      method: z.string().trim().max(60).nullable().optional(),
      reference: z.string().trim().max(80).nullable().optional(),
      paidAt: z.coerce.date().nullable().optional(),
    })
    .optional(),
  notes: z.string().trim().max(500).optional().default(''),
});

// For edits: nothing defaulted, so a field left out keeps what the invoice has (a default here
// once wiped the notes and turned an unpaid invoice paid).
const invoiceEdit = z.object({
  issuedAt: z.coerce.date().optional(),
  buyer: buyerInput.optional(),
  lines: z.array(lineInput).min(1, 'Add at least one item').max(50).optional(),
  payment: z
    .object({
      status: z.enum(['paid', 'unpaid']).optional(),
      method: z.string().trim().max(60).nullable().optional(),
      reference: z.string().trim().max(80).nullable().optional(),
      paidAt: z.coerce.date().nullable().optional(),
    })
    .optional(),
  notes: z.string().trim().max(500).optional(),
  editNote: z.string().trim().max(200).optional(),
});

const BUYER_MODELS = { seller: Seller, restaurant: Restaurant, job_applicant: JobApplication, business_applicant: PartnerApplication };

/** A buyer linked to a seller / restaurant / application must exist — else nobody would see it. */
const checkBuyerRef = async (buyer) => {
  if (!buyer.refId) return;
  if (!(await BUYER_MODELS[buyer.kind].exists({ _id: buyer.refId }))) throw new ApiError(400, 'VALIDATION_ERROR', 'That buyer no longer exists — pick them again');
};

const normaliseBuyer = (b) => {
  if (!b.businessName && !b.contactName) throw new ApiError(400, 'VALIDATION_ERROR', 'Enter the business name or the buyer name');
  if (b.refId && !BUYER_MODELS[b.kind]) b.refId = null;
  return {
    ...b,
    refId: b.refId ?? null,
    gstin: b.gstin || null,
    state: canonicalState(b.state) ?? stateFromGstin(b.gstin) ?? null,
  };
};

// `keep`: rates already on the invoice being edited (a plan sold at another rate stays editable).
const normaliseLines = (lines, settings, keep = []) =>
  lines.map((l) => {
    const item = itemOf(settings, l.itemKey);
    const kept = keep.some((k) => k.itemKey === l.itemKey && k.gstPercent === l.gstPercent);
    if (!item.gstRates.includes(l.gstPercent) && !kept) throw new ApiError(400, 'VALIDATION_ERROR', `${item.name}: GST can be ${item.gstRates.join(', ')} %`);
    return {
      itemKey: l.itemKey,
      name: l.name || item.name,
      description: l.description ?? '',
      kind: item.kind,
      hsnSac: l.hsnSac ?? item.hsnSac,
      quantity: l.quantity,
      unit: l.unit || item.unit,
      unitPricePaise: l.unitPricePaise,
      discountPaise: l.discountPaise ?? 0,
      gstPercent: l.gstPercent,
      priceIncludesGst: Boolean(l.priceIncludesGst),
    };
  });

/** POST /api/admin/invoices — a manual invoice. */
export const createManual = async (body, adminId) => {
  const data = parse(invoiceInput, body);
  const settings = await getSettings();
  const buyer = normaliseBuyer(data.buyer);
  await checkBuyerRef(buyer);
  // A seller / restaurant picked from the list carries its store code.
  if (buyer.refId && !buyer.storeCode) buyer.storeCode = storeCodeOf(buyer.kind, buyer.refId);
  const issuedAt = data.issuedAt ?? new Date();
  const payment = { status: data.payment?.status ?? 'paid', method: data.payment?.method ?? null, reference: data.payment?.reference ?? null, paidAt: data.payment?.status === 'unpaid' ? null : data.payment?.paidAt ?? issuedAt };
  const invoice = await insertInvoice({ settings, issuedAt, source: { kind: 'manual', id: null }, buyer, lines: normaliseLines(data.lines, settings), payment, notes: data.notes, createdBy: adminId });
  return { invoice: view(invoice) };
};

// Compared by value: key order, ids vs strings, '' vs null and dates vs ISO strings don't count
// as changes (they once put every field in the history on every save).
const canonical = (v) => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof mongoose.Types.ObjectId) return String(v);
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]).filter(([, x]) => x !== null));
  return v;
};
const LINE_FIELDS = ['itemKey', 'name', 'description', 'hsnSac', 'quantity', 'unit', 'unitPricePaise', 'discountPaise', 'gstPercent', 'priceIncludesGst'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));
const BUYER_FIELDS = ['kind', 'refId', 'type', 'businessName', 'contactName', 'phone', 'email', 'gstin', 'address', 'city', 'state', 'pincode', 'storeCode'];
const comparable = {
  issuedAt: (i) => new Date(i.issuedAt).toISOString(),
  buyer: (i) => pick(i.buyer, BUYER_FIELDS),
  lines: (i) => i.lines.map((l) => ({ ...pick(l, LINE_FIELDS), priceIncludesGst: Boolean(l.priceIncludesGst) })),
  payment: (i) => pick(i.payment, ['status', 'method', 'reference', 'paidAt']),
  notes: (i) => i.notes ?? '',
};
const changedFields = (before, after) =>
  Object.entries(comparable)
    .filter(([, f]) => JSON.stringify(canonical(f(before))) !== JSON.stringify(canonical(f(after))))
    .map(([k]) => k);

/** PATCH /api/admin/invoices/:id — edit any invoice; the number stays. */
export const updateInvoice = async (id, body, adminId) => {
  const invoice = await load(id);
  if (invoice.status === 'cancelled') throw new ApiError(409, 'INVALID_STATE', 'A cancelled invoice cannot be edited');
  const data = parse(invoiceEdit, body);
  const settings = await getSettings();
  const issuedAt = data.issuedAt ?? invoice.issuedAt;
  if (financialYearOf(issuedAt) !== invoice.financialYear) {
    throw new ApiError(400, 'VALIDATION_ERROR', `The date must stay in financial year 20${invoice.financialYear.slice(0, 2)}–${invoice.financialYear.slice(2)} (the invoice number belongs to it)`);
  }
  const buyer = data.buyer ? normaliseBuyer({ ...data.buyer }) : invoice.buyer;
  if (data.buyer) await checkBuyerRef(buyer);
  const lines = data.lines ? normaliseLines(data.lines, settings, invoice.lines) : invoice.lines;
  const totals = priced(lines, invoice.supplier, buyer);
  let payment = invoice.payment;
  if (data.payment) {
    // Only what was sent changes.
    const merged = { ...invoice.payment, ...Object.fromEntries(Object.entries(data.payment).filter(([, v]) => v !== undefined)) };
    payment = { status: merged.status ?? 'paid', method: merged.method ?? null, reference: merged.reference ?? null, paidAt: merged.status === 'unpaid' ? null : merged.paidAt ?? issuedAt };
  }
  const next = { issuedAt, buyer, ...totals, payment, notes: data.notes ?? invoice.notes };
  const fields = changedFields(invoice, { ...next, lines: totals.lines });
  if (!fields.length) return { invoice: view(invoice) };
  const updated = await Invoice.findByIdAndUpdate(
    invoice._id,
    { $set: next, $push: { edits: { at: new Date(), by: adminId, fields, note: data.editNote ?? null } } },
    { new: true, runValidators: true }
  ).lean();
  return { invoice: view(updated) };
};

/** POST /api/admin/invoices/:id/cancel — keeps the number, drops it from the tax report. */
export const cancelInvoice = async (id, { reason } = {}, adminId) => {
  const invoice = await load(id);
  if (invoice.status === 'cancelled') return { invoice: view(invoice) };
  const text = String(reason ?? '').trim();
  if (text.length < 3) throw new ApiError(400, 'VALIDATION_ERROR', 'Say why the invoice is cancelled');
  const updated = await Invoice.findByIdAndUpdate(
    invoice._id,
    { $set: { status: 'cancelled', cancelledAt: new Date(), cancelReason: text.slice(0, 200) }, $push: { edits: { at: new Date(), by: adminId, fields: ['status'], note: `Cancelled: ${text.slice(0, 200)}` } } },
    { new: true }
  ).lean();
  return { invoice: view(updated) };
};

// ── Reads ─────────────────────────────────────────────────────────────────────

const SOURCE_LABEL = { seller_plan: 'Coupon plan', sms_credits: 'SMS credits', job_application: 'Job application', partner_application: 'Seller application', manual: 'Manual' };

const view = (i) => ({
  _id: String(i._id),
  invoiceNumber: i.invoiceNumber,
  financialYear: i.financialYear,
  issuedAt: i.issuedAt,
  source: { kind: i.source.kind, id: i.source.id ? String(i.source.id) : null, label: SOURCE_LABEL[i.source.kind] },
  supplier: i.supplier,
  buyer: { ...i.buyer, refId: i.buyer.refId ? String(i.buyer.refId) : null },
  intraState: i.intraState,
  lines: i.lines,
  subtotalPaise: i.subtotalPaise,
  discountPaise: i.discountPaise,
  taxablePaise: i.taxablePaise,
  cgstPaise: i.cgstPaise,
  sgstPaise: i.sgstPaise,
  igstPaise: i.igstPaise,
  gstPaise: i.cgstPaise + i.sgstPaise + i.igstPaise,
  totalPaise: i.totalPaise,
  payment: i.payment,
  notes: i.notes,
  status: i.status,
  cancelledAt: i.cancelledAt ?? null,
  cancelReason: i.cancelReason ?? null,
  edited: (i.edits ?? []).length > 0,
  edits: i.edits ?? [],
  createdAt: i.createdAt,
});

const load = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'NOT_FOUND', 'Invoice not found');
  const invoice = await Invoice.findOne({ _id: id, ...NUMBERED }).lean();
  if (!invoice) throw new ApiError(404, 'NOT_FOUND', 'Invoice not found');
  return invoice;
};

export const listFilterSchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    from: istDate.optional(),
    to: istDate.optional(),
    item: z.enum(INVOICE_ITEM_KEYS).optional(),
    source: z.enum(INVOICE_SOURCES).optional(),
    buyerKind: z.enum(INVOICE_BUYER_KINDS).optional(),
    buyerType: z.string().trim().max(60).optional(),
    status: z.enum(['issued', 'cancelled']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(20),
  })
  .refine((f) => !f.from || !f.to || f.from <= f.to, { message: '`from` must not be after `to`', path: ['from'] });

const istMidnight = (ymd) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() - IST_OFFSET_MS);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const queryOf = (f) => {
  const q = { ...NUMBERED };
  if (f.from || f.to) {
    q.issuedAt = {};
    if (f.from) q.issuedAt.$gte = istMidnight(f.from);
    if (f.to) q.issuedAt.$lt = new Date(istMidnight(f.to).getTime() + DAY_MS);
  }
  if (f.item) q['lines.itemKey'] = f.item;
  if (f.source) q['source.kind'] = f.source;
  if (f.buyerKind) q['buyer.kind'] = f.buyerKind;
  if (f.buyerType) q['buyer.type'] = new RegExp(`^${escapeRegex(f.buyerType)}$`, 'i');
  if (f.status) q.status = f.status;
  if (f.q) {
    const rx = new RegExp(escapeRegex(f.q), 'i');
    q.$or = [{ invoiceNumber: rx }, { 'buyer.businessName': rx }, { 'buyer.contactName': rx }, { 'buyer.phone': rx }, { 'buyer.gstin': rx }, { 'buyer.storeCode': rx }];
  }
  return q;
};

/** GET /api/admin/invoices — a page of invoices, newest first, with totals over everything filtered. */
export const listInvoices = async (query) => {
  await issueMissing();
  const f = parse(listFilterSchema, query);
  const q = queryOf(f);
  const [rows, total, sums] = await Promise.all([
    Invoice.find(q).sort({ issuedAt: -1, invoiceNumber: -1 }).skip((f.page - 1) * f.limit).limit(f.limit).lean(),
    Invoice.countDocuments(q),
    Invoice.aggregate([
      // Cancelled invoices never count towards the totals.
      { $match: { ...q, status: f.status === 'cancelled' ? '__none__' : 'issued' } },
      { $group: { _id: null, count: { $sum: 1 }, taxablePaise: { $sum: '$taxablePaise' }, cgstPaise: { $sum: '$cgstPaise' }, sgstPaise: { $sum: '$sgstPaise' }, igstPaise: { $sum: '$igstPaise' }, totalPaise: { $sum: '$totalPaise' } } },
    ]),
  ]);
  const s = sums[0] ?? { count: 0, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 0 };
  delete s._id;
  return { invoices: rows.map(view), total, page: f.page, limit: f.limit, pages: Math.max(1, Math.ceil(total / f.limit)), summary: s };
};

export const invoiceDetail = async (id) => ({ invoice: view(await load(id)) });

/** What the invoice forms need: items, rates, units, buyer types, states and the settings. */
export const meta = async () => ({
  settings: await getSettings(),
  gstRates: GST_RATES,
  units: INVOICE_UNITS,
  buyerTypes: BUYER_TYPES,
  states: INDIAN_STATES.map((s) => s.name),
  sources: INVOICE_SOURCES.map((k) => ({ key: k, label: SOURCE_LABEL[k] })),
});

// ── Seller and restaurant apps ────────────────────────────────────────────────

/** A seller's / restaurant's own invoices, newest first. */
export const listForBuyer = async (kind, refId, { page = 1, limit = 20 } = {}) => {
  // A purchase paid a moment ago whose hook failed still shows up.
  if (kind === 'seller') {
    const [subs, sms] = await Promise.all([
      SellerSubscription.find({ sellerId: refId, ...BUILDERS.seller_plan.paidFilter }).select('_id').lean(),
      SmsCreditPurchase.find({ sellerId: refId, status: 'paid' }).select('_id').lean(),
    ]);
    const have = new Set((await Invoice.distinct('source.id', { 'buyer.kind': 'seller', 'buyer.refId': refId })).map(String));
    for (const s of subs) if (!have.has(String(s._id))) await issueForSourceSafely('seller_plan', s._id);
    for (const p of sms) if (!have.has(String(p._id))) await issueForSourceSafely('sms_credits', p._id);
  }
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 20));
  const q = { 'buyer.kind': kind, 'buyer.refId': refId, ...NUMBERED };
  const [rows, total] = await Promise.all([
    Invoice.find(q).sort({ issuedAt: -1, invoiceNumber: -1 }).skip((p - 1) * l).limit(l).lean(),
    Invoice.countDocuments(q),
  ]);
  return { invoices: rows.map(buyerView), total, page: p, limit: l, pages: Math.max(1, Math.ceil(total / l)) };
};

// What a buyer sees: no edit history or internal source ids.
const buyerView = (i) => {
  const v = view(i);
  delete v.edits;
  delete v.edited;
  delete v.source.id;
  return v;
};

const loadForBuyer = async (kind, refId, id) => {
  const invoice = await load(id);
  if (invoice.buyer.kind !== kind || String(invoice.buyer.refId) !== String(refId)) throw new ApiError(404, 'NOT_FOUND', 'Invoice not found');
  return invoice;
};

export const detailForBuyer = async (kind, refId, id) => ({ invoice: buyerView(await loadForBuyer(kind, refId, id)) });
export const pdfForBuyer = async (kind, refId, id) => buildPdf(await loadForBuyer(kind, refId, id));

// ── PDF ───────────────────────────────────────────────────────────────────────

const IST = 'Asia/Kolkata';
const qty = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

const buildPdf = async (i, { now = new Date() } = {}) => {
  const { doc, done } = createDocument({ title: i.status === 'cancelled' ? 'Tax Invoice (Cancelled)' : 'Tax Invoice', subtitle: `${i.invoiceNumber} · ${day(i.issuedAt, IST, true)}`, timezone: IST, now });
  heading(doc, 'Sold by');
  facts(doc, [
    ['Name', i.supplier.legalName ?? '—'],
    i.supplier.gstin ? ['GSTIN', i.supplier.gstin] : null,
    i.supplier.address ? ['Address', i.supplier.address] : null,
    i.supplier.state ? ['State', i.supplier.state] : null,
    i.supplier.email ? ['Email', i.supplier.email] : null,
  ].filter(Boolean));
  const b = i.buyer;
  heading(doc, 'Billed to');
  facts(doc, [
    b.businessName ? ['Business', b.businessName] : null,
    b.contactName ? ['Name', b.contactName] : null,
    b.type ? ['Buyer type', b.type] : null,
    b.gstin ? ['GSTIN', b.gstin] : null,
    b.storeCode ? ['Store code', b.storeCode] : null,
    [b.address, b.city, b.state, b.pincode].some(Boolean) ? ['Address', [b.address, b.city, b.state, b.pincode].filter(Boolean).join(', ')] : null,
    b.phone ? ['Phone', b.phone] : null,
    ['Place of supply', b.state ?? (i.supplier.state ? `${i.supplier.state} (buyer's state not on record)` : 'Not on record')],
  ].filter(Boolean));
  heading(doc, 'Items');
  // One line per item; a description goes underneath, so a long one never spills over the rows.
  const itemWidth = (doc.page.width - doc.page.margins.left - doc.page.margins.right) * 0.25 - 10;
  const fit = (text) => {
    doc.font('regular').fontSize(9);
    if (doc.widthOfString(text) <= itemWidth) return text;
    let t = text;
    while (t.length > 1 && doc.widthOfString(`${t}…`) > itemWidth) t = t.slice(0, -1);
    return `${t.trimEnd()}…`;
  };
  table(
    doc,
    [
      { header: 'Item', width: 0.25 },
      { header: 'HSN/SAC', width: 0.1 },
      { header: 'Qty', width: 0.1, align: 'right' },
      { header: 'Rate', width: 0.12, align: 'right' },
      { header: 'Discount', width: 0.1, align: 'right' },
      { header: 'Taxable', width: 0.12, align: 'right' },
      { header: 'GST', width: 0.07, align: 'right' },
      { header: 'Amount', width: 0.14, align: 'right' },
    ],
    i.lines.map((l, idx) => [
      fit(`${i.lines.length > 1 ? `${idx + 1}. ` : ''}${l.name}`),
      l.hsnSac || '—',
      `${qty(l.quantity)} ${l.unit}`,
      money(l.unitPricePaise),
      l.discountPaise ? money(l.discountPaise) : '—',
      money(l.taxablePaise),
      `${l.gstPercent}%`,
      money(l.totalPaise),
    ])
  );
  const details = i.lines
    .map((l, idx) => [l.description && `${i.lines.length > 1 ? `${idx + 1}. ` : ''}${l.name}: ${l.description}`, l.priceIncludesGst && `${l.name}: the price includes GST`])
    .flat()
    .filter(Boolean);
  for (const d of details) note(doc, d);
  heading(doc, 'Amount');
  facts(doc, [
    ['Taxable amount', money(i.taxablePaise)],
    i.discountPaise ? ['Discount (included above)', money(i.discountPaise)] : null,
    ...(i.intraState ? [['CGST', money(i.cgstPaise)], ['SGST', money(i.sgstPaise)]] : [['IGST', money(i.igstPaise)]]),
    ['Net payable', money(i.totalPaise)],
  ].filter(Boolean));
  heading(doc, 'Payment');
  facts(doc, [
    ['Status', i.payment?.status === 'unpaid' ? 'Unpaid' : 'Paid'],
    i.payment?.method ? ['Paid by', i.payment.method] : null,
    i.payment?.reference ? ['Reference', i.payment.reference] : null,
    i.payment?.paidAt ? ['Paid on', day(i.payment.paidAt, IST, true)] : null,
  ].filter(Boolean));
  if (i.notes) note(doc, i.notes);
  if (i.status === 'cancelled') note(doc, `This invoice was cancelled${i.cancelReason ? `: ${i.cancelReason}` : ''}.`);
  note(doc, 'This is a computer-generated invoice and needs no signature.');
  const { buffer, text } = await done();
  return { buffer, text, filename: `invoice-${i.invoiceNumber.replace(/\//g, '-')}.pdf` };
};

export const invoicePdf = async (id) => buildPdf(await load(id));

// ── Tax report (Excel) ────────────────────────────────────────────────────────

const istDateTime = (d) => (d ? new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '');
const rupees = (p) => Math.round(p ?? 0) / 100;

const TAX_COLUMNS = [
  { header: 'Date & Time', key: 'at', width: 18 },
  { header: 'Buyer Type', key: 'buyerType', width: 16 },
  { header: 'Buyer State', key: 'state', width: 16 },
  { header: 'Buyer City', key: 'city', width: 14 },
  { header: 'Business Name', key: 'business', width: 26 },
  { header: 'Buyer GST No.', key: 'gstin', width: 18 },
  { header: 'Store Code', key: 'storeCode', width: 12 },
  { header: 'Invoice Number', key: 'invoiceNumber', width: 18 },
  { header: 'Status', key: 'status', width: 11 },
  { header: 'Item Name', key: 'item', width: 28 },
  { header: 'HSN / SAC Code', key: 'hsnSac', width: 12 },
  { header: 'Quantity', key: 'quantity', width: 10 },
  { header: 'Unit', key: 'unit', width: 8 },
  { header: 'Taxable Amount', key: 'taxable', width: 15, money: true },
  { header: 'Discount', key: 'discount', width: 12, money: true },
  { header: 'GST Rate %', key: 'rate', width: 10 },
  { header: 'CGST', key: 'cgst', width: 12, money: true },
  { header: 'SGST', key: 'sgst', width: 12, money: true },
  { header: 'IGST', key: 'igst', width: 12, money: true },
  { header: 'Net Payable Amount', key: 'net', width: 18, money: true },
];

// Paid / Unpaid for an issued invoice (its payment), Cancelled for a cancelled one.
const reportStatus = (i) => {
  if (i.status === 'cancelled') return 'Cancelled';
  return i.payment?.status === 'unpaid' ? 'Unpaid' : 'Paid';
};

/**
 * GET /api/admin/invoices/tax-report.xlsx — one row per invoice item, for the same filters as the
 * list. Cancelled invoices are listed too (Status "Cancelled") with every amount at 0, so the
 * invoice numbers run without gaps while the totals still count issued invoices only.
 */
export const taxReportXlsx = async (query) => {
  await issueMissing();
  const f = parse(listFilterSchema, { ...query, page: 1, limit: 200 });
  const invoices = await Invoice.find(queryOf(f)).sort({ issuedAt: 1, invoiceNumber: 1 }).lean();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Yulo Stores';
  const ws = wb.addWorksheet('Tax report', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = TAX_COLUMNS.map(({ header, key, width }) => ({ header, key, width }));
  ws.getRow(1).font = { bold: true };
  const totals = { taxable: 0, discount: 0, cgst: 0, sgst: 0, igst: 0, net: 0 };
  for (const i of invoices) {
    for (const l of i.lines) {
      if (f.item && l.itemKey !== f.item) continue;
      const amount = (paise) => (i.status === 'cancelled' ? 0 : rupees(paise));
      const row = {
        at: istDateTime(i.issuedAt),
        buyerType: i.buyer.type ?? '',
        // Blank when the buyer's state isn't on record — never Yulo's own state in its place.
        state: i.buyer.state ?? '',
        city: i.buyer.city ?? '',
        business: i.buyer.businessName ?? i.buyer.contactName ?? '',
        gstin: i.buyer.gstin ?? '',
        storeCode: i.buyer.storeCode ?? '',
        invoiceNumber: i.invoiceNumber,
        status: reportStatus(i),
        item: l.description ? `${l.name} — ${l.description}` : l.name,
        hsnSac: l.hsnSac ?? '',
        quantity: l.quantity,
        unit: l.unit,
        taxable: amount(l.taxablePaise),
        discount: amount(l.discountPaise),
        rate: l.gstPercent,
        cgst: amount(l.cgstPaise),
        sgst: amount(l.sgstPaise),
        igst: amount(l.igstPaise),
        net: amount(l.totalPaise),
      };
      for (const k of Object.keys(totals)) totals[k] += Math.round(row[k] * 100);
      ws.addRow(row);
    }
  }
  const totalRow = ws.addRow({ at: 'Total', ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / 100])) });
  totalRow.font = { bold: true };
  TAX_COLUMNS.forEach((c, idx) => {
    if (c.money) ws.getColumn(idx + 1).numFmt = '#,##0.00';
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: TAX_COLUMNS.length } };
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const label = [f.from, f.to].filter(Boolean).join('-to-') || new Date().toISOString().slice(0, 10);
  return { buffer, filename: `tax-report-${label}.xlsx`, rows: ws.rowCount - 2 };
};
