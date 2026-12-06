import { z } from 'zod';
import * as team from '../../services/adminTeam.service.js';
import * as authService from '../../services/auth.service.js';
import { ADMIN_SECTION_KEYS } from '../../config/adminSections.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { normalizeIndianPhone } from '../../utils/phone.js';
import { setRefreshCookie } from '../../utils/refreshCookie.js';
import { loadMemberSections } from '../../middleware/adminSectionGuard.js';

// Super admin portal team accounts: phone + PIN sign-in, "who am I", and (super admin only) the
// roles and accounts themselves — services/adminTeam.service.js.

const parseOr400 = (schema, input, message = 'Please check the highlighted fields') => {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', message, parsed.error.flatten());
  return parsed.data;
};

const phone = z.string().transform((v, ctx) => {
  const n = normalizeIndianPhone(v);
  if (!n) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid 10-digit mobile number' });
    return z.NEVER;
  }
  return n;
});
const pin = z.string().regex(/^\d{6}$/, 'The PIN must be exactly 6 digits');
const name = z.string().trim().min(2, 'Enter a name').max(80);
const sections = z.array(z.enum(ADMIN_SECTION_KEYS)).max(ADMIN_SECTION_KEYS.length);
// Letters, numbers and dashes, stored in capitals — what a referred business types in.
export const employeeId = z
  .string({ message: 'Enter the employee ID, e.g. YS001' })
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{2,20}$/, 'Use 2 to 20 letters, numbers or dashes, e.g. YS001');

/** POST /api/admin/auth/pin-login { phone, pin } */
export const pinLogin = asyncHandler(async (req, res) => {
  const body = parseOr400(z.object({ phone, pin: z.string().min(1, 'Enter your PIN').max(12) }).strict(), req.body, 'Enter your phone number and PIN');
  const user = await team.verifyPinLogin(body.phone, body.pin);
  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);
  const session = await team.me(user, await loadMemberSections(user._id));
  sendSuccess(res, 200, 'Login successful', { ...session, accessToken });
});

/** GET /api/admin/me */
export const me = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Me', await team.me(req.user, req.adminSections));
});

/** GET /api/admin/team/sections — the pages a role can be given. */
export const sectionsList = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Pages', { sections: team.sectionCatalogue() });
});

export const listRoles = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Roles', { roles: await team.listRoles() });
});
export const createRole = asyncHandler(async (req, res) => {
  const body = parseOr400(z.object({ name, sections: sections.min(1, 'Tick at least one page') }).strict(), req.body);
  sendSuccess(res, 201, 'Role created', { role: await team.createRole(req.user._id, body) });
});
export const updateRole = asyncHandler(async (req, res) => {
  const body = parseOr400(z.object({ name: name.optional(), sections: sections.min(1, 'Tick at least one page').optional() }).strict(), req.body);
  sendSuccess(res, 200, 'Role updated', { role: await team.updateRole(req.user._id, req.params.id, body) });
});
export const deleteRole = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Role deleted', await team.deleteRole(req.user._id, req.params.id));
});

export const listMembers = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Accounts', { members: await team.listMembers() });
});
export const createMember = asyncHandler(async (req, res) => {
  const body = parseOr400(z.object({ name, phone, pin, employeeId, roleId: z.string().min(1, 'Choose a role') }).strict(), req.body);
  sendSuccess(res, 201, 'Account created', { member: await team.createMember(req.user._id, body) });
});
export const updateMember = asyncHandler(async (req, res) => {
  const body = parseOr400(
    z.object({ name: name.optional(), employeeId: employeeId.optional(), roleId: z.string().min(1).optional(), isActive: z.boolean().optional(), pin: pin.optional() }).strict(),
    req.body
  );
  sendSuccess(res, 200, 'Account updated', { member: await team.updateMember(req.user._id, req.params.id, body) });
});
export const deleteMember = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Account deleted', await team.deleteMember(req.user._id, req.params.id));
});
