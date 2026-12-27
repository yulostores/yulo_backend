import mongoose from 'mongoose';
import { refundSchema } from './refundSchema.js';

const orderSelectedOptionSchema = new mongoose.Schema(
  { optionId: { type: mongoose.Schema.Types.ObjectId, required: true }, qty: { type: Number, default: 1 } },
  { _id: false }
);

const orderItemSchema = new mongoose.Schema(
  {
    menuItemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    quantity: { type: Number, required: true, min: 1 },
    note: { type: String, default: '' },
    // Plate size for a dish sold in half and full portions (MenuItem.halfPlatePrice); null
    // for single-size dishes. The size is also in `name` ("Paneer Tikka (Half)") so every
    // ticket and bill shows it without reading this field.
    // A dish sold by weight carries its weight instead: '<grams>g' ("500g", name "… (500 g)").
    portion: {
      type: String,
      default: null,
      validate: { validator: (v) => v == null || v === 'half' || v === 'full' || /^\d+g$/.test(v), message: 'Invalid portion' },
    },
    // The dish's price already includes GST (MenuItem.priceIncludesGst at order time).
    priceIncludesGst: { type: Boolean, default: false },
    // Snapshotted from Cart.items[].selectedOptions at checkout (Prompt 10) — without
    // this, an order's price reflects its customization but there'd be no record of
    // WHICH options were actually picked, and Prompt 13's reorder would have nothing to
    // re-seed a new cart with. Empty for the raw-items POST /api/orders path (which has
    // no option-groups concept) and for orders placed before this field existed.
    selectedOptions: [orderSelectedOptionSchema],
  },
  { _id: false }
);

const deliveryAssignmentHistorySchema = new mongoose.Schema(
  {
    partnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner' },
    assignedAt: { type: Date },
    assignedBy: { type: String, enum: ['auto', 'admin'] },
    unassignedAt: { type: Date },
    reason: { type: String },
  },
  { _id: false }
);

// Every status the order has passed through, with who moved it and when. The kitchen
// (chef KDS) and the waiter portal both drive transitions, so a single `status` field
// alone can't answer "who marked this served, and at what time" — which is exactly what
// the owner's per-order detail view needs. Appended to on every accepted transition in
// services/kitchen.service.js's updateOrderStatus; seeded with the 'placed' entry at
// creation time so the timeline is never missing its own first step.
const orderStatusHistorySchema = new mongoose.Schema(
  {
    status: { type: String, required: true },
    at: { type: Date, default: Date.now },
    byStaffId: { type: mongoose.Schema.Types.ObjectId, ref: 'StaffMember', default: null },
    // Snapshotted, not just referenced — a staff member can later be renamed or soft
    // deleted (StaffMember.isActive:false), and the audit trail must still read correctly.
    byStaffName: { type: String, default: null },
    byRole: {
      type: String,
      enum: ['waiter', 'chef', 'owner', 'customer', 'guest', 'system', 'delivery_partner', 'admin'],
      default: 'system',
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    tableSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'TableSession', default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'StaffMember', default: null },
    type: { type: String, enum: ['dine_in', 'delivery', 'takeaway'], required: true },
    // The table this order belongs to. tableNumber is the human-facing identifier
    // (Table.identifier, e.g. "T4") snapshotted at placement so the order still reads
    // correctly if the table is renamed or deleted; tableId is the stable reference used
    // for grouping orders by table. Both are set from the order's TableSession in
    // services/order.service.js — before that they were left null on every dine-in order,
    // which is why the owner portal could not say which table an order came from.
    tableNumber: { type: String, default: null },
    tableId: { type: mongoose.Schema.Types.ObjectId, ref: 'Table', default: null },
    // WHO ordered, snapshotted at placement — the same three fields regardless of which
    // door the order came through, and deliberately the same names Bill.js already uses
    // (customerName/customerPhone) so a receipt and the order it was assembled from can
    // never disagree about the customer.
    //
    //   app customer  -> User.name / User.phone at the moment of ordering
    //   QR guest      -> TableSession.guestName / guestPhone (no account exists)
    //   waiter-placed -> whatever the session captured, else null (staffId says who rang it)
    //
    // Snapshotted rather than joined through userId on every read for the same reason
    // items[].name and tableNumber are: a customer can rename themselves or change their
    // number later, and last month's order must still read the way it was taken. `userId`
    // above stays the live reference for account-scoped queries; these two are the record.
    // placedBy is what distinguishes a null-name guest from a null-name anything else.
    customerName: { type: String, default: null },
    customerPhone: { type: String, default: null },
    // Who put the order in: a waiter on the floor (staffId is set), a guest scanning the
    // table QR with no account, or a signed-in customer. Distinct from staffId, which is
    // null for both guest and customer orders and so can't distinguish them on its own.
    placedBy: {
      type: String,
      enum: ['waiter', 'guest', 'customer', 'system'],
      default: 'customer',
    },
    batchNumber: { type: Number, default: 1 },
    items: { type: [orderItemSchema], required: true },
    subtotal: { type: Number, required: true },
    // Bill breakdown for delivery/checkout orders (services/order.service.js's
    // createOrderFromCart) — not part of the original prompt's field list, but without
    // these an order can't show what the customer actually paid beyond item subtotal, the
    // same way Bill.js separately holds gstAmount/serviceChargeAmount for dine-in. All
    // plain rupee numbers (not minor/paise units) — same convention as `subtotal` above
    // and every other price field in this codebase; see the naming note under
    // Public — Restaurants in API.md.
    deliveryFee: { type: Number, default: 0 },
    platformFee: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    tip: { type: Number, default: 0 },
    appliedDiscountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Discount', default: null },
    discountAmount: { type: Number, default: 0 },
    // Frozen at placement (subtotal + deliveryFee + platformFee + tax + tip - discountAmount)
    // — never recomputed later, same "never re-priced after the fact" convention as `items[].price`.
    grandTotal: { type: Number, default: null },
    // Σ dish packaging × qty incl. its GST (delivery/takeaway) — see charges.packaging.
    packagingCharge: { type: Number, default: 0 },
    // The full price breakdown, in PAISE, exactly as services/charges.service.js's
    // computeCustomerCharges produced it at placement — food and its GST, delivery (and who
    // paid it), platform fee with its GST, tip, round-off, the display lines, and the Finance
    // Settings version that priced it. Frozen; the rupee fields above are derived from it
    // (toLegacyTotals) for the screens that read them. Null on orders placed before B3, and
    // on dine-in rounds (their pricing lives on the table's Bill).
    charges: { type: mongoose.Schema.Types.Mixed, default: null },
    // What this order means for the restaurant's settlement, frozen when its ledger row was
    // written (services/ledger.service.js): customer paid, Yulo Money, settlement charge,
    // restaurant-borne delivery, Razorpay's actual fee, Yulo's margin, rider pay, the
    // restaurant's net. Views read this; nothing recomputes it. Null until settled-eligible.
    financials: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    // Free-text note "for the delivery partner" (screen 19) — distinct from
    // specialInstructions above, which is kitchen-facing prep notes; deliberately not the
    // same field, since the two have different audiences and this one flows to
    // buildOfferPayload (services/deliveryAssignment.service.js), not the kitchen.
    deliveryInstructions: { type: String, default: '' },
    // Simple restaurant-fulfillment toggles (screen 19's chip buttons) — flow to the
    // kitchen via notify.service.js's newOrder payload, not the delivery partner.
    cookingRequests: { type: Boolean, default: false },
    // What the cooking request actually is ("less spicy, no onion") — the toggle alone told
    // the kitchen there was a request but not what it was. Empty for orders without one.
    cookingInstructions: { type: String, default: '', trim: true, maxlength: 300 },
    extraCutlery: { type: Boolean, default: false },
    // A customer-chosen, opt-in, per-order delivery-ASSIGNMENT preference — distinct from
    // User.preferences.vegModeEnabled (menu-content filtering) and
    // User.preferences.vegFleetPreferenceEnabled (just the default pre-fill for this
    // toggle at checkout). See services/deliveryAssignment.service.js's rankCandidates —
    // this is the "Order has no fleet concept of its own" placeholder finally being filled in.
    vegFleetOptIn: { type: Boolean, default: false },
    vegFleetAssignmentStatus: {
      type: String,
      enum: ['not_requested', 'searching', 'assigned', 'fallback_any_partner'],
      default: 'not_requested',
    },
    // Drives the screen 23 countdown ("Auto-defaults to keep waiting in 02:48") — extended
    // by POST .../veg-fleet/keep-waiting and the background sweep
    // (deliveryAssignment.service.js's sweepExpiredVegFleetSearches), both of which leave
    // vegFleetAssignmentStatus as 'searching' rather than relaxing it automatically.
    vegFleetSearchDeadline: { type: Date, default: null },
    // True for the entire lifetime of a vegFleetOptIn order, in BOTH 'searching' and
    // 'fallback_any_partner' states — screen 23's fallback copy still promises a
    // sanitised, unbatched bag even when the strict veg-fleet-partner search is relaxed.
    // No order-batching/pooling feature exists anywhere in this codebase yet (each
    // partner already handles exactly one active delivery assignment at a time by
    // default — see finance.config.js's maxConcurrentOrdersPerPartner), so there is
    // nothing to batch this order INTO regardless; this field just documents the intent
    // for whenever a batching feature is eventually built.
    dedicatedBagRequired: { type: Boolean, default: false },
    specialInstructions: { type: String, default: '' },
    // 'served' is the dine-in terminal state: the food actually reached the table. It sits
    // between 'ready' (kitchen is done, food is on the pass) and the bill being settled,
    // and is set by the waiter, not the kitchen — see the waiter status endpoint in
    // controllers/staff/waiter.controller.js. Delivery/takeaway orders never enter it;
    // they go 'ready' -> 'out_for_delivery' -> 'delivered' as before.
    //
    // 'placed' means "waiting for the restaurant to accept". A customer's order (delivery
    // app, or the table QR) stops here until the owner portal accepts it — only then does
    // it become 'confirmed' and reach the chef KDS, the waiter portal and rider search.
    // Waiter-placed orders skip the gate (staff took the order in person) and are created
    // 'confirmed'. See services/orderApproval.service.js.
    status: {
      type: String,
      enum: ['placed', 'confirmed', 'preparing', 'ready', 'served', 'out_for_delivery', 'delivered', 'cancelled'],
      default: 'placed',
    },
    // When the restaurant accepted the order (placed -> confirmed). Null while it is still
    // awaiting approval, and for orders placed before the approval step existed.
    acceptedAt: { type: Date, default: null },
    // Why and by whom an order was cancelled — the restaurant rejecting it at the approval
    // step is the common case. Shown to the customer, so it is their-facing wording.
    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: null },
    cancelledBy: {
      type: String,
      enum: ['restaurant', 'kitchen', 'waiter', 'customer', 'admin', 'system', null],
      default: null,
    },
    // Legacy three-state view of `refund` below (none | pending | refunded), kept in step by
    // services/refund.service.js for the screens that still read it.
    refundStatus: { type: String, enum: ['none', 'pending', 'refunded'], default: 'none' },
    // The refund of this order's online payment, if one is owed — see models/refundSchema.js.
    refund: { type: refundSchema, default: () => ({}) },
    servedAt: { type: Date, default: null },
    statusHistory: { type: [orderStatusHistorySchema], default: [] },
    paymentStatus: {
      type: String,
      // 'pending_cod' is distinct from 'pending' — set by checkout (Prompt 10/11) for
      // paymentMethod:'cash' orders so it reads as "cash to be collected on delivery"
      // rather than "payment attempt in progress" (what 'pending' means for an online
      // order awaiting Razorpay verification/webhook). Existing non-checkout paths
      // (dine-in, the raw-items POST /api/orders) are unaffected — they still default to
      // plain 'pending', unchanged.
      enum: ['pending', 'pending_cod', 'paid', 'failed', 'refunded'],
      default: 'pending',
    },
    // When paymentStatus first became 'paid' — set by the hooks at the bottom of this file on
    // every write path, so no caller has to remember it. An online order only reaches the
    // restaurant (can be accepted) once paid, so its approval clock runs from here, not from
    // createdAt (services/orderApproval.service.js). Null for unpaid and pre-existing orders.
    paidAt: { type: Date, default: null },
    paymentMethod: { type: String, enum: ['cash', 'upi', 'card', 'online'], default: null },
    // HOW the money reaches anyone, which is what settlement cares about — distinct from
    // paymentMethod (the instrument). 'online' = paid to Yulo through Razorpay; 'cod' = cash
    // collected by the rider on delivery; 'counter' = paid to the restaurant directly at the
    // table (dine-in cash/UPI/card). Null on orders from before this field existed until
    // scripts-local/backfillPaymentChannel.js runs, and on a dine-in round until its bill is settled.
    paymentChannel: { type: String, enum: ['online', 'counter', 'cod', null], default: null },
    // The exact amount, in paise, the Razorpay order was created for. A captured payment is
    // only accepted when its amount equals this — see services/payment.service.js's
    // confirmCapturedPayment. Stored rather than re-derived from grandTotal so the comparison
    // is against what Razorpay was actually asked to collect.
    paymentAmountPaise: { type: Number, default: null },
    // Every Razorpay order id ever created for this payment, oldest first — a retry
    // (POST …/payment/retry) can replace paymentIntentId with a fresh one, and a payment that
    // completes late against an earlier one must still be recognised as this one's.
    paymentIntentHistory: { type: [String], default: [] },
    // How the payment was confirmed: the app's own verify call, Razorpay's webhook, or dev
    // simulation. Lets an app that lost its verify response see that a webhook settled it.
    paymentConfirmedVia: { type: String, enum: ['verify', 'webhook', 'simulation', null], default: null },
    // Razorpay's own deduction on the captured payment, in paise, read from the payment
    // entity (`fee` includes `tax`). Settlement uses the real figure, never an estimate.
    // select: false (with razorpayTax and financials) — platform-internal money: Razorpay's
    // cut and Yulo's margin. Never returned by any query unless the code asks for it
    // (.select('+razorpayFee …')); only the ledger, refund and admin-breakdown code does.
    razorpayFee: { type: Number, default: null, select: false },
    razorpayTax: { type: Number, default: null, select: false },
    // Why paymentStatus went to 'failed' when we refused a payment (amount/currency/order
    // mismatch), or the gateway's own failure description for a declined one.
    paymentFailureReason: { type: String, default: null },
    // Razorpay order id (created up front, before payment) — set when the Razorpay order
    // is created (controllers/order.controller.js's createRazorpayOrderIfNeeded), read
    // back by POST /api/orders/:id/payment/verify and the webhook to confirm a payment
    // actually belongs to this order before trusting its signature.
    paymentIntentId: { type: String, default: null },
    // The actual captured payment's own id — a distinct Razorpay identifier from the
    // order id above, set once payment succeeds (verify endpoint or webhook). Kept
    // separate rather than overwriting paymentIntentId, since a real refund flow would
    // need this payment-level id, not the order-level one.
    razorpayPaymentId: { type: String, default: null },
    // The full postal drop, snapshotted from the customer's chosen saved address. Was
    // {street, city, coordinates} only, which dropped state/pincode on the floor — the
    // restaurant portal's confirmation screen was already trying to render both, and the
    // delivery partner's offer payload had no house number or PIN to navigate to.
    // contactName/contactPhone are per-address on purpose: an order placed for someone
    // else (a gift, a parent's house) reaches a different person at the door than the one
    // the account belongs to. They default to the account's own name/phone at checkout.
    // A SNAPSHOT of the delivery address as it stood when the order was placed — never a
    // reference to User.savedAddresses, which the customer can edit or delete afterwards.
    //
    // Carries the same parts the saved address now stores (see User.js's addressSchema) so
    // the restaurant's order ticket and the rider's app get a flat number, a floor and a
    // landmark as separate lines instead of having to re-split one comma-joined string
    // that may or may not be in that order. `street` remains the composed one-line form for
    // every existing screen and every order placed before this.
    deliveryAddress: {
      label: { type: String, default: null },
      houseNumber: { type: String, default: null },
      floor: { type: String, default: null },
      building: { type: String, default: null },
      landmark: { type: String, default: null },
      area: { type: String, default: null },
      street: { type: String },
      city: { type: String },
      state: { type: String },
      pincode: { type: String },
      // Flat [lng, lat] rather than a GeoJSON object, unlike Restaurant.location and
      // DeliveryPartner.currentLocation. Kept flat deliberately: this is a frozen copy for
      // display and arithmetic, never a document queried by a 2dsphere index, and every
      // reader (geo.service.js, tracking.service.js, deliveryAssignment.service.js) has
      // always destructured it as a bare pair. `null` — never `[]` — when the customer's
      // address had no usable point; see services/geo.service.js's computeDropKm for why
      // the difference matters.
      coordinates: { type: [Number], default: null },
      contactName: { type: String, default: null },
      contactPhone: { type: String, default: null },
    },
    estimatedDeliveryTime: { type: Date },
    deliveredAt: { type: Date, default: null },
    deliveryAssignment: {
      partnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner', default: null },
      // Set only once a partner ACCEPTS an offer — stays 'unassigned' while an offer is
      // outstanding (offerStatus below tracks that in-flight state instead).
      status: {
        type: String,
        enum: ['unassigned', 'assigned', 'picked_up', 'delivered', 'failed'],
        default: 'unassigned',
      },
      assignedAt: { type: Date },
      assignedBy: { type: String, enum: ['auto', 'admin'] },
      // Pending-offer state (see services/deliveryAssignment.service.js) — a candidate is
      // "offered" the order in real time over Socket.IO and has offerExpiresAt to accept/reject
      // before it's treated as missed and re-offered to the next candidate.
      offeredTo: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner', default: null },
      offerExpiresAt: { type: Date, default: null },
      offerStatus: {
        type: String,
        enum: ['none', 'offered', 'accepted', 'rejected', 'expired'],
        default: 'none',
      },
      // Generated on accept (controllers/partner/order.controller.js). No SMS/push channel
      // exists in this codebase (notify.service.js is Socket.IO-only) — the customer's only
      // current way to see it is the customer-facing GET /api/orders/:id response, see the
      // comment on getOrder in controllers/order.controller.js.
      pickupOtp: { type: String, default: null },
      pickupOtpVerifiedAt: { type: Date, default: null },
      // The customer's code for the doorstep handover: created when the rider collects the food,
      // shown only to the customer (GET /api/orders/:id and tracking), and required by the
      // rider's "mark delivered". select:false so no restaurant, rider or admin view can carry
      // it by accident — the two places that need it select it explicitly.
      deliveryOtp: { type: String, default: null, select: false },
      // Wrong codes entered so far; at DELIVERY_OTP_MAX_ATTEMPTS the rider is locked out and
      // support closes the order (PATCH /api/admin/orders/:id/mark-delivered).
      deliveryOtpAttempts: { type: Number, default: 0 },
      deliveryOtpVerifiedAt: { type: Date, default: null },
      // When this delivery was added to the rider's totalDeliveries — set once, atomically, so
      // a delivery confirmed from both the rider app and the kitchen is counted once
      // (deliveryAssignment.service.js countCompletedDelivery).
      countedAt: { type: Date, default: null },
      // Self-reported at delivery time (CodCollection.jsx has no real payment-gateway/QR
      // verification today) — codDiscrepancy is set instead of hard-failing the delivery when
      // it doesn't match `subtotal`; see the comment on deliverOrder for why.
      codCollected: { type: Number, default: null },
      codDiscrepancy: { type: Number, default: null },
      // Computed and frozen once at delivery time (controllers/partner/order.controller.js's
      // deliverOrder) — never recomputed afterward, so a partner's historical earnings don't
      // shift if rates change later. distanceKm is the actual haversine figure used for
      // distancePay, stored alongside it so the frozen breakdown is self-consistent rather than
      // relying on recomputing the same number again later. surgePay/tip/penalty are always 0
      // today — no surge-pricing engine, tipping mechanism, or penalty-rules engine exists
      // anywhere in this codebase; see services/earnings.service.js for the full picture of
      // which of these components are real (funded, reconciled with admin payouts) vs
      // informational placeholders.
      earningsBreakdown: {
        basePay: { type: Number, default: 0 },
        distanceKm: { type: Number, default: null },
        distancePay: { type: Number, default: 0 },
        // The per-km incentive on top of distancePay (Finance Settings riderIncentivePerKmRate).
        distanceIncentive: { type: Number, default: 0 },
        surgePay: { type: Number, default: 0 },
        tip: { type: Number, default: 0 },
        penalty: { type: Number, default: 0 },
        // When this breakdown was worked out — at assignment since B4 (rider accepts / admin
        // reassigns), from Finance Settings' rider rates and the order's tip. Null on orders
        // whose breakdown predates that; deliverOrder fills those in at delivery.
        computedAt: { type: Date, default: null },
      },
      history: [deliveryAssignmentHistorySchema],
    },
  },
  { timestamps: true }
);

orderSchema.index({ 'deliveryAssignment.partnerId': 1, 'deliveryAssignment.status': 1 });

orderSchema.index({ restaurantId: 1, createdAt: -1 });
orderSchema.index({ tableSessionId: 1 });
orderSchema.index({ restaurantId: 1, tableId: 1, createdAt: -1 });
orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ status: 1, restaurantId: 1 });
orderSchema.index({ paymentIntentId: 1 }, { sparse: true });
orderSchema.index({ paymentIntentHistory: 1 });
orderSchema.index({ 'refund.status': 1, updatedAt: -1 });
orderSchema.index({ 'refund.razorpayRefundId': 1 }, { sparse: true });
// Refund webhooks fall back to finding the order by its captured payment id.
orderSchema.index({ razorpayPaymentId: 1 }, { partialFilterExpression: { razorpayPaymentId: { $type: 'string' } } });

// paidAt: stamped the first time a write sets paymentStatus to 'paid' — whether through
// save() or an update query ($set or a plain field). A write that sets paidAt itself wins. A
// document created already paid (an import, a fixture) is left as given: there is no moment of
// payment to record, and readers fall back to createdAt.
orderSchema.pre('save', function stampPaidAt() {
  if (this.isNew) return;
  if (this.isModified('paymentStatus') && this.paymentStatus === 'paid' && !this.paidAt) this.paidAt = new Date();
});
orderSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function stampPaidAt() {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;
  const set = update.$set ?? {};
  const setsPaid = set.paymentStatus === 'paid' || update.paymentStatus === 'paid';
  const setsPaidAt = 'paidAt' in set || 'paidAt' in update;
  if (setsPaid && !setsPaidAt) this.setUpdate({ ...update, $set: { ...set, paidAt: new Date() } });
});

export default mongoose.model('Order', orderSchema);
