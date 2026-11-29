import mongoose from 'mongoose';
import User from '../models/User.js';
import AdminRole from '../models/AdminRole.js';
import { ADMIN_SECTIONS, ADMIN_SECTION_KEYS } from '../config/adminSections.js';
import * as authService from './auth.service.js';
import { logActivity } from './activityLog.service.js';
import { ApiError } from '../utils/ApiError.js';
import { now } from '../utils/clock.js';

// Super admin portal team accounts. The super admin makes roles (a name + the sidebar pages it
// grants — config/adminSections.js) and accounts (name, phone, 6-digit PIN, one role). An account
// signs in to the same portal with phone + PIN and sees/uses only its role's pages.

export const MAX_PIN_ATTEMPTS = 5;
export const PIN_LOCK_MINUTES = 15;

const roleView = (r, memberCount = 0) => ({
  _id: String(r._id),
  name: r.name,
  sections: r.sections ?? [],
  memberCount,
  createdAt: r.createdAt,
});

const memberView = (u, role) => ({
  _id: String(u._id),
  name: u.name,
  phone: u.adminPhone,
  role: role ? { _id: String(role._id), name: role.name } : null,
  isActive: u.isActive !== false,
  locked: !!(u.pinLockedUntil && u.pinLockedUntil > now()),
  createdAt: u.createdAt,
});

const idOr404 = (id, what) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'NOT_FOUND', `${what} not found`);
};

const cleanSections = (sections) => [...new Set(sections)].filter((s) => ADMIN_SECTION_KEYS.includes(s));

const duplicateName = (err) => {
  if (err?.code === 11000) throw new ApiError(409, 'DUPLICATE', 'A role with this name already exists');
  throw err;
};

// ── Pages ─────────────────────────────────────────────────────────────────────

export const sectionCatalogue = () => ADMIN_SECTIONS.map(({ key, label, group }) => ({ key, label, group: group ?? null }));

// ── Roles ─────────────────────────────────────────────────────────────────────

export const listRoles = async () => {
  const [roles, counts] = await Promise.all([
    AdminRole.find().sort({ name: 1 }).lean(),
    User.aggregate([{ $match: { role: 'admin_member' } }, { $group: { _id: '$adminRoleId', n: { $sum: 1 } } }]),
  ]);
  const byRole = new Map(counts.map((c) => [String(c._id), c.n]));
  return roles.map((r) => roleView(r, byRole.get(String(r._id)) ?? 0));
};

export const createRole = async (adminId, { name, sections }) => {
  const role = await AdminRole.create({ name, sections: cleanSections(sections), createdBy: adminId }).catch(duplicateName);
  await logActivity({ adminId, action: 'ADMIN_ROLE_CREATED', targetType: 'admin_role', targetId: role._id, metadata: { name, sections: role.sections } });
  return roleView(role.toObject());
};

export const updateRole = async (adminId, id, { name, sections }) => {
  idOr404(id, 'Role');
  const set = {};
  if (name !== undefined) set.name = name;
  if (sections !== undefined) set.sections = cleanSections(sections);
  const role = await AdminRole.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true }).lean().catch(duplicateName);
  if (!role) throw new ApiError(404, 'NOT_FOUND', 'Role not found');
  await logActivity({ adminId, action: 'ADMIN_ROLE_UPDATED', targetType: 'admin_role', targetId: role._id, metadata: set });
  const n = await User.countDocuments({ role: 'admin_member', adminRoleId: role._id });
  return roleView(role, n);
};

export const deleteRole = async (adminId, id) => {
  idOr404(id, 'Role');
  const n = await User.countDocuments({ role: 'admin_member', adminRoleId: id });
  if (n) throw new ApiError(409, 'ROLE_IN_USE', `${n} account(s) still have this role — move them to another role first`);
  const role = await AdminRole.findByIdAndDelete(id).lean();
  if (!role) throw new ApiError(404, 'NOT_FOUND', 'Role not found');
  await logActivity({ adminId, action: 'ADMIN_ROLE_DELETED', targetType: 'admin_role', targetId: role._id, metadata: { name: role.name } });
  return { deleted: true };
};

// ── Accounts ──────────────────────────────────────────────────────────────────

const roleOr400 = async (roleId) => {
  const role = mongoose.isValidObjectId(roleId) ? await AdminRole.findById(roleId).lean() : null;
  if (!role) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose a role', { fieldErrors: { roleId: ['Choose a role'] } });
  return role;
};

export const listMembers = async () => {
  const [members, roles] = await Promise.all([
    User.find({ role: 'admin_member' }).sort({ createdAt: -1 }).lean(),
    AdminRole.find().select('name').lean(),
  ]);
  const byId = new Map(roles.map((r) => [String(r._id), r]));
  return members.map((u) => memberView(u, byId.get(String(u.adminRoleId))));
};

export const createMember = async (adminId, { name, phone, pin, roleId }) => {
  const role = await roleOr400(roleId);
  if (await User.exists({ adminPhone: phone })) {
    throw new ApiError(409, 'DUPLICATE', 'A team account with this phone number already exists', { fieldErrors: { phone: ['Already in use'] } });
  }
  const member = await User.create({
    name,
    adminPhone: phone,
    role: 'admin_member',
    adminRoleId: role._id,
    pinHash: await authService.hashPassword(pin),
    createdBy: adminId,
    phoneVerifiedAt: null,
  });
  await logActivity({ adminId, action: 'ADMIN_MEMBER_CREATED', targetType: 'admin_member', targetId: member._id, metadata: { name, phone, role: role.name } });
  return memberView(member.toObject(), role);
};

/** Name, role, active, or a new PIN. Deactivating signs the account out at once. */
export const updateMember = async (adminId, id, { name, roleId, isActive, pin }) => {
  idOr404(id, 'Account');
  const member = await User.findOne({ _id: id, role: 'admin_member' }).lean();
  if (!member) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
  const set = {};
  const unset = {};
  if (name !== undefined) set.name = name;
  if (roleId !== undefined) set.adminRoleId = (await roleOr400(roleId))._id;
  if (isActive !== undefined) set.isActive = isActive;
  if (pin !== undefined) {
    set.pinHash = await authService.hashPassword(pin);
    unset.pinFailedAttempts = 1;
    unset.pinLockedUntil = 1;
  }
  const updated = await User.findByIdAndUpdate(id, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true }).lean();
  const { pinHash: _p, ...logged } = set;
  await logActivity({
    adminId,
    action: 'ADMIN_MEMBER_UPDATED',
    targetType: 'admin_member',
    targetId: updated._id,
    metadata: { ...logged, ...(pin !== undefined ? { pinReset: true } : {}) },
  });
  const role = updated.adminRoleId ? await AdminRole.findById(updated.adminRoleId).select('name').lean() : null;
  return memberView(updated, role);
};

export const deleteMember = async (adminId, id) => {
  idOr404(id, 'Account');
  const member = await User.findOneAndDelete({ _id: id, role: 'admin_member' }).lean();
  if (!member) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
  await logActivity({ adminId, action: 'ADMIN_MEMBER_DELETED', targetType: 'admin_member', targetId: member._id, metadata: { name: member.name, phone: member.adminPhone } });
  return { deleted: true };
};

// ── Sign-in (phone + PIN) ─────────────────────────────────────────────────────

const INVALID = () => new ApiError(401, 'INVALID_CREDENTIALS', 'Wrong phone number or PIN');

/** Returns the signed-in user document (lean) or throws. 5 wrong PINs lock it for 15 minutes. */
export const verifyPinLogin = async (phone, pin) => {
  const member = await User.findOne({ adminPhone: phone, role: 'admin_member' }).select('+pinHash').lean();
  if (!member || !member.pinHash) throw INVALID();
  if (member.pinLockedUntil && member.pinLockedUntil > now()) {
    const minutes = Math.ceil((member.pinLockedUntil - now()) / 60_000);
    throw new ApiError(423, 'LOCKED', `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or ask the super admin to reset your PIN.`);
  }
  if (!(await authService.verifyPassword(member.pinHash, pin))) {
    const attempts = (member.pinFailedAttempts ?? 0) + 1;
    const lock = attempts >= MAX_PIN_ATTEMPTS;
    await User.updateOne(
      { _id: member._id },
      lock
        ? { $set: { pinLockedUntil: new Date(now().getTime() + PIN_LOCK_MINUTES * 60_000) }, $unset: { pinFailedAttempts: 1 } }
        : { $set: { pinFailedAttempts: attempts } }
    );
    throw INVALID();
  }
  if (member.isActive === false) throw new ApiError(403, 'ACCOUNT_DISABLED', 'This account has been turned off. Ask the super admin.');
  await User.updateOne({ _id: member._id }, { $unset: { pinFailedAttempts: 1, pinLockedUntil: 1 } });
  const { pinHash: _h, ...user } = member;
  return user;
};

/** GET /api/admin/me — who is signed in and which pages they may use (null = all). */
export const me = async (user, sections) => {
  if (user.role === 'admin') return { user: { _id: String(user._id), name: user.name, email: user.email, role: 'admin' }, isSuperAdmin: true, sections: null };
  const full = await User.findById(user._id).lean();
  const role = full?.adminRoleId ? await AdminRole.findById(full.adminRoleId).select('name').lean() : null;
  return {
    user: { _id: String(full._id), name: full.name, phone: full.adminPhone, role: 'admin_member', roleName: role?.name ?? null },
    isSuperAdmin: false,
    sections: sections ?? [],
  };
};
