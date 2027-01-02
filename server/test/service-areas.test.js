// Service areas: an admin picks H3 hexagons; once an area is live, pins outside it can be browsed
// but not ordered to. In-memory MongoDB; fake Razorpay.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { gridDisk, latLngToCell } from 'h3-js';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';
import { useFakeGatewayEnv, createFakeRazorpay, NEARBY_DROP } from '../test-utils/paymentFixtures.mjs';

useFakeGatewayEnv();

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { __setRazorpayForTests } = await import('../services/razorpayClient.js');
const { __resetFinanceSettingsCache } = await import('../services/financeSettings.service.js');
const { generateTokens } = await import('../services/auth.service.js');
const { default: User } = await import('../models/User.js');
const { default: AdminRole } = await import('../models/AdminRole.js');
const { default: AdminActivityLog } = await import('../models/AdminActivityLog.js');
const { ADMIN_SECTION_KEYS } = await import('../config/adminSections.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Category } = await import('../models/Category.js');
const { default: MenuItem } = await import('../models/MenuItem.js');
const { default: Cart } = await import('../models/Cart.js');
const { default: Order } = await import('../models/Order.js');

const A = '/api/admin/service-areas';
const RESTAURANT_AT = [77.59, 12.97];
const [LNG, LAT] = NEARBY_DROP;
const HOME = latLngToCell(LAT, LNG, 9);
const ELSEWHERE = latLngToCell(LAT + 0.05, LNG, 9);

let mongo;
let srv;
let admin;
let customer;
let restaurant;
let dish;
before(async () => {
  mongo = await startMemoryMongo();
  srv = await startTestServer({ withSocket: true });
});
after(async () => {
  __setRazorpayForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  __resetFinanceSettingsCache();
  __setRazorpayForTests(createFakeRazorpay());
  await Restaurant.syncIndexes();
  admin = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
  const owner = await User.create({ name: 'Owner', email: 'o@test.local', role: 'restaurant_owner' });
  restaurant = await Restaurant.create({
    ownerId: owner._id,
    name: 'Spice Route',
    location: { type: 'Point', coordinates: RESTAURANT_AT },
    isActive: true,
    approvalStatus: 'active',
  });
  const category = await Category.create({ restaurantId: restaurant._id, name: 'Mains' });
  dish = await MenuItem.create({ restaurantId: restaurant._id, categoryId: category._id, name: 'Thali', foodType: 'veg', sellingPrice: 300 });
  customer = await User.create({
    name: 'Asha',
    phone: '9876543210',
    role: 'customer',
    savedAddresses: [
      { street: '1 Test Road', city: 'Bengaluru', pincode: '560001', location: { type: 'Point', coordinates: NEARBY_DROP }, locationSource: 'map_pin', isDefault: true },
    ],
  });
  await Cart.create({
    userId: customer._id,
    restaurantId: restaurant._id,
    items: [{ menuItemId: dish._id, name: 'Thali', unitPrice: 300, mrpUnitPrice: 300, qty: 1, foodType: 'veg' }],
  });
});

const as = (user, role) => ({ authorization: `Bearer ${generateTokens(user._id, role).accessToken}` });
const asAdmin = (method, path = '', body) => srv.request(method, `${A}${path}`, { headers: as(admin, 'admin'), body });
const asCustomer = (method, path, body) => srv.request(method, path, { headers: as(customer, 'customer'), body });
const addArea = async (body) => {
  const res = await asAdmin('POST', '', body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.area;
};

const view = async () => {
  const geo = (await asCustomer('GET', `/api/geo/serviceability?at=${LNG},${LAT}`)).body.data;
  const listed = (await asCustomer('GET', `/api/restaurants?lat=${LAT}&lng=${LNG}&vegOnly=false&minRating=0`)).body.data.restaurants;
  const cart = (await asCustomer('GET', '/api/cart')).body.data.bill;
  return {
    serviceable: geo.serviceable,
    browsable: geo.browsableCount,
    nearestKm: geo.nearestKm,
    comingSoon: geo.comingSoonArea,
    listed: listed.map((r) => r.deliversToPin),
    issue: cart.deliveryIssue,
  };
};
const OPEN = { serviceable: true, browsable: 1, nearestKm: 1.1, comingSoon: null, listed: [true], issue: null };
const CLOSED = { serviceable: false, browsable: 1, nearestKm: null, comingSoon: null, listed: [false], issue: 'OUT_OF_SERVICE_AREA' };

test('nothing is restricted until an area is live', async () => {
  assert.deepEqual(await view(), OPEN);
  await addArea({ name: 'Draft', cells: [ELSEWHERE] });
  await addArea({ name: 'Soon', status: 'coming_soon', cells: [HOME] });
  assert.deepEqual(await view(), OPEN);
});

test('a live area serves its own hexagons only; the rest can browse, not order', async () => {
  const area = await addArea({ name: 'Town', status: 'live', cells: [ELSEWHERE] });
  assert.deepEqual(await view(), CLOSED);

  const summary = (await asCustomer('GET', '/api/checkout/summary')).body.data;
  assert.equal(summary.deliveryIssue, 'OUT_OF_SERVICE_AREA');
  assert.ok(summary.deliveryIssueMessage);
  const refused = await asCustomer('POST', '/api/orders/checkout', { paymentMethod: 'online' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'OUT_OF_SERVICE_AREA');
  const raw = await asCustomer('POST', '/api/orders', {
    restaurantId: String(restaurant._id),
    type: 'delivery',
    items: [{ menuItemId: String(dish._id), quantity: 1 }],
    paymentMethod: 'online',
    deliveryAddress: { street: '1 Test Road', city: 'Bengaluru', pincode: '560001', coordinates: NEARBY_DROP },
  });
  assert.equal(raw.body.code, 'OUT_OF_SERVICE_AREA', JSON.stringify(raw.body));
  assert.equal(await Order.countDocuments(), 0);

  await asAdmin('PATCH', `/${area._id}`, { cells: [ELSEWHERE, HOME] });
  assert.deepEqual(await view(), OPEN);
  const placed = await asCustomer('POST', '/api/orders/checkout', { paymentMethod: 'online' });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
});

test('a coming-soon area is named to customers; live wins where the two overlap', async () => {
  const town = await addArea({ name: 'Town', status: 'live', cells: [ELSEWHERE] });
  await addArea({ name: 'Matwari', status: 'coming_soon', cells: [HOME] });
  assert.deepEqual(await view(), { ...CLOSED, comingSoon: 'Matwari' });
  await asAdmin('PATCH', `/${town._id}`, { cells: [HOME] });
  assert.deepEqual(await view(), OPEN);
});

test('an area still cannot stretch the 25 km radius', async () => {
  const far = [77.9, 12.97];
  await addArea({ name: 'Far', status: 'live', cells: [latLngToCell(far[1], far[0], 9)] });
  await User.updateOne({ _id: customer._id }, { $set: { 'savedAddresses.0.location.coordinates': far } });
  assert.equal((await asCustomer('GET', '/api/cart')).body.data.bill.deliveryIssue, 'OUT_OF_DELIVERY_RANGE');
});

test('admin: list, edit, remove, duplicates dropped, changes logged, a large area fits', async () => {
  const area = await addArea({ name: ' Town ', cells: [HOME, HOME] });
  assert.equal(area.name, 'Town');
  assert.equal(area.status, 'draft');
  assert.deepEqual(area.cells, [HOME]);

  const big = gridDisk(HOME, 80); // 19,441 cells
  const grown = await asAdmin('PATCH', `/${area._id}`, { status: 'live', cells: big });
  assert.equal(grown.status, 200, JSON.stringify(grown.body).slice(0, 300));
  const list = (await asAdmin('GET')).body.data;
  assert.equal(list.resolution, 9);
  assert.equal(list.areas[0].cells.length, big.length);

  assert.equal((await asAdmin('DELETE', `/${area._id}`)).status, 200);
  assert.equal((await asAdmin('DELETE', `/${area._id}`)).status, 404);
  assert.deepEqual(await AdminActivityLog.distinct('action'), ['SERVICE_AREA_ADDED', 'SERVICE_AREA_REMOVED', 'SERVICE_AREA_UPDATED']);
});

test('admin: bad input is refused, and an area with no hexagons cannot be published', async () => {
  const code = async (...args) => (await asAdmin(...args)).body.code;
  assert.equal(await code('POST', '', { name: 'X', cells: ['nonsense'] }), 'INVALID_CELLS');
  assert.equal(await code('POST', '', { name: 'X', cells: [latLngToCell(LAT, LNG, 8)] }), 'INVALID_CELLS');
  assert.equal(await code('POST', '', { name: 'X', status: 'live' }), 'AREA_EMPTY');
  assert.equal(await code('POST', '', { name: ' ' }), 'VALIDATION_ERROR');
  assert.equal(await code('PATCH', '/nope', { name: 'X' }), 'VALIDATION_ERROR');

  const area = await addArea({ name: 'Town', status: 'live', cells: [HOME] });
  assert.equal(await code('PATCH', `/${area._id}`, { cells: [] }), 'AREA_EMPTY');
  assert.equal(await code('PATCH', `/${area._id}`, {}), 'VALIDATION_ERROR');
});

test('only the super admin can reach it', async () => {
  const role = await AdminRole.create({ name: 'Everything', sections: ADMIN_SECTION_KEYS });
  const member = await User.create({ name: 'Member', email: 'm@test.local', role: 'admin_member', adminRoleId: role._id });
  assert.equal((await srv.get(A, as(member, 'admin_member'))).status, 403);
  assert.equal((await asCustomer('GET', A)).status, 403);
  assert.equal((await srv.get(A)).status, 401);
});
