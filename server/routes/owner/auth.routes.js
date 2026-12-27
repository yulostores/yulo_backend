import { Router } from 'express';
import { z } from 'zod';
import {
  ownerSignup,
  ownerSignupRequestOtp, ownerLogin, ownerLogout,
  ownerForgotPasswordRequest, ownerForgotPasswordReset, ownerChangePassword,
} from '../../controllers/owner/auth.controller.js';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';
import { authLimiter } from '../../middleware/rateLimiter.js';
import { validate } from '../../middleware/validate.js';
import { normalizeIndianPhone } from '../../utils/phone.js';

const router = Router();

// The owner's mobile number is their login. Accepts "+91 98765 43210", "098765-43210" etc. and
// hands the controller the one stored shape (10 digits) — see utils/phone.js.
const mobileSchema = z
  .string()
  .transform((v, ctx) => {
    const phone = normalizeIndianPhone(v);
    if (!phone) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid 10-digit mobile number' });
      return z.NEVER;
    }
    return phone;
  });

// Keep the name / phone / password rules in step with OwnerLoginPage.jsx in yulo_restaurant.
const passwordRule = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(64, 'Password must be at most 64 characters')
  .regex(/[a-z]/, 'Password needs a lowercase letter')
  .regex(/[A-Z]/, 'Password needs an uppercase letter')
  .regex(/\d/, 'Password needs a number')
  .regex(/[^A-Za-z0-9]/, 'Password needs a special character');

const signupSchema = z.object({
  name: z.string().trim().min(2, 'Full name must be at least 2 characters').max(60, 'Full name must be at most 60 characters'),
  email: z.string().email(),
  password: passwordRule,
  phone: mobileSchema,
  otp: z.string().trim().regex(/^\d{4,6}$/, 'Enter the code sent to your mobile'),
});
const signupOtpSchema = z.object({ phone: mobileSchema }).strict();

const forgotRequestSchema = z.object({ phone: mobileSchema }).strict();
const forgotResetSchema = z.object({
  phone: mobileSchema,
  otp: z.string().trim().regex(/^\d{4,6}$/, 'Enter the code sent to your mobile'),
  newPassword: passwordRule,
}).strict();
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password').max(200),
  newPassword: passwordRule,
}).strict();

const loginSchema = z.object({
  phone: mobileSchema,
  password: z.string().min(1),
});

router.post('/signup/request-otp', authLimiter, validate(signupOtpSchema), ownerSignupRequestOtp);
router.post('/signup', authLimiter, validate(signupSchema), ownerSignup);
router.post('/login', authLimiter, validate(loginSchema), ownerLogin);
router.post('/logout', authenticate, authorizeRole('restaurant_owner'), ownerLogout);
router.post('/forgot-password/request', authLimiter, validate(forgotRequestSchema), ownerForgotPasswordRequest);
router.post('/forgot-password/reset', authLimiter, validate(forgotResetSchema), ownerForgotPasswordReset);
router.post('/change-password', authLimiter, authenticate, authorizeRole('restaurant_owner'), validate(changePasswordSchema), ownerChangePassword);

export default router;
