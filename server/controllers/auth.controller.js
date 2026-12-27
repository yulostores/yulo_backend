import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import User from '../models/User.js';
import * as authService from '../services/auth.service.js';
import { mergeGuestIntoCustomer } from '../services/guestAccount.service.js';
import * as otpService from '../services/otp.service.js';
import { ApiError } from '../utils/ApiError.js';
import { sendSuccess } from '../utils/ApiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import logger from '../utils/logger.js';
import {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshToken,
  portalForRole,
  isPortal,
} from '../utils/refreshCookie.js';

export const signup = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;

  const existing = await User.findOne({ email });
  if (existing) throw new ApiError(409, 'DUPLICATE_KEY', 'email already exists');

  const passwordHash = await authService.hashPassword(password);
  // This endpoint only ever creates customers — restaurant owners sign up at
  // /api/owner/auth/signup, admins are provisioned separately (see seedSuperAdmin.js).
  const user = await User.create({ name, email, passwordHash, role: 'customer' });

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  sendSuccess(res, 201, 'Account created', { user, accessToken });
});

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  // This endpoint is customer-only — owners log in at /api/owner/auth/login and admins
  // at /api/admin/auth/login, so a non-customer account never mints a token here.
  const user = await User.findOne({ email, role: 'customer' });
  if (!user || !user.isActive) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const valid = await authService.verifyPassword(user.passwordHash, password);
  if (!valid) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  sendSuccess(res, 200, 'Login successful', { user, accessToken });
});

// Starts an anonymous browsing session: a bare `role: 'guest'` User with no
// phone/email, real access+refresh tokens (same shape as a customer login), so the
// existing cart/favorites/preferences/address endpoints work for it unchanged — see
// middleware/requireCustomerAccount.js for the endpoints (checkout, orders, reviews,
// support) that still refuse it. The app's "Continue as guest" button calls this.
export const guestLogin = asyncHandler(async (req, res) => {
  const user = await User.create({ role: 'guest' });

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  sendSuccess(res, 201, 'Guest session started', { user, accessToken, refreshToken });
});

export const sendCustomerOtp = asyncHandler(async (req, res) => {
  const { phone } = req.body;
  const result = await otpService.requestOtp(phone);
  sendSuccess(res, 200, 'OTP sent', result);
});

export const verifyCustomerOtp = asyncHandler(async (req, res) => {
  const { phone, code, tosAccepted, guestToken } = req.body;
  await otpService.verifyOtp(phone, code);

  // A guest completing a real sign-in (see app/verify-otp.tsx's checkout-gate redirect)
  // sends its guest session's REFRESH token along, so its cart/favorites/addresses
  // survive instead of starting over on a brand-new record. Deliberately the refresh
  // token, not the access token: the access token is only good for 15 minutes
  // (JWT_ACCESS_EXPIRES), and a guest can easily spend longer than that browsing before
  // deciding to sign in — the refresh token's 7-day life (JWT_REFRESH_EXPIRES) covers
  // that realistically. Best-effort either way: an expired/invalid/already-upgraded
  // guestToken just falls back to a normal login below.
  let guestUser = null;
  if (guestToken) {
    try {
      const decoded = jwt.verify(guestToken, env.JWT_REFRESH_SECRET);
      const candidate = await User.findById(decoded.userId);
      if (candidate?.role === 'guest') guestUser = candidate;
    } catch {
      // Not a valid guest session — proceed exactly as if none was sent.
    }
  }

  let user = await User.findOne({ phone });
  let isNewUser = false;

  if (!user) {
    if (guestUser) {
      // Brand-new phone + an active guest session → upgrade that same document in
      // place rather than creating a separate customer and orphaning its cart/
      // favorites/addresses. Same `_id`, so nothing else needs migrating.
      guestUser.phone = phone;
      guestUser.role = 'customer';
      guestUser.phoneVerifiedAt = new Date();
      if (tosAccepted && !guestUser.tosAcceptedAt) guestUser.tosAcceptedAt = new Date();
      await guestUser.save();
      user = guestUser;
    } else {
      // First touchpoint for a brand-new customer — just phone + verification state,
      // same as controllers/partner/auth.controller.js's verifyOtpHandler. Name/email/
      // profile are completed later via PATCH /api/users/me.
      user = await User.create({
        phone,
        role: 'customer',
        phoneVerifiedAt: new Date(),
        tosAcceptedAt: tosAccepted ? new Date() : null,
      });
    }
    isNewUser = true;
  } else {
    // A phone number is only ever meant to identify a customer account here — if this
    // number is already attached to a restaurant_owner/admin record (both of which log
    // in with email+password only), refuse rather than silently minting a token for a
    // higher-privileged role off of phone possession alone.
    if (user.role !== 'customer') {
      throw new ApiError(403, 'FORBIDDEN', 'This phone number is linked to a different account type');
    }
    if (!user.isActive) {
      throw new ApiError(401, 'ACCOUNT_SUSPENDED', 'This account has been deactivated');
    }
    user.phoneVerifiedAt = new Date();
    if (tosAccepted && !user.tosAcceptedAt) user.tosAcceptedAt = new Date();
    await user.save();

    // This phone already belongs to an existing customer — the common case for a guest
    // who's used the app before. Fold their guest-session activity into that account
    // and retire the guest record, rather than leaving it to rot. The merge is
    // internally best-effort already (guestAccount.service.js), but a login that
    // already succeeded (user.save() above is already committed) must never fail
    // just because the merge hit something unexpected — this catch is the backstop.
    if (guestUser && String(guestUser._id) !== String(user._id)) {
      try {
        await mergeGuestIntoCustomer(guestUser, user);
      } catch (err) {
        logger.warn(
          {
            err: { name: err?.name, message: err?.message },
            guestId: String(guestUser._id),
            userId: String(user._id),
          },
          'Guest merge failed — login proceeds without carrying over the guest session'
        );
      }
    }
  }

  const { accessToken, refreshToken } = authService.generateTokens(user._id, user.role);
  setRefreshCookie(res, user.role, refreshToken);

  // refreshToken is also returned in the body for the customer mobile app, which
  // has no cookie jar to hold `yulo_rt_customer` across launches — it stores this
  // in expo-secure-store. Mirrors controllers/partner/auth.controller.js's
  // verifyOtpHandler. Web portals ignore it and keep using the cookie.
  sendSuccess(res, isNewUser ? 201 : 200, isNewUser ? 'Account created' : 'Login successful', {
    user,
    accessToken,
    refreshToken,
    isNewUser,
  });
});

// Shared by the customer, owner and admin portals — they differ only in which
// refresh cookie is read, which the caller names with ?portal=. Requests without
// one fall back to the old shared cookie so clients that predate portal-scoped
// cookies keep working (utils/refreshCookie.js).
export const refresh = asyncHandler(async (req, res) => {
  const { portal } = req.query;
  if (portal !== undefined && !isPortal(portal)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown portal');
  }

  // Cookie first (web portals); fall back to a body token for the customer mobile
  // app, which stores its refresh token in expo-secure-store rather than a cookie
  // (same reason the partner app sends it in the body — see auth.service.js).
  const token = readRefreshToken(req, portal) || req.body?.refreshToken;
  if (!token) throw new ApiError(401, 'INVALID_TOKEN', 'No refresh token');

  const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET);

  const user = await User.findById(decoded.userId).lean();
  if (!user || !user.isActive) throw new ApiError(401, 'INVALID_TOKEN', 'User not found');
  if (authService.issuedBeforePasswordChange(decoded, user)) {
    throw new ApiError(401, 'INVALID_TOKEN', 'Your password was changed. Please sign in again.');
  }

  // Never hand a portal an access token for a different role — a stale legacy
  // cookie from another portal would otherwise silently take over this session.
  if (portal && portalForRole(user.role) !== portal) {
    throw new ApiError(401, 'INVALID_TOKEN', 'Session belongs to another portal');
  }

  // jti, same as every other access-token mint (services/auth.service.js) — without one a
  // token refreshed here could never be revoked by a later logout.
  const accessToken = jwt.sign(
    { userId: user._id, role: user.role, jti: randomUUID() },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES }
  );

  sendSuccess(res, 200, 'Token refreshed', { accessToken });
});

export const logout = asyncHandler(async (req, res) => {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    await authService.blacklistToken(header.slice(7));
  }
  // Only this portal's cookie — signing out of the QR app must not sign the
  // owner out of the portal running on the same host.
  clearRefreshCookie(res, portalForRole(req.user?.role) ?? 'customer');
  sendSuccess(res, 200, 'Logged out', null);
});
