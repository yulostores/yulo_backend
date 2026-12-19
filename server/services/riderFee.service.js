// The rider's ₹1,000 food safety fee (client, 2026-12-10). Unpaid riders can't go online
// (controllers/partner/duty.controller.js) and get no orders (deliveryAssignment.service.js).
//
// Paid two ways:
//   - online: the app opens public/rider-fee.html (Razorpay Checkout) in the phone's browser.
//     The page confirms the payment itself (POST /api/rider-fee/verify, signature-checked); the
//     webhook and GET /partner/security-fee (which asks Razorpay about the open order) are the
//     back-ups for a page closed too early;
//   - offline: cash / UPI / bank transfer that an admin records.
// A payment for a fee already paid is recorded as a stray payment to refund.
//
// An admin can also waive the fee for a trusted rider (client, 2026-12-20): status 'waived', never
// 'paid', so the money reports (which count 'paid' only) don't show income that never came in.

import crypto from 'crypto';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { env } from '../config/env.js';
import { RIDER_FEE_PAISE, isRiderFeeRequired } from '../config/partnerDocuments.config.js';
import { createRazorpayOrder, confirmCapturedPayment } from './payment.service.js';
import { recordStrayPayment } from './refund.service.js';
import { getRazorpay } from './razorpayClient.js';
import { notifyPartner } from './partnerInbox.service.js';
import { ApiError } from '../utils/ApiError.js';
import logger from '../utils/logger.js';

const hmacHex = (payload, secret) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
const sameHex = (a, b) => {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

/** Fee statuses that let a rider work. */
export const FEE_CLEARED = ['paid', 'waived'];

/** What the app sees. A waived fee is not required, so every app version lets the rider work. */
export const feeView = (partner) => {
  const fee = partner?.securityFee ?? {};
  return {
    required: isRiderFeeRequired() && fee.status !== 'waived',
    amountPaise: fee.status === 'paid' && fee.amountPaise ? fee.amountPaise : RIDER_FEE_PAISE,
    status: fee.status ?? 'unpaid',
    paidAt: fee.paidAt ?? null,
    method: fee.method ?? null,
  };
};

/** True when this rider may not go online / get orders for want of the fee. */
export const feeBlocks = (partner) => isRiderFeeRequired() && !FEE_CLEARED.includes(partner?.securityFee?.status);

const byOrder = (razorpayOrderId) => ({ 'securityFee.razorpayOrderIds': razorpayOrderId });

/** Opens a Razorpay order and returns the checkout page URL for the phone's browser. */
export const openCheckout = async (partnerId, baseUrl) => {
  const partner = await DeliveryPartner.findById(partnerId).select('securityFee').lean();
  if (!partner) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
  if (partner.securityFee?.status === 'paid') throw new ApiError(409, 'ALREADY_PAID', 'The food safety fee is already paid');
  if (partner.securityFee?.status === 'waived') throw new ApiError(409, 'FEE_WAIVED', 'You don’t need to pay the food safety fee');

  const order = await createRazorpayOrder({
    amountPaise: RIDER_FEE_PAISE,
    receipt: `rfee_${partnerId}`.slice(0, 40),
    notes: { kind: 'rider_security_fee', partnerId: String(partnerId) },
  });
  if (!order) throw new ApiError(503, 'PAYMENT_GATEWAY_UNAVAILABLE', 'Online payment is not available right now');

  await DeliveryPartner.updateOne(
    { _id: partnerId },
    { $set: { 'securityFee.razorpayOrderId': order.id }, $addToSet: { 'securityFee.razorpayOrderIds': order.id } }
  );
  const query = new URLSearchParams({
    key: order.keyId,
    order_id: order.id,
    amount: String(order.amount),
    currency: order.currency,
    name: 'Yulo',
  });
  return { url: `${baseUrl}/rider-fee.html?${query}`, orderId: order.id, amountPaise: order.amount };
};

const refuse = async (partner, { payment, reason }, kind = 'rider_fee_payment_refused') => {
  logger.error({ partnerId: String(partner._id), razorpayPaymentId: payment?.id, reason }, 'Rider fee payment refused');
  if (payment?.status === 'captured') {
    await recordStrayPayment({ kind, payment, deliveryPartnerId: partner._id, reason });
  }
};

const fetchPayment = async (payment) => {
  if (payment?.status) return payment;
  try {
    return (await getRazorpay()?.payments.fetch(payment.id)) ?? payment;
  } catch {
    return payment;
  }
};

// The one place a fee becomes paid. Conditional on still unpaid, so verify, webhook and the
// status check racing each other count one payment; a different second payment is owed back.
const settle = async (partner, payment, via) => {
  if (partner.securityFee?.status === 'paid') {
    if (partner.securityFee.razorpayPaymentId !== payment.id) {
      await refuse(partner, { payment: await fetchPayment(payment), reason: 'Food safety fee already paid' }, 'rider_fee_duplicate_payment');
      return { duplicate: true };
    }
    return { paid: true };
  }
  const result = await confirmCapturedPayment({ paymentId: payment.id, razorpayOrderId: payment.order_id, expectedPaise: RIDER_FEE_PAISE });
  if (!result.ok) {
    await refuse(partner, result);
    return { refused: true, reason: result.reason };
  }
  const updated = await DeliveryPartner.findOneAndUpdate(
    { _id: partner._id, 'securityFee.status': { $ne: 'paid' } },
    {
      $set: {
        'securityFee.status': 'paid',
        'securityFee.amountPaise': result.payment.amount,
        'securityFee.paidAt': new Date(),
        'securityFee.method': 'online',
        'securityFee.razorpayOrderId': payment.order_id,
        'securityFee.razorpayPaymentId': result.payment.id,
      },
    },
    { new: true }
  ).lean();
  if (!updated) {
    // Lost a race to another payment that settled it first.
    const fresh = await DeliveryPartner.findById(partner._id).lean();
    return settle(fresh, result.payment, via);
  }
  logger.info({ partnerId: String(partner._id), razorpayPaymentId: result.payment.id, via }, 'Rider food safety fee paid');
  await notifyPaid(updated);
  return { paid: true };
};

const notifyPaid = (partner) =>
  notifyPartner(partner._id, {
    category: 'account',
    type: 'security_fee_paid',
    title: 'Food safety fee received',
    body: `We’ve received your ${rupees(partner.securityFee.amountPaise ?? RIDER_FEE_PAISE)} food safety fee. You can go online and take orders.`,
  });

/** POST /api/rider-fee/verify — from the checkout page, no rider login: the signature proves it. */
export const verifyFromPage = async ({ razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature }) => {
  if (!orderId || !paymentId || !signature) throw new ApiError(400, 'VALIDATION_ERROR', 'Missing payment details');
  if (!env.RAZORPAY_KEY_SECRET) throw new ApiError(503, 'PAYMENT_GATEWAY_UNAVAILABLE', 'Payment verification is not configured');
  if (!sameHex(hmacHex(`${orderId}|${paymentId}`, env.RAZORPAY_KEY_SECRET), signature)) {
    throw new ApiError(400, 'PAYMENT_VERIFICATION_FAILED', 'Payment signature verification failed');
  }
  const partner = await DeliveryPartner.findOne(byOrder(orderId)).select('securityFee').lean();
  if (!partner) throw new ApiError(404, 'NOT_FOUND', 'This payment is not for a food safety fee');
  const result = await settle(partner, { id: paymentId, order_id: orderId }, 'verify');
  if (result.refused) throw new ApiError(400, 'PAYMENT_VERIFICATION_FAILED', 'This payment could not be accepted');
  if (result.duplicate) throw new ApiError(409, 'ALREADY_PAID', 'The fee was already paid — this payment will be refunded');
  return { paid: true };
};

/** The webhook's branch for rider fees. False when the order isn't one. */
export const settleFromWebhook = async (payment) => {
  const partner = await DeliveryPartner.findOne(byOrder(payment.order_id)).select('securityFee').lean();
  if (!partner) return false;
  await settle(partner, payment, 'webhook');
  return true;
};

export const isRiderFeeOrder = (razorpayOrderId) => DeliveryPartner.exists(byOrder(razorpayOrderId));

/**
 * GET /partner/security-fee. While unpaid with a checkout open, asks Razorpay whether that order
 * has been paid (the rider may have closed the page before it confirmed) and settles it.
 */
export const statusFor = async (partnerId) => {
  let partner = await DeliveryPartner.findById(partnerId).select('securityFee').lean();
  if (!partner) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
  const orderId = partner.securityFee?.razorpayOrderId;
  if (partner.securityFee?.status !== 'paid' && orderId && getRazorpay()) {
    try {
      const { items = [] } = (await getRazorpay().orders.fetchPayments(orderId)) ?? {};
      const payment = items.find((p) => p.status === 'captured') ?? items.find((p) => p.status === 'authorized');
      if (payment) {
        await settle(partner, payment, 'status_check');
        partner = await DeliveryPartner.findById(partnerId).select('securityFee').lean();
      }
    } catch (err) {
      logger.warn({ err, partnerId: String(partnerId) }, 'Could not check the rider fee order with Razorpay');
    }
  }
  return feeView(partner);
};

/** An admin records a fee paid outside the app (cash, UPI, bank transfer). */
export const recordOffline = async ({ partnerId, method, reference = null, note = null, adminId }) => {
  const updated = await DeliveryPartner.findOneAndUpdate(
    { _id: partnerId, 'securityFee.status': { $ne: 'paid' } },
    {
      $set: {
        'securityFee.status': 'paid',
        'securityFee.amountPaise': RIDER_FEE_PAISE,
        'securityFee.paidAt': new Date(),
        'securityFee.method': method,
        'securityFee.recordedBy': adminId,
        'securityFee.reference': reference,
        'securityFee.note': note,
      },
    },
    { new: true }
  ).lean();
  if (!updated) {
    if (!(await DeliveryPartner.exists({ _id: partnerId }))) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
    throw new ApiError(409, 'ALREADY_PAID', 'The food safety fee is already paid');
  }
  await notifyPaid(updated);
  return updated;
};

/** An admin lets this rider work without paying the fee. */
export const waive = async ({ partnerId, adminId }) => {
  // Settles a checkout the rider has already paid but that isn't confirmed yet, so their money is
  // recorded as paid instead of being hidden behind a waiver.
  await statusFor(partnerId);
  const updated = await DeliveryPartner.findOneAndUpdate(
    { _id: partnerId, 'securityFee.status': { $nin: FEE_CLEARED } },
    { $set: { 'securityFee.status': 'waived', 'securityFee.waivedBy': adminId, 'securityFee.waivedAt': new Date() } },
    { new: true }
  ).lean();
  if (!updated) {
    const { status } = await statusFor(partnerId);
    throw status === 'paid'
      ? new ApiError(409, 'ALREADY_PAID', 'The food safety fee is already paid')
      : new ApiError(409, 'ALREADY_WAIVED', 'The food safety fee is already waived');
  }
  await notifyPartner(partnerId, {
    category: 'account',
    type: 'security_fee_waived',
    title: 'No food safety fee to pay',
    body: 'Yulo has waived your food safety fee. You can go online and take orders.',
  });
  return updated;
};

/**
 * Undoes a waiver: the fee is due again. An online rider goes offline (they would get no orders);
 * one on a delivery finishes it first and then gets no new ones.
 */
export const undoWaiver = async (partnerId) => {
  const updated = await DeliveryPartner.findOneAndUpdate(
    { _id: partnerId, 'securityFee.status': 'waived' },
    { $set: { 'securityFee.status': 'unpaid' } },
    { new: true }
  ).lean();
  if (!updated) {
    if (!(await DeliveryPartner.exists({ _id: partnerId }))) throw new ApiError(404, 'NOT_FOUND', 'Delivery partner not found');
    throw new ApiError(409, 'NOT_WAIVED', 'The food safety fee is not waived');
  }
  if (feeBlocks(updated)) {
    await DeliveryPartner.updateOne({ _id: partnerId, status: 'active' }, { $set: { status: 'inactive' } });
    await notifyPartner(partnerId, {
      category: 'account',
      type: 'security_fee_due',
      title: 'Food safety fee due',
      body: `Please pay the ${rupees(RIDER_FEE_PAISE)} food safety fee in the app to go online and take orders.`,
    });
  }
  return updated;
};
