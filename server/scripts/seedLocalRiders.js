// LOCAL TESTING ONLY. Fills a local database with rider-app test data, so every rider screen
// can be tried without waiting on an admin, a restaurant or a customer:
//
//   - approves the riders you name (or every rider still in onboarding) and, unless told not to,
//     marks their training done, so they land straight on Home;
//   - adds test riders on 900000000X phones (any 6-digit OTP signs in while SMS_PROVIDER=bypass),
//     each in a different state: approved + trained, approved but training not done, in review;
//   - gives each approved rider delivered orders today and this week (Earnings, past orders,
//     Top 10), one cash order (cash in hand / deposit), one order cancelled while they held it;
//   - makes the test riders friends with the riders you approved, plus one waiting crew request;
//   - puts a few messages in every approved rider's inbox.
//
// It REFUSES to run unless MONGODB_URI points at localhost / 127.0.0.1.
//
//   cd server
//   MONGODB_URI=mongodb://127.0.0.1:27017/yulostores node scripts/seedLocalRiders.js --approve 8791464313
//   MONGODB_URI=… node scripts/seedLocalRiders.js --approve-all          # every rider in onboarding
//   MONGODB_URI=… node scripts/seedLocalRiders.js --approve 98… --keep-training
//   MONGODB_URI=… node scripts/seedLocalRiders.js --remove               # deletes what this script made
//   MONGODB_URI=… node scripts/seedLocalRiders.js --offer [--cash]       # one live order to deliver
//
// --offer adds a single 'ready' delivery order and nothing else. The backend's 5-second sweep
// offers it to an approved rider who is online in the app, so the whole trip flow (offer →
// pickup → drop → handover) can be tried. Pickup and doorstep codes are made by the backend as
// usual; read them from the order in the local database.
//
// Re-running is safe: test riders are upserted by phone and their seeded orders and
// notifications are replaced, not duplicated.

import 'dotenv/config';
import mongoose from 'mongoose';
import DeliveryPartner from '../models/DeliveryPartner.js';
import Order from '../models/Order.js';
import Restaurant from '../models/Restaurant.js';
import PartnerNotification from '../models/PartnerNotification.js';
import CrewFriendship, { pairKeyOf } from '../models/CrewFriendship.js';
import { TRAINING_MODULES } from '../services/training.service.js';

const SEED_TAG = 'Seed customer (local test)'; // Order.customerName on every order made here
const SEED_TYPE_PREFIX = 'seed_'; // PartnerNotification.type prefix

const TEST_RIDERS = [
  { phone: '9000000001', fullName: 'Suresh Mehta', fleetType: 'standard', state: 'ready', today: 6, week: 31 },
  { phone: '9000000002', fullName: 'Vikram Singh', fleetType: 'veg', state: 'ready', today: 9, week: 44 },
  { phone: '9000000003', fullName: 'Imran Khan', fleetType: 'standard', state: 'ready', today: 4, week: 22 },
  { phone: '9000000004', fullName: 'Priya Das', fleetType: 'veg', state: 'ready', today: 2, week: 15 },
  { phone: '9000000005', fullName: 'Arjun Patel', fleetType: 'standard', state: 'ready', today: 3, week: 12 },
  { phone: '9000000006', fullName: 'Kiran Joshi', fleetType: 'standard', state: 'training', today: 0, week: 0 },
  { phone: '9000000007', fullName: 'Mohd Faiz', fleetType: 'standard', state: 'review', today: 0, week: 0 },
];

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const approvePhones = args.flatMap((a, i) => (args[i - 1] === '--approve' ? [a] : []));

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a local database (got ${uri.replace(/\/\/[^@]*@/, '//***@') || 'nothing'}).`);
  process.exit(1);
}

const now = new Date();
const minutesAgo = (m) => new Date(now.getTime() - m * 60_000);
const placeholderDoc = (type) => ({ type, url: `https://placehold.co/600x400?text=${type}`, status: 'verified', uploadedAt: now });
const DOC_TYPES = ['aadhar_card', 'driving_license', 'vehicle_rc', 'insurance_document', 'profile_photo'];

const trainingDone = () => ({
  currentModuleId: null,
  watchedSeconds: 0,
  completedModules: TRAINING_MODULES.map((m) => ({ moduleId: m.moduleId, quizScore: 9, completedAt: now })),
  lastQuizScore: 9,
  certificateStatus: 'issued',
});

const AREAS = ['Indiranagar', 'Koramangala', 'HSR Layout', 'Domlur', 'Whitefield'];

const deliveredOrder = (restaurant, partnerId, at, { cash = false, i = 0 } = {}) => {
  const km = 2 + (i % 5) * 0.8;
  const distancePay = Math.round(Math.max(0, km - 2) * 5 * 100) / 100;
  const total = 180 + (i % 4) * 70;
  return {
    restaurantId: restaurant._id,
    type: 'delivery',
    status: 'delivered',
    items: [
      { menuItemId: restaurant._id, name: 'Veg Thali', price: total - 60, quantity: 1 },
      { menuItemId: restaurant._id, name: 'Masala Chaas', price: 30, quantity: 2 },
    ],
    subtotal: total,
    grandTotal: total,
    paymentMethod: cash ? 'cash' : 'online',
    paymentStatus: 'paid',
    customerName: SEED_TAG,
    deliveredAt: at,
    createdAt: new Date(at.getTime() - 35 * 60_000),
    updatedAt: at,
    deliveryAddress: { area: AREAS[i % AREAS.length], city: 'Bengaluru', street: 'Test street', pincode: '560001', coordinates: null },
    deliveryAssignment: {
      partnerId,
      status: 'delivered',
      assignedAt: new Date(at.getTime() - 30 * 60_000),
      assignedBy: 'auto',
      pickupOtpVerifiedAt: new Date(at.getTime() - 15 * 60_000),
      countedAt: at,
      codCollected: cash ? total : null,
      earningsBreakdown: { basePay: 20, distanceKm: Number(km.toFixed(1)), distancePay, surgePay: 0, tip: i % 3 === 0 ? 10 : 0, penalty: 0, computedAt: at },
    },
  };
};

// Spread `today` deliveries over the hours since midnight IST, the rest over earlier days this week.
const deliveryTimes = (today, week) => {
  const istMidnight = new Date(now);
  istMidnight.setTime(Math.floor((now.getTime() + 5.5 * 3600e3) / 86400e3) * 86400e3 - 5.5 * 3600e3);
  const sinceMidnight = Math.max(1, (now - istMidnight) / 60_000);
  const times = [];
  for (let k = 0; k < today; k += 1) times.push(minutesAgo(Math.max(0.5, (sinceMidnight * (k + 0.5)) / Math.max(today, 1) - 1)));
  const weekDay = (new Date(now.getTime() + 5.5 * 3600e3).getUTCDay() + 6) % 7; // IST, Monday = 0
  for (let k = 0; k < Math.max(0, week - today); k += 1) {
    const daysBack = weekDay > 0 ? 1 + (k % weekDay) : 0;
    if (!daysBack) break; // Monday: nothing earlier this week
    times.push(new Date(istMidnight.getTime() - (daysBack - 1) * 86400e3 - (2 + (k % 10)) * 3600e3));
  }
  return times;
};

const remove = async () => {
  const phones = TEST_RIDERS.map((r) => r.phone);
  const riders = await DeliveryPartner.find({ phone: { $in: phones } }).select('_id').lean();
  const ids = riders.map((r) => r._id);
  const orders = await Order.deleteMany({ customerName: SEED_TAG });
  const notes = await PartnerNotification.deleteMany({ $or: [{ type: { $regex: `^${SEED_TYPE_PREFIX}` } }, { partnerId: { $in: ids } }] });
  const links = await CrewFriendship.deleteMany({ $or: [{ requester: { $in: ids } }, { addressee: { $in: ids } }] });
  const del = await DeliveryPartner.deleteMany({ _id: { $in: ids } });
  console.log(`Removed ${del.deletedCount} test riders, ${orders.deletedCount} orders, ${notes.deletedCount} notifications, ${links.deletedCount} crew links.`);
  console.log('Riders you approved stay approved.');
};

// One live delivery order ~2 km from the restaurant, ready for pickup.
const offerOne = async (restaurant) => {
  const cash = flag('--cash');
  const [lng, lat] = restaurant.location?.coordinates ?? [77.64, 12.97];
  const order = await Order.create({
    restaurantId: restaurant._id,
    type: 'delivery',
    status: 'ready',
    items: [
      { menuItemId: restaurant._id, name: 'Veg Thali', price: 220, quantity: 1 },
      { menuItemId: restaurant._id, name: 'Masala Chaas', price: 30, quantity: 2 },
    ],
    subtotal: 280,
    grandTotal: 280,
    paymentMethod: cash ? 'cash' : 'online',
    paymentStatus: cash ? 'pending' : 'paid',
    customerName: SEED_TAG,
    deliveryAddress: {
      area: 'Indiranagar',
      street: '12th Main, Test street',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560038',
      coordinates: [lng + 0.015, lat + 0.008],
      contactName: 'Test Customer',
      contactPhone: '9999999999',
    },
  });
  console.log(`Live order ${order._id} (${cash ? 'cash' : 'prepaid'}), status ready. Go online in the app; it is offered within ~5 s.`);
};

const main = async () => {
  await mongoose.connect(uri);
  console.log(`Local database: ${mongoose.connection.name}`);
  if (flag('--remove')) return remove();

  const restaurant = await Restaurant.findOne({}).sort({ createdAt: 1 }).lean();
  if (!restaurant) throw new Error('No restaurant in this database — orders need one. Create a restaurant first.');
  if (flag('--offer')) return offerOne(restaurant);

  // 1. Approve the real riders being tested.
  const approveFilter = flag('--approve-all')
    ? { verificationStatus: { $ne: 'approved' }, phone: { $nin: TEST_RIDERS.map((r) => r.phone) } }
    : { phone: { $in: approvePhones } };
  const toApprove = approvePhones.length || flag('--approve-all') ? await DeliveryPartner.find(approveFilter) : [];
  if (approvePhones.length && toApprove.length < approvePhones.length) {
    const found = new Set(toApprove.map((p) => p.phone));
    console.warn(`Not found (sign up in the app first): ${approvePhones.filter((p) => !found.has(p)).join(', ')}`);
  }
  const yours = [];
  for (const p of toApprove) {
    p.verificationStatus = 'approved';
    p.verifiedAt = now;
    p.verificationNotes = null;
    p.fullName ||= 'Test Rider';
    p.status = p.status === 'suspended' ? 'inactive' : p.status;
    const have = new Set((p.documents ?? []).map((d) => d.type));
    p.documents = [...(p.documents ?? []).map((d) => ({ ...d.toObject?.() ?? d, status: 'verified' })), ...DOC_TYPES.filter((t) => !have.has(t)).map(placeholderDoc)];
    p.vehicle = { type: '2_wheeler', model: 'Honda Activa', number: 'KA01AB1234', ...(p.vehicle?.toObject?.() ?? p.vehicle ?? {}) };
    if (!p.bankDetails?.accountNumber && !p.bankDetails?.upiId) {
      p.bankDetails = { bankName: 'HDFC Bank', accountHolderName: p.fullName, accountNumber: '50100012345678', ifscCode: 'HDFC0001234', accountType: 'savings' };
    }
    p.fleetTypeChosenAt ||= now;
    if (!flag('--keep-training')) p.training = trainingDone();
    await p.save();
    yours.push(p);
    console.log(`Approved ${p.phone} (${p.fullName})${flag('--keep-training') ? '' : ', training marked done'}.`);
  }

  // 2. Test riders.
  const seeded = [];
  for (const t of TEST_RIDERS) {
    const base = {
      fullName: t.fullName,
      fleetType: t.fleetType,
      fleetTypeChosenAt: now,
      status: t.state === 'ready' ? (t.today > 3 ? 'active' : 'inactive') : 'inactive',
      verificationStatus: t.state === 'review' ? 'under_review' : 'approved',
      verifiedAt: t.state === 'review' ? null : now,
      documents: DOC_TYPES.map((d) => ({ ...placeholderDoc(d), status: t.state === 'review' ? 'pending' : 'verified' })),
      vehicle: { type: '2_wheeler', model: 'TVS Jupiter', number: `KA05XY${t.phone.slice(-4)}` },
      bankDetails: { bankName: 'SBI', accountHolderName: t.fullName, accountNumber: `3000${t.phone}`, ifscCode: 'SBIN0001234', accountType: 'savings' },
      training: t.state === 'ready' ? trainingDone() : { currentModuleId: null, watchedSeconds: 0, completedModules: [], certificateStatus: 'pending' },
      rating: t.state === 'ready' ? 4.5 + (Number(t.phone.slice(-1)) % 5) / 10 : 0,
      totalDeliveries: t.week + 40,
      joinedOn: new Date(now.getTime() - 120 * 86400e3),
      // "online" on Crew = on duty with a fresh location. Always a full GeoJSON point: an upsert
      // would otherwise default an empty one, which the 2dsphere index rejects.
      currentLocation: { type: 'Point', coordinates: [77.64, 12.97] },
      currentLocationUpdatedAt: t.state === 'ready' && t.today > 3 ? now : minutesAgo(180),
    };
    const rider = await DeliveryPartner.findOneAndUpdate({ phone: t.phone }, { $set: base, $setOnInsert: { phone: t.phone } }, { upsert: true, new: true });
    seeded.push({ rider, t });
  }
  console.log(`Test riders: ${TEST_RIDERS.map((t) => `${t.phone} ${t.fullName} (${t.state})`).join(', ')}`);

  // 3. Orders (replaced on every run).
  await Order.deleteMany({ customerName: SEED_TAG });
  const orders = [];
  for (const { rider, t } of seeded) {
    deliveryTimes(t.today, t.week).forEach((at, i) => orders.push(deliveredOrder(restaurant, rider._id, at, { i })));
  }
  for (const p of yours) {
    const times = deliveryTimes(5, 18);
    times.forEach((at, i) => orders.push(deliveredOrder(restaurant, p._id, at, { i, cash: i === 1 })));
    // Cancelled while they held it (before pickup) → past orders shows "Cancelled".
    orders.push({
      restaurantId: restaurant._id,
      type: 'delivery',
      status: 'cancelled',
      items: [{ menuItemId: restaurant._id, name: 'Paneer Roll', price: 140, quantity: 1 }],
      subtotal: 140,
      grandTotal: 140,
      paymentMethod: 'online',
      customerName: SEED_TAG,
      cancelledAt: minutesAgo(200),
      cancellationReason: 'Customer cancelled',
      createdAt: minutesAgo(215),
      deliveryAddress: { area: 'Domlur', city: 'Bengaluru', street: 'Test street', coordinates: null },
      deliveryAssignment: {
        partnerId: null,
        status: 'unassigned',
        history: [{ partnerId: p._id, assignedAt: minutesAgo(212), assignedBy: 'auto', unassignedAt: minutesAgo(200), reason: 'order_cancelled' }],
      },
    });
  }
  await Order.insertMany(orders, { timestamps: false });
  console.log(`Orders: ${orders.length} (delivered + 1 cancelled per approved rider, 1 cash order each).`);

  // 4. Crew: your riders ↔ the first four test riders are friends; the fifth has sent a request.
  const ready = seeded.filter((s) => s.t.state === 'ready').map((s) => s.rider);
  for (const p of yours) {
    for (const [k, friend] of ready.entries()) {
      const pending = k === 4;
      await CrewFriendship.updateOne(
        { pairKey: pairKeyOf(p._id, friend._id) },
        {
          $set: { status: pending ? 'pending' : 'accepted', acceptedAt: pending ? null : now },
          $setOnInsert: { requester: friend._id, addressee: p._id, pairKey: pairKeyOf(p._id, friend._id) },
        },
        { upsert: true }
      );
    }
  }
  // Test riders are friends with each other too (so logging in as one shows a full crew).
  for (let a = 0; a < ready.length - 1; a += 1) {
    const b = a + 1;
    await CrewFriendship.updateOne(
      { pairKey: pairKeyOf(ready[a]._id, ready[b]._id) },
      { $setOnInsert: { requester: ready[a]._id, addressee: ready[b]._id, pairKey: pairKeyOf(ready[a]._id, ready[b]._id), status: 'accepted', acceptedAt: now } },
      { upsert: true }
    );
  }

  // 5. Inbox.
  const inboxFor = [...yours, ...ready];
  await PartnerNotification.deleteMany({ partnerId: { $in: inboxFor.map((p) => p._id) }, type: { $regex: `^${SEED_TYPE_PREFIX}` } });
  const msgs = [
    { category: 'account', type: 'seed_verification_approved', title: 'You’re approved!', body: 'Your documents are verified. Finish the short training and go on duty.', at: 3000, read: true },
    { category: 'payments', type: 'seed_payout_paid', title: '₹1,240 paid to your bank', body: 'Weekly payout for 23 Nov – 29 Nov · Ref UTR8812345', at: 1500, read: true },
    { category: 'orders', type: 'seed_order_cancelled', title: 'Order cancelled', body: 'This order was cancelled — no need to pick it up or deliver it.', at: 200 },
    { category: 'crew', type: 'seed_crew_request', title: 'Arjun P. wants to join your crew', body: 'Open Crew to accept or decline.', at: 90 },
    { category: 'announcements', type: 'seed_admin_message', title: 'Rain bonus tonight', body: 'Extra ₹10 on every order delivered after 8 PM today.', at: 30 },
  ];
  await PartnerNotification.insertMany(
    inboxFor.flatMap((p) =>
      msgs.map((m) => ({
        partnerId: p._id,
        category: m.category,
        type: m.type,
        title: m.title,
        body: m.body,
        data: {},
        readAt: m.read ? minutesAgo(m.at - 5) : null,
        createdAt: minutesAgo(m.at),
        updatedAt: minutesAgo(m.at),
      }))
    ),
    { timestamps: false }
  );
  console.log(`Inbox: ${msgs.length} messages for each of ${inboxFor.length} riders (3 unread).`);
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
