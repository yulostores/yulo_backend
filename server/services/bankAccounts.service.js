// Yulo's own bank accounts (models/YuloBankAccount.js) — the super admin adds them and picks the
// primary one; the Transactions page counts every bank movement on the account that was primary
// on the day it happened.

import mongoose from 'mongoose';
import { z } from 'zod';
import YuloBankAccount from '../models/YuloBankAccount.js';
import { logActivity } from './activityLog.service.js';
import { ApiError } from '../utils/ApiError.js';

const accountSchema = z.object({
  bankName: z.string({ error: 'Enter the bank name' }).trim().min(2, 'Enter the bank name').max(80),
  accountNumber: z
    .string({ error: 'Enter the account number' })
    .trim()
    .regex(/^\d{6,20}$/, 'Account number: 6 to 20 digits'),
  ifsc: z
    .string({ error: 'Enter the IFSC' })
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC looks like HDFC0001234'),
  holderName: z.string({ error: 'Enter the account holder name' }).trim().min(2, 'Enter the account holder name').max(120),
  label: z.string().trim().max(40).optional().default(''),
});

const masked = (n) => `•••• ${String(n).slice(-4)}`;

export const accountView = (a, { full = true } = {}) => ({
  id: a._id,
  bankName: a.bankName,
  accountNumber: full ? a.accountNumber : masked(a.accountNumber),
  accountLast4: String(a.accountNumber).slice(-4),
  ifsc: a.ifsc,
  holderName: a.holderName,
  label: a.label || `${a.bankName} ${masked(a.accountNumber)}`,
  isPrimary: Boolean(a.isPrimary),
  primaryPeriods: a.primaryPeriods ?? [],
  createdAt: a.createdAt,
});

export const listAccounts = async ({ full = true } = {}) => {
  const rows = await YuloBankAccount.find().sort({ isPrimary: -1, createdAt: 1 }).lean();
  return rows.map((a) => accountView(a, { full }));
};

/** POST /admin/transactions/bank-accounts — the first account becomes primary. */
export const createAccount = async (body, adminId) => {
  const parsed = accountSchema.safeParse(body ?? {});
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid account');
  const v = parsed.data;
  if (await YuloBankAccount.exists({ accountNumber: v.accountNumber, ifsc: v.ifsc })) {
    throw new ApiError(409, 'DUPLICATE', 'This account is already added');
  }
  const first = !(await YuloBankAccount.exists({}));
  // The first account holds everything from the start (before it was added too).
  const account = await YuloBankAccount.create({
    ...v,
    isPrimary: first,
    primaryPeriods: first ? [{ from: new Date(0), to: null }] : [],
    createdBy: adminId,
  });
  await logActivity({ adminId, action: 'finance.bank_account.add', targetType: 'bank_account', targetId: account._id, metadata: { bankName: v.bankName, last4: v.accountNumber.slice(-4), primary: first } });
  return accountView(account.toObject());
};

/** PATCH /admin/transactions/bank-accounts/:id — rename only (label, bank name, holder). */
export const updateAccount = async (id, body, adminId) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid account id');
  const parsed = accountSchema.pick({ label: true, bankName: true, holderName: true }).partial().safeParse(body ?? {});
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid account');
  const account = await YuloBankAccount.findByIdAndUpdate(id, { $set: parsed.data }, { new: true }).lean();
  if (!account) throw new ApiError(404, 'NOT_FOUND', 'Bank account not found');
  await logActivity({ adminId, action: 'finance.bank_account.edit', targetType: 'bank_account', targetId: account._id, metadata: parsed.data });
  return accountView(account);
};

/** POST /admin/transactions/bank-accounts/:id/primary — from now on, new money lands here. */
export const makePrimary = async (id, adminId) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid account id');
  const target = await YuloBankAccount.findById(id);
  if (!target) throw new ApiError(404, 'NOT_FOUND', 'Bank account not found');
  if (target.isPrimary) return accountView(target.toObject());
  const now = new Date();
  // Close the current primary first (only one account may be primary at a time).
  await YuloBankAccount.updateOne(
    { isPrimary: true },
    { $set: { isPrimary: false, 'primaryPeriods.$[open].to': now } },
    { arrayFilters: [{ 'open.to': null }] }
  );
  target.isPrimary = true;
  target.primaryPeriods.push({ from: now, to: null });
  await target.save();
  await logActivity({ adminId, action: 'finance.bank_account.primary', targetType: 'bank_account', targetId: target._id, metadata: { last4: target.accountNumber.slice(-4) } });
  return accountView(target.toObject());
};

/**
 * id → the account that was primary at `date` (as a string), or null when no account exists.
 * A date before every period goes to the first account ever made primary.
 */
export const primaryResolver = async () => {
  const accounts = await YuloBankAccount.find().select('primaryPeriods').lean();
  const periods = accounts
    .flatMap((a) => (a.primaryPeriods ?? []).map((p) => ({ id: String(a._id), from: new Date(p.from).getTime(), to: p.to ? new Date(p.to).getTime() : Infinity })))
    .sort((x, y) => x.from - y.from);
  return (date) => {
    if (!periods.length) return null;
    const t = new Date(date).getTime();
    const hit = periods.find((p) => t >= p.from && t < p.to);
    return (hit ?? periods[0]).id;
  };
};
