import Order from '../models/Order.js';
import { ONLINE_ITEM_FILTER } from '../utils/onlineMenu.js';
import { nameWithPortion, portionFromSelections, resolvePortion } from './portion.service.js';
import TableSession from '../models/TableSession.js';
import Table from '../models/Table.js';
import MenuItem from '../models/MenuItem.js';
import OptionGroup from '../models/OptionGroup.js';
import Cart from '../models/Cart.js';
import Discount from '../models/Discount.js';
import User from '../models/User.js';
import Restaurant from '../models/Restaurant.js';
import { runOnce } from './idempotency.service.js';
import { getActiveSettings } from './financeSettings.service.js';
import {
  computeCustomerCharges,
  toLegacyTotals,
  DELIVERY_ISSUE_MESSAGES,
} from './charges.service.js';
import { resolveDelivery } from './serviceArea.service.js';
import { toPaise } from '../utils/money.js';
import * as cartService from './cart.service.js';
import * as discountService from './discount.service.js';
import { ensureAddressLocated } from './user.service.js';
import { ApiError } from '../utils/ApiError.js';
import { isPubliclyVisible } from '../utils/publicRestaurant.js';
import { notifyService } from './notify.service.js';
import { now as clockNow } from '../utils/clock.js';
import logger from '../utils/logger.js';
import { publishOffer } from './liveBroadcast.service.js';

// The one place "who is this order for" is answered, for every door an order can come
// through. Returns the pair that gets snapshotted onto the order (see the comment on
// Order.customerName) — a signed-in account's current name/phone, or the guest details
// the table sitting captured, or nulls when neither exists (a waiter ringing in for a
// walk-in who gave nothing; `placedBy`/`staffId` still say who took it).
//
// Both are read fresh here rather than trusted from the caller: the phone in particular
// is the account's verified number, and a client must never be able to claim a different
// one on an order the restaurant will then use to call someone.
const resolveOrderCustomer = async ({ userId, session }) => {
  if (userId) {
    const user = await User.findById(userId).select('name phone').lean();
    return {
      customerName: user?.name?.trim() || null,
      customerPhone: user?.phone || null,
    };
  }

  return {
    customerName: session?.guestName?.trim() || null,
    customerPhone: session?.guestPhone || null,
  };
};

// Prices a delivery/takeaway order with the one pricing engine (services/charges.service.js)
// — the same one the cart preview and checkout summary show — and returns the breakdown to
// freeze on Order.charges plus the legacy rupee fields derived from it. Shared by both doors
// an app order comes through (the cart checkout and the raw-items POST /api/orders) so
// neither can be placed at a price the other would not charge.
//
// A delivery the platform can't price is refused here, before anything is written: an
// address never placed on the map (no distance → no delivery fee), or one outside the
// restaurant's delivery range or Yulo's service area.
// Σ packaging charge × quantity over the order's lines, in paise.
const packagingPaiseOf = (lines, menuItemById) =>
  lines.reduce((sum, line) => {
    const mi = menuItemById.get(String(line.menuItemId));
    return sum + toPaise(mi?.packagingCharge ?? 0) * (line.quantity ?? line.qty ?? 0);
  }, 0);

// The part of the food total priced GST-inclusive (order lines snapshot MenuItem.priceIncludesGst).
export const inclusivePaiseOf = (lines) =>
  lines.reduce((sum, l) => sum + (l.priceIncludesGst ? toPaise(l.price) * (l.quantity ?? l.qty ?? 0) : 0), 0);

const priceAppOrder = async ({ type, restaurant, subtotal, discountAmount = 0, tip = 0, dropCoordinates, packagingPaise = 0, foodInclusivePaise = 0 }) => {
  let distanceKm = null;
  if (type === 'delivery') {
    const resolved = await resolveDelivery(restaurant, dropCoordinates);
    if (resolved.issue) {
      throw new ApiError(400, resolved.issue, DELIVERY_ISSUE_MESSAGES[resolved.issue]);
    }
    distanceKm = resolved.distanceKm;
  }

  const charges = computeCustomerCharges({
    orderType: type,
    foodSubtotalPaise: toPaise(subtotal),
    discountPaise: toPaise(discountAmount),
    restaurant,
    distanceKm,
    tipPaise: toPaise(tip),
    packagingPaise,
    foodInclusivePaise,
    settings: await getActiveSettings(),
  });
  return { charges, ...toLegacyTotals(charges) };
};

// Payment fields for a delivery/takeaway order. 'online' waits for Razorpay; anything else
// on a delivery is cash collected by the rider (COD), on a takeaway cash paid at the counter
// on pickup. pending_cod reads as "cash to be collected", not "payment attempt in progress".
const paymentFieldsFor = ({ paymentMethod, type }) => {
  if (paymentMethod === 'online') {
    return { paymentMethod: 'online', paymentStatus: 'pending', paymentChannel: 'online' };
  }
  return {
    paymentMethod: paymentMethod === 'card' ? 'card' : 'cash',
    paymentStatus: type === 'delivery' ? 'pending_cod' : 'pending',
    paymentChannel: type === 'delivery' ? 'cod' : 'counter',
  };
};

// Idempotency-Key: the same key from the same orderer (signed-in customer, waiter, or guest
// at this restaurant) creates one order, however often it is retried or raced — the repeat
// gets { orderId, duplicate: true }. See services/idempotency.service.js.
export const createOrder = (args) =>
  runOnce({
    scope: `order:${args.restaurantId}:${args.userId ?? args.staffId ?? 'guest'}`,
    key: args.idempotencyKey,
    create: () => createOrderOnce(args),
  });

const createOrderOnce = async ({
  restaurantId,
  tableSessionId,
  userId,
  staffId,
  type,
  items,
  specialInstructions = '',
  paymentMethod,
  deliveryAddress,
}) => {

  // Step 1 — Validate restaurant
  const restaurant = await Restaurant.findById(restaurantId).lean();
  // isPubliclyVisible, not just isActive: a suspended or not-yet-approved restaurant is
  // one a customer should never have reached a checkout for in the first place, and this
  // is the last point at which that can still be caught.
  if (!isPubliclyVisible(restaurant)) {
    throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found');
  }

  // Step 2 — Validate and snapshot items
  const itemIds = items.map((i) => i.menuItemId);
  const menuItems = await MenuItem.find({
    _id: { $in: itemIds },
    restaurantId,
    isAvailable: true,
    // No table sitting = a delivery/takeaway order: dine-in-only dishes can't be on it.
    ...(tableSessionId ? {} : ONLINE_ITEM_FILTER),
  }).lean();

  // Distinct ids: the same dish can be on the order twice (a half plate and a full plate).
  if (menuItems.length !== new Set(itemIds.map(String)).size) {
    throw new ApiError(400, 'ORDER_ITEM_UNAVAILABLE', 'One or more items are unavailable');
  }

  const menuItemMap = new Map(menuItems.map((m) => [m._id.toString(), m]));

  const snapshots = items.map((i) => {
    const mi = menuItemMap.get(i.menuItemId.toString());
    // Half/full plate: the size picks the price and goes into the line's name.
    const { name, price, portion } = resolvePortion(mi, i.portion);
    return {
      menuItemId: mi._id,
      name,
      price,
      quantity: i.quantity,
      note: i.note || '',
      portion,
      priceIncludesGst: Boolean(mi.priceIncludesGst),
    };
  });

  const subtotal = snapshots.reduce((sum, i) => sum + i.price * i.quantity, 0);

  // Step 3 — Dine-in path (no transaction — works with standalone MongoDB)
  if (tableSessionId) {
    const updatedSession = await TableSession.findOneAndUpdate(
      { _id: tableSessionId, status: 'open' },
      { $inc: { batchCount: 1 } },
      { new: true }
    );
    if (!updatedSession) {
      throw new ApiError(400, 'TABLE_SESSION_CLOSED', 'Session is not open');
    }

    const batchNumber = updatedSession.batchCount;

    // Snapshot the table onto the order itself. The session already knows its tableId,
    // but every consumer of an order (kitchen ticket, owner's Manage Orders, the
    // dashboard's live feed, the notify payload) would otherwise have to re-resolve
    // TableSession -> Table just to name the table the food is going to — and until now
    // none of them did, so `tableNumber` sat null on every dine-in order ever placed.
    const table = await Table.findById(updatedSession.tableId).select('identifier').lean();

    // The sitting is the guest's identity when there is no account — a QR guest and a
    // walk-in a waiter rang in are both "no userId", and the session is the only place
    // their name/number was ever collected.
    const customer = await resolveOrderCustomer({ userId, session: updatedSession });

    // A waiter taking the order in person IS the restaurant accepting it, so it skips the
    // approval step and goes straight to the kitchen. A guest or customer ordering from the
    // table QR waits at 'placed' for the owner portal, like a delivery order does.
    const placedAt = new Date();
    const byRole = staffId ? 'waiter' : userId ? 'customer' : 'guest';
    const preApproved = Boolean(staffId);

    const order = await Order.create({
      restaurantId,
      tableSessionId,
      tableId: updatedSession.tableId,
      tableNumber: table?.identifier ?? null,
      userId,
      staffId,
      ...customer,
      placedBy: staffId ? 'waiter' : userId ? 'customer' : 'guest',
      type: 'dine_in',
      batchNumber,
      items: snapshots,
      subtotal,
      specialInstructions,
      paymentMethod: paymentMethod || 'cash',
      status: preApproved ? 'confirmed' : 'placed',
      acceptedAt: preApproved ? placedAt : null,
      statusHistory: [
        { status: 'placed', at: placedAt, byStaffId: staffId ?? null, byRole },
        ...(preApproved
          ? [{ status: 'confirmed', at: placedAt, byStaffId: staffId, byRole: 'waiter' }]
          : []),
      ],
    });

    await TableSession.findByIdAndUpdate(tableSessionId, {
      $push: { orders: order._id },
    });

    notifyService.newOrder(order);
    return order;
  }

  // Step 4 — Delivery / takeaway path
  const customer = await resolveOrderCustomer({ userId, session: null });

  const order = await Order.create({
    restaurantId,
    userId,
    staffId: null,
    placedBy: 'customer',
    ...customer,
    type,
    batchNumber: 1,
    items: snapshots,
    subtotal,
    // Priced exactly like a cart checkout. This path used to freeze only the item subtotal
    // and leave grandTotal null, so an online order placed through it was charged without
    // its delivery fee, platform fee or tax.
    ...(await priceAppOrder({
      type,
      restaurant,
      subtotal,
      dropCoordinates: deliveryAddress?.coordinates,
      packagingPaise: packagingPaiseOf(items, menuItemMap),
      foodInclusivePaise: inclusivePaiseOf(snapshots),
    })),
    specialInstructions,
    ...paymentFieldsFor({ paymentMethod, type }),
    // The address the caller passed, with the account's own name/number filled in as the
    // door contact when it carries none — an order the restaurant can't get a person at
    // is the failure this whole field exists to prevent.
    deliveryAddress: deliveryAddress
      ? {
          ...deliveryAddress,
          contactName: deliveryAddress.contactName || customer.customerName,
          contactPhone: deliveryAddress.contactPhone || customer.customerPhone,
        }
      : deliveryAddress,
    statusHistory: [{ status: 'placed', at: new Date(), byRole: 'customer' }],
  });

  notifyService.newOrder(order);
  return order;
};

// Turns the caller's cart (Prompt 9) into a real Order. Sequential writes, not wrapped in
// a Mongo transaction — no transaction pattern actually exists anywhere in this codebase
// today (createOrder's own dine-in path above is explicitly commented "no transaction —
// works with standalone MongoDB"), and introducing one here would require replica-set
// infrastructure this project doesn't run. This accepts the same class of non-atomicity
// the dine-in path above already does (its TableSession batchCount increments before
// Order.create, with no rollback if that create then fails) — if the cart-clear below
// fails after the order was already created, the customer keeps a stale cart alongside a
// real order, recoverable via DELETE /api/cart.
// Idempotent per customer + Idempotency-Key: the claim is taken before the cart is read, so a
// retry after the first attempt already emptied the cart gets that order back, not "Cart is
// empty".
export const createOrderFromCart = (args) =>
  runOnce({
    scope: `checkout:${args.userId}`,
    key: args.idempotencyKey,
    create: () => createOrderFromCartOnce(args),
  });

const createOrderFromCartOnce = async ({
  userId,
  addressId,
  deliveryInstructions = '',
  cookingRequests = false,
  cookingInstructions = '',
  extraCutlery = false,
  tip = 0,
  vegFleetOptIn = false,
  paymentMethod,
  expectedTotalPaise = null,
}) => {
  const cart = await Cart.findOne({ userId });
  if (!cart || cart.items.length === 0 || !cart.restaurantId) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Cart is empty');
  }

  const restaurant = await Restaurant.findById(cart.restaurantId).lean();
  if (!isPubliclyVisible(restaurant)) {
    throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found');
  }

  // name/phone as well as the addresses: the order snapshots WHO ordered, not just where
  // it goes (see the comment on Order.customerName).
  const user = await User.findById(userId).select('name phone savedAddresses').lean();
  const address = addressId
    ? user.savedAddresses.find((a) => String(a._id) === String(addressId))
    : user.savedAddresses.find((a) => a.isDefault) || user.savedAddresses[0];
  if (!address) throw new ApiError(400, 'VALIDATION_ERROR', 'No delivery address available');

  // The order is the last point at which this address can still be put on the map. Usually a
  // no-op — the checkout summary already ran the same lookup and wrote the result back — but
  // not every placement is preceded by one (an address added or switched since, a retried
  // checkout, a client that never loaded the summary). Returns null for an address the
  // geocoder genuinely cannot place — and since the delivery fee is priced by distance, such
  // an address is now refused at pricing below (400 ADDRESS_NOT_LOCATED) rather than turned
  // into an order nobody can price or route.
  const dropCoordinates = await ensureAddressLocated(userId, address);

  // Step 1 — Re-validate item prices/availability fresh (menu items may have changed
  // since they were added to cart) — the cart's own unitPrice snapshot is only for
  // display continuity while browsing; the actual order commit never trusts it blindly.
  const menuItemIds = cart.items.map((i) => i.menuItemId);
  const [menuItems, optionGroups] = await Promise.all([
    MenuItem.find({ _id: { $in: menuItemIds } }).lean({ virtuals: true }),
    OptionGroup.find({ menuItemId: { $in: menuItemIds } }).lean(),
  ]);
  const menuItemById = new Map(menuItems.map((m) => [String(m._id), m]));
  const groupsByMenuItemId = new Map();
  for (const group of optionGroups) {
    const key = String(group.menuItemId);
    if (!groupsByMenuItemId.has(key)) groupsByMenuItemId.set(key, []);
    groupsByMenuItemId.get(key).push(group);
  }

  const unavailable = [];
  const priceChanged = [];
  const snapshots = [];

  for (const item of cart.items) {
    const menuItem = menuItemById.get(String(item.menuItemId));
    // A dish switched to dine-in only since it went into the cart counts as unavailable online.
    if (!menuItem || !menuItem.isAvailable || menuItem.availableOnline === false) {
      unavailable.push({ menuItemId: item.menuItemId, name: item.name });
      continue;
    }

    const groups = groupsByMenuItemId.get(String(item.menuItemId)) ?? [];
    const pricing = cartService.priceItemSelection(menuItem, groups, item.selectedOptions);
    if (!pricing.valid) {
      // A previously-valid customization became invalid (e.g. the owner deleted that
      // option group) — treated the same as "item unavailable", not a separate error
      // class, since either way this line can no longer be checked out as-is.
      unavailable.push({ menuItemId: item.menuItemId, name: item.name });
      continue;
    }

    if (pricing.totalPriceMinor !== item.unitPrice) {
      // Never silently charge a different amount than what the cart showed — surface it
      // so the client can prompt "prices changed, please review your cart" instead.
      priceChanged.push({
        menuItemId: item.menuItemId,
        name: item.name,
        oldPrice: item.unitPrice,
        newPrice: pricing.totalPriceMinor,
      });
      continue;
    }

    const portion = portionFromSelections(groups, item.selectedOptions);
    snapshots.push({
      menuItemId: menuItem._id,
      name: nameWithPortion(menuItem.name, portion),
      portion,
      priceIncludesGst: Boolean(menuItem.priceIncludesGst),
      price: pricing.totalPriceMinor,
      quantity: item.qty,
      note: '',
      selectedOptions: item.selectedOptions,
    });
  }

  if (unavailable.length > 0) {
    throw new ApiError(
      400,
      'ORDER_ITEM_UNAVAILABLE',
      'One or more cart items are no longer available',
      { items: unavailable }
    );
  }
  if (priceChanged.length > 0) {
    throw new ApiError(
      409,
      'CART_PRICE_CHANGED',
      'Some item prices have changed — please review your cart',
      { items: priceChanged }
    );
  }

  // Step 2 — Bill, recomputed fresh from the re-validated snapshots above (not the
  // cart's own possibly-stale computeBill) — by the same pricing engine, so it can only
  // differ from what the customer was shown if the menu or the settings changed meanwhile.
  const subtotal = snapshots.reduce((sum, s) => sum + s.price * s.quantity, 0);

  let discountAmount = 0;
  let appliedDiscountId = null;
  let personalOffer = null;
  const at = clockNow();
  if (cart.appliedDiscountId) {
    const discount = await Discount.findById(cart.appliedDiscountId).lean();
    try {
      discountService.validateDiscountForOrder(discount, {
        subtotal,
        orderType: 'delivery',
        userId,
        restaurantId: cart.restaurantId,
        cartMenuItemIds: snapshots.map((s) => s.menuItemId),
        now: at,
      });
      discountAmount = await discountService.computeDiscountAmount(discount, subtotal, {
        lines: snapshots.map((s) => ({ menuItemId: s.menuItemId, amountPaise: toPaise(s.price) * s.quantity })),
      });
      appliedDiscountId = discount._id;
      if (discount.kind === 'personal') personalOffer = discount;
    } catch (err) {
      // A personal offer someone else's checkout already used, or one that ran out, fails the
      // checkout instead: the customer was shown the discount, and an order at full price is
      // not what they agreed to (parallel checkouts from two devices end here).
      if (discount?.kind === 'personal' && ['OFFER_ALREADY_USED', 'OFFER_EXPIRED'].includes(err.code)) throw err;
      // Otherwise the same "silently stop applying rather than block checkout" behavior as
      // cart.service.js's computeBill — see that comment for the reasoning.
    }
  }

  // Throws ADDRESS_NOT_LOCATED / OUT_OF_DELIVERY_RANGE / OUT_OF_SERVICE_AREA before the order exists.
  const pricing = await priceAppOrder({
    type: 'delivery',
    restaurant,
    subtotal,
    discountAmount,
    tip,
    dropCoordinates,
    packagingPaise: packagingPaiseOf(snapshots, menuItemById),
    foodInclusivePaise: inclusivePaiseOf(snapshots),
  });

  // The total the customer was shown (the checkout summary's charges.grandTotal). When the app
  // sends it, a Finance Settings change or a re-priced delivery between that screen and this
  // tap is refused instead of charging a different amount than the button said — nothing is
  // created, and the new charges come back for the app to show.
  if (expectedTotalPaise != null && pricing.charges.grandTotal !== expectedTotalPaise) {
    throw new ApiError(409, 'PRICE_CHANGED', 'The total has changed — please review it before paying', {
      expectedTotalPaise,
      charges: pricing.charges,
    });
  }

  // A personal offer is redeemable once: claim it now — after the price check above, so a
  // mismatch claims nothing — with one conditional increment. Exactly one of any number of
  // parallel checkouts wins; the rest create no order. An Idempotency-Key replay never gets
  // here (runOnce returns the first order before this function runs).
  if (personalOffer) await claimPersonalOffer(personalOffer, userId, at);

  // Never trust the client's raw vegFleetOptIn claim — only honor it if this restaurant
  // actually has veg-fleet coverage. A restaurant without it gets a normal order,
  // regardless of what the client sent.
  const effectiveVegFleetOptIn = Boolean(vegFleetOptIn && restaurant.vegFleetAvailable);

  let order;
  try {
    order = await Order.create({
      restaurantId: cart.restaurantId,
      userId,
      staffId: null,
      placedBy: 'customer',
      statusHistory: [{ status: 'placed', at: new Date(), byRole: 'customer' }],
      type: 'delivery',
      batchNumber: 1,
      items: snapshots,
      // charges + subtotal/deliveryFee/platformFee/tax/tip/discountAmount/grandTotal
      ...pricing,
      appliedDiscountId,
      deliveryInstructions,
      cookingRequests,
      cookingInstructions,
      // Text without the toggle still means there is a request.
      ...(cookingInstructions ? { cookingRequests: true } : {}),
      extraCutlery,
      // The wire value is 'cod' | 'online'; the model stores the instrument ('cash' for COD)
      // plus the channel. COD reads as "cash to be collected on delivery" from the moment the
      // order exists — distinct from 'pending', which for an 'online' order means "awaiting
      // Razorpay verification/webhook".
      ...paymentFieldsFor({ paymentMethod, type: 'delivery' }),
      customerName: user.name?.trim() || null,
      customerPhone: user.phone || null,
      // The whole address, not the two fields it used to keep: state and pincode were
      // dropped here, which left the restaurant and the delivery partner with a street line
      // and a city and no PIN to navigate by. contactName/contactPhone fall back to the
      // account holder — an address saved for someone else carries its own.
      deliveryAddress: {
        label: address.customLabel?.trim() || address.label || null,
        // Every part, not just the composed line: the restaurant's ticket and the rider's app
        // can then show "B-402" and "Near City Mall" as their own lines. `street` still
        // carries the joined form for everything that reads one string.
        houseNumber: address.houseNumber ?? null,
        floor: address.floor ?? null,
        building: address.building ?? null,
        landmark: address.landmark ?? null,
        area: address.area ?? null,
        street: address.street,
        city: address.city,
        state: address.state,
        pincode: address.pincode,
        // Resolved above, not read off the address: a point the geocoder only just recovered
        // belongs on this order too, not just on the next one. Already normalised to a real
        // pair or a clean null — an address whose geocode failed can hold an empty coordinates
        // array, and `[]` survives `??` intact, reaching computeDropKm where destructuring it
        // yields undefined and the haversine returns NaN, straight into the rider's distance
        // pay and the customer's ETA. `null` is what every reader already handles.
        coordinates: dropCoordinates,
        contactName: address.contactName?.trim() || user.name?.trim() || null,
        contactPhone: address.contactPhone || user.phone || null,
      },
      vegFleetOptIn: effectiveVegFleetOptIn,
      dedicatedBagRequired: effectiveVegFleetOptIn,
      vegFleetAssignmentStatus: effectiveVegFleetOptIn ? 'searching' : 'not_requested',
      // Not started yet: the veg-fleet rider search (and the customer's countdown for it)
      // begins when the restaurant accepts the order — see kitchen.service.js's
      // updateOrderStatus. Until then there is no search to count down.
      vegFleetSearchDeadline: null,
    });
  } catch (err) {
    if (personalOffer) await releaseClaim(personalOffer._id);
    throw err;
  }

  if (personalOffer) {
    const redeemed = await Discount.findOneAndUpdate(
      { _id: personalOffer._id },
      { $set: { offerStatus: 'redeemed', isOpen: false, status: 'expired', redeemedAt: at, orderId: order._id } },
      { new: true, lean: true }
    );
    // The session's own update (converted) is announced by the order_placed event.
    if (redeemed) await publishOffer(redeemed, { toCustomer: true, at });
    // For the order_placed activity event (controllers/order.controller.js).
    order.$locals.personalOfferId = personalOffer._id;
  }

  // Clear the cart on success — see the file-level comment on this function for why this
  // isn't (and can't cheaply be) wrapped in the same transaction as Order.create above.
  cart.items = [];
  cart.restaurantId = null;
  cart.appliedDiscountId = null;
  await cart.save();

  // NOT autoAssign(order) here — kitchen.service.js's updateOrderStatus already triggers
  // delivery-partner search when the restaurant confirms the order ('placed' -> 'confirmed'),
  // and that trigger point is unchanged by this feature. autoAssign now reads
  // order.vegFleetOptIn/vegFleetAssignmentStatus itself (see rankCandidates), so whenever
  // that existing trigger fires, it automatically respects veg-fleet filtering — no new
  // call site needed here.
  notifyService.newOrder(order);

  return order;
};

// One redemption of a personal offer, or 409: OFFER_ALREADY_USED when it has been used (or is
// being used by a parallel checkout), OFFER_EXPIRED when it ran out or was revoked/expired.
const claimPersonalOffer = async (offer, userId, at) => {
  const claimed = await Discount.findOneAndUpdate(
    {
      _id: offer._id,
      kind: 'personal',
      targetUserId: userId,
      isOpen: true,
      endDate: { $gt: at },
      $expr: { $lt: ['$redemptionCount', '$maxRedemptions'] },
    },
    { $inc: { redemptionCount: 1 } },
    { new: true }
  );
  if (claimed) return;
  const current = await Discount.findById(offer._id).select('redemptionCount maxRedemptions offerStatus').lean();
  if (current && (current.offerStatus === 'redeemed' || current.redemptionCount >= current.maxRedemptions)) {
    throw new ApiError(409, 'OFFER_ALREADY_USED', 'This offer has already been used');
  }
  throw new ApiError(409, 'OFFER_EXPIRED', 'This offer has expired');
};

// The order couldn't be created after the claim: give the redemption back.
const releaseClaim = async (offerId) => {
  try {
    await Discount.updateOne({ _id: offerId, redemptionCount: { $gt: 0 } }, { $inc: { redemptionCount: -1 } });
  } catch (err) {
    logger.error({ err, offerId: String(offerId) }, 'Could not release a personal offer claim after a failed order');
  }
};

// Seeds a fresh Cart from a past order rather than creating an Order directly — the
// customer still goes through checkout normally (screen 25's "Reorder" button, screen
// 28's per-order-history-card version). Each item is added via cartService.addItem
// UNCHANGED, so a reordered cart behaves identically to one built by hand: same pricing
// re-validation, same single-restaurant rule, same CART_RESTAURANT_CONFLICT behavior if
// the customer already has an unrelated cart going — this deliberately does NOT
// pre-emptively clear their existing cart, so that conflict surfaces exactly the same
// "Discard cart from X?" dialog the client already knows how to render for any other add.
export const reorderOrder = async (orderId, userId) => {
  const order = await Order.findOne({ _id: orderId, userId }).lean();
  if (!order) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  if (order.type !== 'delivery') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Only delivery orders can be reordered');
  }

  const user = await User.findById(userId).select('preferences').lean();
  const vegModeEnabled = Boolean(user?.preferences?.vegModeEnabled);

  const menuItemIds = order.items.map((i) => i.menuItemId);
  const menuItems = await MenuItem.find({ _id: { $in: menuItemIds } }).lean({ virtuals: true });
  const menuItemById = new Map(menuItems.map((m) => [String(m._id), m]));

  // Batch-resolve veg substitutes for any current non-veg item that has one — same
  // pattern as services/home.service.js's getRecommendedItems. Comparing each item's
  // CURRENT foodType against the CUSTOMER'S CURRENT preference (rather than trying to
  // recall what vegModeEnabled was back when this order was placed, which Order doesn't
  // record) already naturally no-ops for items that don't need to change — e.g. if veg
  // mode was already on at order time, the stored item is already the veg variant, so
  // `foodType === 'veg'` here and nothing gets substituted a second time.
  const variantIds = menuItems
    .filter((m) => m.foodType !== 'veg' && m.vegVariantId)
    .map((m) => m.vegVariantId);
  const variants = variantIds.length > 0
    ? await MenuItem.find({ _id: { $in: variantIds }, isAvailable: true, ...ONLINE_ITEM_FILTER }).lean({ virtuals: true })
    : [];
  const variantById = new Map(variants.map((v) => [String(v._id), v]));

  const removedItems = [];
  const toAdd = [];

  for (const original of order.items) {
    const menuItem = menuItemById.get(String(original.menuItemId));
    if (!menuItem || !menuItem.isAvailable) {
      removedItems.push({ menuItemId: original.menuItemId, name: original.name, reason: 'unavailable' });
      continue;
    }

    if (vegModeEnabled && menuItem.foodType !== 'veg') {
      const variant = menuItem.vegVariantId ? variantById.get(String(menuItem.vegVariantId)) : null;
      if (!variant) {
        removedItems.push({ menuItemId: original.menuItemId, name: original.name, reason: 'no_veg_substitute' });
        continue;
      }
      // Substituting to a different item resets customization — the original
      // selectedOptions belong to the OLD item's option groups, which essentially never
      // apply to the substitute's.
      toAdd.push({ menuItemId: variant._id, qty: original.quantity, selectedOptions: [] });
      continue;
    }

    toAdd.push({
      menuItemId: menuItem._id,
      qty: original.quantity,
      selectedOptions: original.selectedOptions || [],
    });
  }

  // Structural conflicts (a different restaurant already in the cart) abort the whole
  // reorder immediately, since every remaining item would hit the same conflict — that's
  // not a per-item "availability" problem, so it isn't folded into removedItems.
  for (const item of toAdd) {
    try {
      await cartService.addItem(userId, item);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CART_RESTAURANT_CONFLICT') throw err;
      removedItems.push({ menuItemId: item.menuItemId, name: null, reason: 'invalid_customization' });
    }
  }

  const { cart, bill } = await cartService.getCart(userId);
  return { cart, bill, removedItems };
};
