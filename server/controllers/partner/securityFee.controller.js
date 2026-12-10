import * as riderFee from '../../services/riderFee.service.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

// The rider's ₹1,000 food safety fee — services/riderFee.service.js.

/** GET /api/partner/security-fee → { required, amountPaise, status, paidAt, method } */
export const getSecurityFee = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Food safety fee', await riderFee.statusFor(req.partner._id));
});

/** POST /api/partner/security-fee/checkout → { url, orderId, amountPaise }: open `url` in the browser. */
export const startCheckout = asyncHandler(async (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  sendSuccess(res, 200, 'Checkout ready', await riderFee.openCheckout(req.partner._id, baseUrl));
});

/** POST /api/rider-fee/verify — public: the checkout page confirms a payment (signature-checked). */
export const verifyFromPage = asyncHandler(async (req, res) => {
  sendSuccess(res, 200, 'Payment received', await riderFee.verifyFromPage(req.body ?? {}));
});
