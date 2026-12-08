// Rider app: notifications inbox, past-order history and Crew (friends + Top 10).
// In-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { generatePartnerTokens, generateTokens } = await import('../services/auth.service.js');
const { __resetFinanceSettingsCache } = await import('../services/financeSettings.service.js');
const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Order } = await import('../models/Order.js');
const { default: DeliveryPartner } = await import('../models/DeliveryPartner.js');
const { default: PartnerNotification } = await import('../models/PartnerNotification.js');

let mongo;
let srv;
let restaurant;
let admin;
let ravi;
let suresh;
let imran;

before(async () => {
  mongo = await startMemoryMongo();
  srv = await startTestServer({ withSocket: true });
});
after(async () => {
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  __resetFinanceSettingsCache();
  const owner = await User.create({ name: 'O', email: 'o@test.local', role: 'restaurant_owner' });
  admin = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
  restaurant = await Restaurant.create({
    ownerId: owner._id,
    name: 'Spice Route',
    address: { city: 'Bengaluru' },
    location: { type: 'Point', coordinates: [77.59, 12.97] },
  });
  const approved = { status: 'active', verificationStatus: 'approved' };
  ravi = await DeliveryPartner.create({ phone: '9111111111', fullName: 'Ravi Kumar', ...approved });
  suresh = await DeliveryPartner.create({ phone: '9222222222', fullName: 'Suresh Mehta', ...approved });
  imran = await DeliveryPartner.create({ phone: '9333333333', fullName: 'Imran Khan', ...approved });
});

const as = (rider) => ({ authorization: `Bearer ${generatePartnerTokens(rider._id).accessToken}` });
const asAdmin = () => ({ authorization: `Bearer ${generateTokens(admin._id, 'admin').accessToken}` });

const delivered = (rider, { minutesAgo = 10, cash = false } = {}) => {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  return Order.create({
    restaurantId: restaurant._id,
    type: 'delivery',
    items: [{ menuItemId: restaurant._id, name: 'Thali', price: 300, quantity: 2 }],
    subtotal: 600,
    grandTotal: 600,
    paymentMethod: cash ? 'cash' : 'online',
    paymentStatus: 'paid',
    status: 'delivered',
    deliveredAt: at,
    createdAt: at,
    deliveryAddress: { area: 'Indiranagar', city: 'Bengaluru', street: '12 Secret Lane', houseNumber: '4B' },
    customerName: 'Private Person',
    customerPhone: '9000000000',
    deliveryAssignment: {
      partnerId: rider._id,
      status: 'delivered',
      codCollected: cash ? 600 : null,
      earningsBreakdown: { basePay: 30, distanceKm: 3.2, distancePay: 16, tip: 10, computedAt: at },
    },
  });
};

// ── Inbox ───────────────────────────────────────────────────────────────────────────────────

test('inbox: admin message lands unread, rider lists and marks it read', async () => {
  let res = await srv.request('POST', '/api/admin/delivery-partners/notifications', {
    headers: asAdmin(),
    body: { title: 'Rain bonus tonight', body: 'Extra ₹10 per order after 8 PM' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.sent, 3);

  res = await srv.request('GET', '/api/partner/notifications', { headers: as(ravi) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.unreadCount, 1);
  const [n] = res.body.data.notifications;
  assert.equal(n.title, 'Rain bonus tonight');
  assert.equal(n.category, 'announcements');
  assert.equal(n.readAt, null);

  res = await srv.request('POST', '/api/partner/notifications/read', { headers: as(ravi), body: { ids: [n._id] } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.unreadCount, 0);

  res = await srv.request('GET', '/api/partner/notifications/unread-count', { headers: as(suresh) });
  assert.equal(res.body.data.unreadCount, 1, 'another rider’s read state is their own');

  // Admin can see what a rider has been told.
  res = await srv.request('GET', `/api/admin/delivery-partners/${ravi._id}/notifications`, { headers: asAdmin() });
  assert.equal(res.status, 200);
  assert.ok(res.body.data.notifications[0].readAt);
});

test('inbox: verification decision is written to the rider’s inbox', async () => {
  const fresh = await DeliveryPartner.create({ phone: '9444444444', fullName: 'New Rider', verificationStatus: 'under_review' });
  const res = await srv.request('PATCH', `/api/admin/delivery-partners/${fresh._id}/verify`, {
    headers: asAdmin(),
    body: { decision: 'request_resubmission', notes: 'Driving licence photo is blurry' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [n] = await PartnerNotification.find({ partnerId: fresh._id }).lean();
  assert.equal(n.type, 'verification_resubmission_required');
  assert.equal(n.body, 'Driving licence photo is blurry');
});

test('inbox: paging with before= returns the older page', async () => {
  for (let i = 0; i < 5; i += 1) {
    await PartnerNotification.create({
      partnerId: ravi._id, category: 'orders', type: 't', title: `n${i}`,
      createdAt: new Date(Date.now() - (5 - i) * 1000),
    });
  }
  let res = await srv.request('GET', '/api/partner/notifications?limit=3', { headers: as(ravi) });
  assert.deepEqual(res.body.data.notifications.map((n) => n.title), ['n4', 'n3', 'n2']);
  res = await srv.request('GET', `/api/partner/notifications?limit=3&before=${encodeURIComponent(res.body.data.nextCursor)}`, { headers: as(ravi) });
  assert.deepEqual(res.body.data.notifications.map((n) => n.title), ['n1', 'n0']);
  assert.equal(res.body.data.nextCursor, null);
});

// ── History ─────────────────────────────────────────────────────────────────────────────────

test('history: only my orders, newest first, with earnings and no customer details', async () => {
  await delivered(ravi, { minutesAgo: 60, cash: true });
  await delivered(ravi, { minutesAgo: 5 });
  await delivered(suresh, { minutesAgo: 1 });

  const res = await srv.request('GET', '/api/partner/orders/history', { headers: as(ravi) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { orders } = res.body.data;
  assert.equal(orders.length, 2);
  assert.equal(orders[0].payment, 'prepaid');
  assert.equal(orders[1].payment, 'cod');
  assert.equal(orders[1].codCollected, 600);
  assert.equal(orders[0].earnings.total, 56);
  assert.equal(orders[0].dropArea, 'Indiranagar, Bengaluru');
  assert.equal(orders[0].restaurant.name, 'Spice Route');
  assert.equal(orders[0].itemsCount, 2);
  const text = JSON.stringify(res.body);
  assert.ok(!text.includes('Secret Lane') && !text.includes('Private Person') && !text.includes('9000000000'));

  const one = await srv.request('GET', `/api/partner/orders/history/${orders[0].orderId}`, { headers: as(ravi) });
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.data.order.items, [{ name: 'Thali', qty: 2 }]);

  const notMine = await srv.request('GET', `/api/partner/orders/history/${orders[0].orderId}`, { headers: as(suresh) });
  assert.equal(notMine.status, 404);
});

test('history: an order cancelled while I held it shows as cancelled with no earnings', async () => {
  const order = await Order.create({
    restaurantId: restaurant._id,
    type: 'delivery',
    items: [{ menuItemId: restaurant._id, name: 'Dosa', price: 100, quantity: 1 }],
    subtotal: 100,
    status: 'cancelled',
    cancelledAt: new Date(),
    deliveryAssignment: {
      partnerId: null,
      status: 'unassigned',
      history: [{ partnerId: ravi._id, assignedAt: new Date(), unassignedAt: new Date(), reason: 'order_cancelled' }],
    },
  });
  const res = await srv.request('GET', '/api/partner/orders/history?outcome=cancelled', { headers: as(ravi) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.orders.length, 1);
  assert.equal(String(res.body.data.orders[0].orderId), String(order._id));
  assert.equal(res.body.data.orders[0].outcome, 'cancelled');
  assert.equal(res.body.data.orders[0].earnings, null);
});

// Crew counts are "today": deliveries seconds ago, so a run just after midnight still counts them.
// ── Crew ────────────────────────────────────────────────────────────────────────────────────

test('crew: request by phone, accept, see counts, cheer once a day', async () => {
  await delivered(suresh, { minutesAgo: 3/60 });
  await delivered(suresh, { minutesAgo: 2/60 });

  let res = await srv.request('GET', '/api/partner/crew/search?q=92222%2022222', { headers: as(ravi) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.rider.name, 'Suresh M.');
  assert.equal(res.body.data.rider.relation, null);
  assert.equal(res.body.data.rider.phone, undefined, 'never the phone');

  res = await srv.request('POST', '/api/partner/crew/requests', { headers: as(ravi), body: { partnerId: String(suresh._id) } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { requestId } = res.body.data;

  res = await srv.request('GET', '/api/partner/crew', { headers: as(suresh) });
  assert.equal(res.body.data.incoming.length, 1);
  assert.equal(res.body.data.incoming[0].name, 'Ravi K.');
  assert.match(res.body.data.me.code, /^Y[A-Z2-9]{6}$/);
  assert.ok(await PartnerNotification.exists({ partnerId: suresh._id, type: 'crew_request' }));

  res = await srv.request('POST', `/api/partner/crew/requests/${requestId}/accept`, { headers: as(suresh) });
  assert.equal(res.status, 200);

  res = await srv.request('GET', '/api/partner/crew', { headers: as(ravi) });
  const [friend] = res.body.data.friends;
  assert.equal(friend.name, 'Suresh M.');
  assert.equal(friend.today, 2);
  assert.equal(friend.week, 2);
  assert.equal(friend.cheeredToday, false);

  res = await srv.request('POST', `/api/partner/crew/friends/${suresh._id}/cheer`, { headers: as(ravi) });
  assert.equal(res.status, 200);
  res = await srv.request('POST', `/api/partner/crew/friends/${suresh._id}/cheer`, { headers: as(ravi) });
  assert.equal(res.status, 409);

  res = await srv.request('DELETE', `/api/partner/crew/friends/${suresh._id}`, { headers: as(ravi) });
  assert.equal(res.status, 200);
  res = await srv.request('GET', '/api/partner/crew', { headers: as(ravi) });
  assert.equal(res.body.data.friends.length, 0);
});

test('crew: request by code; a crossed request accepts instead of duplicating', async () => {
  let res = await srv.request('GET', '/api/partner/crew', { headers: as(imran) });
  const code = res.body.data.me.code;

  res = await srv.request('POST', '/api/partner/crew/requests', { headers: as(ravi), body: { code: code.toLowerCase() } });
  assert.equal(res.status, 201, JSON.stringify(res.body));

  res = await srv.request('POST', '/api/partner/crew/requests', { headers: as(imran), body: { partnerId: String(ravi._id) } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, 'accepted');
});

test('crew: a friend who hides stats shows without counts and is off the board', async () => {
  await delivered(suresh, { minutesAgo: 3/60 });
  await delivered(imran, { minutesAgo: 3/60 });
  await delivered(imran, { minutesAgo: 4/60 });
  await delivered(ravi, { minutesAgo: 5/60 });

  let res = await srv.request('POST', '/api/partner/crew/requests', { headers: as(ravi), body: { partnerId: String(imran._id) } });
  await srv.request('POST', `/api/partner/crew/requests/${res.body.data.requestId}/accept`, { headers: as(imran) });
  await srv.request('PATCH', '/api/partner/crew/settings', { headers: as(imran), body: { shareStats: false } });

  res = await srv.request('GET', '/api/partner/crew', { headers: as(ravi) });
  assert.equal(res.body.data.friends[0].today, null);
  assert.equal(res.body.data.friends[0].sharesStats, false);

  res = await srv.request('GET', '/api/partner/crew/leaderboard?period=today', { headers: as(ravi) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const names = res.body.data.rows.map((r) => r.name);
  assert.ok(!names.includes('Imran K.'));
  assert.deepEqual(res.body.data.me, { rank: 1, value: 1 }, 'ties share a rank');

  // Imran still sees himself.
  res = await srv.request('GET', '/api/partner/crew/leaderboard?period=today', { headers: as(imran) });
  assert.deepEqual(res.body.data.me, { rank: 1, value: 2 });

  // The admin board has everyone, with phones.
  res = await srv.request('GET', '/api/admin/delivery-partners/crew/leaderboard?period=week', { headers: asAdmin() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.rows[0].phone, '9333333333');
  assert.equal(res.body.data.rows.length, 3);
});

test('crew: riders not yet approved can’t use it', async () => {
  const fresh = await DeliveryPartner.create({ phone: '9555555555', verificationStatus: 'under_review' });
  const res = await srv.request('GET', '/api/partner/crew', { headers: as(fresh) });
  assert.equal(res.status, 403);
});

