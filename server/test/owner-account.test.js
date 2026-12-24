// Store Settings → Plan & billing and Account: the plan name, and "Request closure" opening one
// support ticket (never closing anything). In-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: SupportTicket } = await import('../models/SupportTicket.js');
const { generateTokens } = await import('../services/auth.service.js');

let mongo;
let srv;
let owner;
let other;
let restaurant;

before(async () => {
  mongo = await startMemoryMongo();
  srv = await startTestServer();
});
after(async () => {
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  owner = await User.create({ name: 'Owner', email: 'o@test.local', role: 'restaurant_owner' });
  other = await User.create({ name: 'Other', email: 'x@test.local', role: 'restaurant_owner' });
  restaurant = await Restaurant.create({
    ownerId: owner._id,
    name: 'Annapurna Kitchen',
    location: { type: 'Point', coordinates: [77.59, 12.97] },
    approvalStatus: 'active',
    plan: 'premium',
  });
});

const auth = (u) => ({ authorization: `Bearer ${generateTokens(u._id, 'restaurant_owner').accessToken}` });
const base = () => `/api/owner/${restaurant._id}/settings/account`;

test('account: the plan name and no closure request yet', async () => {
  const res = await srv.get(base(), auth(owner));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { plan: 'premium', closureRequest: null });
});

test('closure request: one high-priority owner ticket; asking again returns the same one', async () => {
  const first = await srv.request('POST', `${base()}/closure-request`, { body: { reason: 'Moving city' }, headers: auth(owner) });
  assert.equal(first.status, 201);
  assert.equal(first.body.data.alreadyRequested, false);

  const again = await srv.request('POST', `${base()}/closure-request`, { body: {}, headers: auth(owner) });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.alreadyRequested, true);
  assert.equal(String(again.body.data.closureRequest.ticketId), String(first.body.data.closureRequest.ticketId));

  const tickets = await SupportTicket.find({ restaurantId: restaurant._id }).lean();
  assert.equal(tickets.length, 1);
  assert.deepEqual(
    { by: tickets[0].raisedByType, cat: tickets[0].category, pr: tickets[0].priority, kind: tickets[0].kind },
    { by: 'owner', cat: 'account', pr: 'high', kind: 'general' }
  );
  assert.match(tickets[0].description, /Moving city/);
  assert.equal((await Restaurant.findById(restaurant._id).lean()).approvalStatus, 'active', 'nothing is closed');

  const view = await srv.get(base(), auth(owner));
  assert.equal(String(view.body.data.closureRequest.ticketId), String(tickets[0]._id));

  // Once support resolves it, a new request opens a new ticket.
  await SupportTicket.updateOne({ _id: tickets[0]._id }, { status: 'resolved' });
  assert.equal((await srv.request('POST', `${base()}/closure-request`, { body: {}, headers: auth(owner) })).status, 201);
});

test("another owner can't read or request closure for this restaurant; bad bodies are 400", async () => {
  assert.notEqual((await srv.get(base(), auth(other))).status, 200);
  assert.notEqual((await srv.request('POST', `${base()}/closure-request`, { body: {}, headers: auth(other) })).status, 201);
  assert.equal(await SupportTicket.countDocuments(), 0);
  assert.equal((await srv.request('POST', `${base()}/closure-request`, { body: { reason: 'x'.repeat(1001) }, headers: auth(owner) })).status, 400);
  assert.equal((await srv.request('POST', `${base()}/closure-request`, { body: { close: true }, headers: auth(owner) })).status, 400);
});
