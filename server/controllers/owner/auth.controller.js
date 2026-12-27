import User from '../../models/User.js';
import * as authService from '../../services/auth.service.js';
import { otpBypassActive, requestOtp, verifyOtp } from '../../services/otp.service.js';
import { env } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { setRefreshCookie, clearRefreshCookie } from '../../utils/refreshCookie.js';

// ── Sign up: the mobile number is verified with a 6-digit code first ──────────────────────
//
// The number is the owner's login and the only way to reach them for a password reset, so it
// must be theirs. Step 1 sends a code (refused if the number is already registered); step 2 is
// the signup itself, which carries the code. Its own OTP scope, like the reset's.
const SIGNUP_SCOPE = 'owner-signup';

const assertPhoneUnused = async (phone) => {
  // One owner account per number. A customer account on the same number is fine — it's a
  // separate login (unique index is per role, models/User.js).
  if (await User.exists({ phone, role: 'restaurant_owner' })) {
    throw new ApiError(409, 'DUPLICATE_KEY', 'This mobile number is already registered');
  }
};

export const ownerSignupRequestOtp = asyncHandler(async (req, res) => {
  const { phone } = req.body;
  await assertPhoneUnused(phone);
  const sent = await requestOtp(phone, { scope: SIGNUP_SCOPE });
  sendSuccess(res, 200, 'A 6-digit code has been sent to your mobile number', {
    phone,
    ...(sent.devOtp ? { devOtp: sent.devOtp } : {}),
    ...(sent.otpBypass ? { otpBypass: true } : {}),
  });
});

export const ownerSignup = asyncHandler(async (req, res) => {
  const { name, email, password, phone, otp } = req.body;

  const existing = await User.findOne({ email });
  if (existing) throw new ApiError(409, 'DUPLICATE_KEY', 'email already exists');
  await assertPhoneUnused(phone);
  // After the duplicate checks, so a form error doesn't use up the code.
  await verifyOtp(phone, otp, { scope: SIGNUP_SCOPE });

  const passwordHash = await authService.hashPassword(password);
  const user = await User.create({
    name,
    email,
    phone,
    phoneVerifiedAt: new Date(),
    passwordHash,
    role: 'restaurant_owner',
  });

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  sendSuccess(res, 201, 'Account created — add a restaurant to begin admin review', {
    user,
    accessToken,
  });
});

// Mobile number + password. `phone` arrives normalised to 10 digits (routes/owner/auth.routes.js).
export const ownerLogin = asyncHandler(async (req, res) => {
  const { phone, password } = req.body;

  const user = await User.findOne({ phone, role: 'restaurant_owner' });
  if (!user || !user.isActive) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid mobile number or password');
  }

  const valid = await authService.verifyPassword(user.passwordHash, password);
  if (!valid) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid mobile number or password');

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  sendSuccess(res, 200, 'Login successful', { user, accessToken });
});

export const ownerLogout = asyncHandler(async (req, res) => {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    await authService.blacklistToken(header.slice(7));
  }
  clearRefreshCookie(res, 'owner');
  sendSuccess(res, 200, 'Logged out', null);
});

// ── Forgot password: a 6-digit code to the owner's login mobile, then a new password ──────
//
// Codes live under their own OTP scope, so a customer-app or staff code for the same number
// can never reset an owner password. Request answers the same whether or not the number is an
// owner's (no account lookup by guessing numbers); the code is only sent to real owners.
const RESET_SCOPE = 'owner-reset';

// With SMS_PROVIDER=bypass any code verifies, so on production a reset by code would let anyone
// take over any owner account by number. Refused there until a real SMS provider is set.
export const passwordResetAvailable = (nodeEnv = env.NODE_ENV, bypass = otpBypassActive()) =>
  !(nodeEnv === 'production' && bypass);
const assertResetAvailable = () => {
  if (!passwordResetAvailable()) {
    throw new ApiError(
      503,
      'RESET_UNAVAILABLE',
      'Password reset by SMS is not available yet. Please contact Yulo support to reset your password.'
    );
  }
};

export const ownerForgotPasswordRequest = asyncHandler(async (req, res) => {
  assertResetAvailable();
  const { phone } = req.body;
  // `$ne: false`, not `true`: older accounts have no isActive stored at all (the schema default
  // only fills it in when a document is read), and sign-in treats those as active too.
  const owner = await User.exists({ phone, role: 'restaurant_owner', isActive: { $ne: false } });
  const sent = await requestOtp(phone, { scope: RESET_SCOPE, send: Boolean(owner) });
  sendSuccess(res, 200, 'If this number has a restaurant account, a code has been sent to it', {
    phone,
    ...(owner && sent.devOtp ? { devOtp: sent.devOtp } : {}),
    ...(sent.otpBypass ? { otpBypass: true } : {}),
  });
});

export const ownerForgotPasswordReset = asyncHandler(async (req, res) => {
  assertResetAvailable();
  const { phone, otp, newPassword } = req.body;
  await verifyOtp(phone, otp, { scope: RESET_SCOPE });
  const user = await User.findOne({ phone, role: 'restaurant_owner', isActive: { $ne: false } });
  // A code can only exist for an owner (none is sent otherwise), so this is a race at most.
  if (!user) throw new ApiError(400, 'OTP_INVALID', 'Invalid or expired code');

  user.passwordHash = await authService.hashPassword(newPassword);
  user.passwordChangedAt = new Date();
  await user.save();
  clearRefreshCookie(res, 'owner');
  sendSuccess(res, 200, 'Password reset — sign in with your new password', null);
});

// ── Change password, signed in: current password + new password ──────────────────────────
// Every other session is signed out (passwordChangedAt); this one gets fresh tokens.
export const ownerChangePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const user = await User.findById(req.user._id);
  if (!user || user.role !== 'restaurant_owner') throw new ApiError(404, 'NOT_FOUND', 'Account not found');

  const valid = user.passwordHash && (await authService.verifyPassword(user.passwordHash, currentPassword));
  if (!valid) throw new ApiError(400, 'INVALID_PASSWORD', 'Your current password is not correct');
  if (await authService.verifyPassword(user.passwordHash, newPassword)) {
    throw new ApiError(400, 'SAME_PASSWORD', 'Choose a password different from your current one');
  }

  user.passwordHash = await authService.hashPassword(newPassword);
  // Tokens carry whole-second `iat`s: one minted below in this same second still counts as
  // newer (issuedBeforePasswordChange compares by second), and this session's own access
  // token is revoked explicitly.
  user.passwordChangedAt = new Date();
  await user.save();

  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) await authService.blacklistToken(header.slice(7));
  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);
  sendSuccess(res, 200, 'Password changed', { accessToken });
});
