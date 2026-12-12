// The super admin's manual money entries for the Transactions page (models/FinanceEntry.js):
// expenses, GST paid to the government, money received outside Razorpay, bank corrections and the
// opening bank balance. Entries are never edited or deleted — a wrong one is voided with a reason.

import mongoose from 'mongoose';
import { z } from 'zod';
import FinanceEntry from '../models/FinanceEntry.js';
import YuloBankAccount from '../models/YuloBankAccount.js';
import User from '../models/User.js';
import { ENTRY_KINDS, ENTRY_MODES, EXPENSE_CATEGORIES, MONEY_RECEIVED_SOURCES } from '../config/transactions.config.js';
import { logActivity } from './activityLog.service.js';
import { ApiError } from '../utils/ApiError.js';

const MAX_PAISE = 10_000_000_000; // ₹10 crore — a typo guard, not a business rule
const IST_OFFSET = '+05:30';
const paise = z.number().int('Amount must be in whole paise').min(0).max(MAX_PAISE);

const base = {
  date: z.string({ error: 'Choose the date' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must look like 2026-12-11'),
  amountPaise: paise,
  reference: z.string().trim().max(60).optional().default(''),
  note: z.string().trim().max(300).optional().default(''),
  mode: z.enum(ENTRY_MODES).optional(),
};

const schemas = {
  expense: z.object({
    ...base,
    amountPaise: paise.refine((v) => v > 0, 'Enter the amount'),
    gstPaise: paise.default(0),
    category: z.enum(Object.keys(EXPENSE_CATEGORIES), { error: 'Choose a category' }),
    mode: z.enum(ENTRY_MODES).default('bank'),
  }),
  gst_payment: z.object({
    ...base,
    amountPaise: paise.refine((v) => v > 0, 'Enter the amount'),
    reference: z.string({ error: 'Enter the challan number' }).trim().min(3, 'Enter the challan number').max(60),
    mode: z.enum(ENTRY_MODES).default('bank'),
  }),
  money_received: z.object({
    ...base,
    amountPaise: paise.refine((v) => v > 0, 'Enter the amount'),
    category: z.enum(Object.keys(MONEY_RECEIVED_SOURCES), { error: 'Choose where the money came from' }),
    mode: z.enum(ENTRY_MODES).default('bank'),
  }),
  bank_correction: z.object({
    ...base,
    amountPaise: paise.refine((v) => v > 0, 'Enter the amount'),
    direction: z.enum(['in', 'out'], { error: 'Choose add or subtract' }),
    note: z.string({ error: 'Say why the bank balance is being corrected' }).trim().min(3, 'Say why the bank balance is being corrected').max(300),
  }),
  opening_balance: z.object({ ...base }),
};

const istMidnight = (d) => {
  const [y, m, day] = String(d).split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, day));
  if (!y || check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== day) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'That is not a real date');
  }
  return new Date(`${d}T00:00:00${IST_OFFSET}`);
};

const firstIssue = (err) => err.issues?.[0]?.message ?? 'Invalid entry';

export const entryView = (e, names = new Map()) => ({
  id: e._id,
  kind: e.kind,
  date: e.date,
  amountPaise: e.amountPaise,
  gstPaise: e.gstPaise ?? 0,
  category: e.category ?? null,
  categoryLabel: e.kind === 'expense' ? EXPENSE_CATEGORIES[e.category] ?? e.category : e.kind === 'money_received' ? MONEY_RECEIVED_SOURCES[e.category] ?? e.category : null,
  direction: e.direction ?? null,
  mode: e.mode ?? null,
  reference: e.reference ?? '',
  note: e.note ?? '',
  accountId: e.accountId ?? null,
  createdAt: e.createdAt,
  createdBy: names.get(String(e.createdBy)) ?? null,
  voided: Boolean(e.voidedAt),
  voidedAt: e.voidedAt ?? null,
  voidReason: e.voidReason ?? '',
});

/** POST /admin/transactions/entries — body { kind, date, amountPaise, … }. */
export const createEntry = async (body, adminId) => {
  const kind = body?.kind;
  if (!ENTRY_KINDS.includes(kind)) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose what kind of entry this is');
  const parsed = schemas[kind].safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', firstIssue(parsed.error), parsed.error.flatten());
  const v = parsed.data;
  const date = istMidnight(v.date);
  if (date.getTime() > Date.now() + 86_400_000) throw new ApiError(400, 'VALIDATION_ERROR', 'The date cannot be in the future');
  // Optional: the bank account it went through (else the one primary on that date).
  let accountId = null;
  if (body.accountId) {
    if (!mongoose.isValidObjectId(body.accountId) || !(await YuloBankAccount.exists({ _id: body.accountId }))) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Choose one of the bank accounts');
    }
    accountId = body.accountId;
  }

  const entry = await FinanceEntry.create({
    kind,
    date,
    amountPaise: v.amountPaise,
    gstPaise: kind === 'expense' ? v.gstPaise : 0,
    category: v.category ?? null,
    direction: kind === 'bank_correction' ? v.direction : null,
    mode: kind === 'opening_balance' || kind === 'bank_correction' ? null : v.mode ?? null,
    reference: v.reference ?? '',
    note: v.note ?? '',
    accountId,
    createdBy: adminId,
  });
  await logActivity({ adminId, action: `finance.entry.${kind}`, targetType: 'finance_entry', targetId: entry._id, metadata: { amountPaise: entry.amountPaise, gstPaise: entry.gstPaise, date: v.date } });
  return entryView(entry.toObject());
};

/** POST /admin/transactions/entries/:id/void — body { reason }. */
export const voidEntry = async (id, reason, adminId) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid entry id');
  const why = String(reason ?? '').trim();
  if (why.length < 3) throw new ApiError(400, 'VALIDATION_ERROR', 'Say why this entry is being removed');
  const entry = await FinanceEntry.findOneAndUpdate(
    { _id: id, voidedAt: null },
    { $set: { voidedAt: new Date(), voidedBy: adminId, voidReason: why.slice(0, 300) } },
    { new: true }
  ).lean();
  if (!entry) {
    if (await FinanceEntry.exists({ _id: id })) throw new ApiError(409, 'ALREADY_VOIDED', 'This entry was already removed');
    throw new ApiError(404, 'NOT_FOUND', 'Entry not found');
  }
  await logActivity({ adminId, action: 'finance.entry.void', targetType: 'finance_entry', targetId: entry._id, metadata: { kind: entry.kind, amountPaise: entry.amountPaise, reason: why } });
  return entryView(entry);
};

/** GET /admin/transactions/entries?kind&from&to&includeVoided&page&limit — newest first. */
export const listEntries = async ({ kind, from, to, includeVoided, page = 1, limit = 25 } = {}) => {
  const p = Math.max(1, Number.parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
  const filter = {};
  if (kind) {
    if (!ENTRY_KINDS.includes(kind)) throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown entry kind');
    filter.kind = kind;
  }
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = istMidnight(from);
    if (to) filter.date.$lt = new Date(istMidnight(to).getTime() + 86_400_000);
  }
  if (!(includeVoided === true || includeVoided === 'true')) filter.voidedAt = null;
  const [rows, total] = await Promise.all([
    FinanceEntry.find(filter).sort({ date: -1, createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
    FinanceEntry.countDocuments(filter),
  ]);
  const users = await User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.createdBy)))] } }).select('name email').lean();
  const names = new Map(users.map((u) => [String(u._id), u.name || u.email]));
  return { entries: rows.map((r) => entryView(r, names)), total, page: p, limit: l, pages: Math.ceil(total / l) };
};
