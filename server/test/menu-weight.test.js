// Dishes sold by weight (sweets: 1 kg, 500 g, …) priced from the 1 kg price. In-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Category } = await import('../models/Category.js');
const { default: MenuItem } = await import('../models/MenuItem.js');
const { default: OptionGroup } = await import('../models/OptionGroup.js');
const { default: Table } = await import('../models/Table.js');
const { generateTokens } = await import('../services/auth.service.js');
const { placeGuestOrder } = await import('../services/guestOrder.service.js');
const { portionFromSelections } = await import('../services/portion.service.js');

let mongo;
let srv;
let owner;
let restaurant;
let category;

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
  owner = await User.create({ name: 'Owner', email: 'o@test.local', phone: '9876511111', role: 'restaurant_owner' });
  restaurant = await Restaurant.create({
    ownerId: owner._id,
    name: 'Dhaba',
    location: { type: 'Point', coordinates: [73.84, 18.52] },
    approvalStatus: 'active',
    isActive: true,
  });
  category = await Category.create({ restaurantId: restaurant._id, name: 'Mains' });
});

const auth = () => ({ authorization: `Bearer ${generateTokens(owner._id, 'restaurant_owner').accessToken}` });
const itemForm = (fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ name: 'Kaju Katli', categoryId: String(category._id), foodType: 'veg', sellingPrice: '850', ...fields })) {
    form.append(k, v);
  }
  return form;
};
const createItem = async (fields) => {
  const res = await fetch(`${srv.base}/api/owner/${restaurant._id}/menu-items`, { method: 'POST', headers: auth(), body: itemForm(fields) });
  return { status: res.status, body: await res.json() };
};

const edit = (id, fields) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return fetch(`${srv.base}/api/owner/${restaurant._id}/menu-items/${id}`, { method: 'PATCH', headers: auth(), body: form })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
};
const weightGroup = (id) => OptionGroup.findOne({ menuItemId: id, systemKey: 'weight' }).lean();

test('weights: saved in the owner order, mirrored as a "Weight" option group priced from the 1 kg price', async () => {
  const created = await createItem({ weightOptions: '1000,500,250,100' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data.item._id;
  assert.deepEqual(created.body.data.item.weightOptions, [1000, 500, 250, 100]);

  let group = await weightGroup(id);
  assert.equal(group.title, 'Weight');
  assert.equal(group.required, true);
  assert.deepEqual(group.options.map((o) => [o.name, o.grams, o.priceDeltaMinor, o.isDefaultSelected]), [
    ['1 kg', 1000, 0, true],
    ['500 g', 500, -425, false],
    ['250 g', 250, -637, false], // ₹212.50 → ₹213
    ['100 g', 100, -765, false],
  ]);
  const ids = Object.fromEntries(group.options.map((o) => [o.grams, String(o._id)]));

  // New 1 kg price and a weight added: kept weights keep their option ids (open carts stay valid).
  assert.equal((await edit(id, { sellingPrice: '900', weightOptions: JSON.stringify([1000, 500, 200]) })).status, 200);
  group = await weightGroup(id);
  assert.deepEqual(group.options.map((o) => [o.name, o.priceDeltaMinor]), [['1 kg', 0], ['500 g', -450], ['200 g', -720]]);
  assert.equal(String(group.options[0]._id), ids[1000]);
  assert.equal(String(group.options[1]._id), ids[500]);

  // A discounted 1 kg price prices every weight.
  assert.equal((await edit(id, { discountedPrice: '800' })).status, 200);
  group = await weightGroup(id);
  assert.deepEqual(group.options.map((o) => o.priceDeltaMinor), [0, -400, -640]);

  // The customer-app cart: the picked option becomes the line's weight.
  const pick = (grams) => [{ groupId: group._id, optionId: group.options.find((o) => o.grams === grams)._id }];
  assert.equal(portionFromSelections([group], pick(500)), '500g');

  assert.equal((await edit(id, { weightOptions: '' })).status, 200);
  assert.equal(await OptionGroup.countDocuments({ menuItemId: id }), 0);
});

test('weights: bad lists are refused, and a dish is sold by weight or by half plate, not both', async () => {
  const cases = [
    [{ weightOptions: '500,500' }, /500 g is listed twice/],
    [{ weightOptions: '5' }, /between 10 g and 50 kg/],
    [{ weightOptions: '60000' }, /between 10 g and 50 kg/],
    [{ weightOptions: '250.5' }, /whole grams/],
    [{ weightOptions: '100,200,300,400,500,600,700,800,900' }, /at most 8/],
    [{ weightOptions: '1000,500', halfPlatePrice: '400' }, /cannot also have a half plate/],
  ];
  for (const [fields, msg] of cases) {
    const res = await createItem(fields);
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(res.body.message, msg);
  }
  const half = await createItem({ name: 'Rabdi', halfPlatePrice: '400' });
  assert.equal((await edit(half.body.data.item._id, { weightOptions: '500' })).status, 400);
  // Switching over in one save (half price cleared) is fine, and the plate-size group goes.
  const switched = await edit(half.body.data.item._id, { weightOptions: '500', halfPlatePrice: '' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const groups = await OptionGroup.find({ menuItemId: half.body.data.item._id }).lean();
  assert.deepEqual(groups.map((g) => g.systemKey), ['weight']);
});

test('table order: each weight priced and named; no weight = the first listed; unlisted weights refused', async () => {
  const sweet = await MenuItem.create({ restaurantId: restaurant._id, categoryId: category._id, name: 'Kaju Katli', foodType: 'veg', sellingPrice: 850, weightOptions: [1000, 500, 250, 100] });
  const roti = await MenuItem.create({ restaurantId: restaurant._id, categoryId: category._id, name: 'Roti', foodType: 'veg', sellingPrice: 20 });
  const table = await Table.create({ restaurantId: restaurant._id, identifier: 'T1' });
  const { order } = await placeGuestOrder({
    restaurantId: restaurant._id,
    tableId: table._id,
    items: [
      { menuItemId: String(sweet._id), quantity: 2, portion: '250g' },
      { menuItemId: String(sweet._id), quantity: 1, portion: '1000g' },
      { menuItemId: String(sweet._id), quantity: 1 },
    ],
  });
  assert.deepEqual(order.items.map((i) => [i.name, i.price, i.quantity, i.portion]), [
    ['Kaju Katli (250 g)', 213, 2, '250g'],
    ['Kaju Katli (1 kg)', 850, 1, '1000g'],
    ['Kaju Katli (1 kg)', 850, 1, '1000g'],
  ]);

  const place = (items) => placeGuestOrder({ restaurantId: restaurant._id, tableId: table._id, items });
  await assert.rejects(place([{ menuItemId: String(sweet._id), quantity: 1, portion: '750g' }]), /weights "Kaju Katli" is sold in/);
  await assert.rejects(place([{ menuItemId: String(sweet._id), quantity: 1, portion: 'half' }]), /weights "Kaju Katli" is sold in/);
  await assert.rejects(place([{ menuItemId: String(roti._id), quantity: 1, portion: '500g' }]), /not sold by weight/);
});
