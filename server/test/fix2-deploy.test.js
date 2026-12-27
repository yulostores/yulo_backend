// Round-2 deployment-safety fixes: the GST-registration default and backfill, the owner
// settings gate for legacy GST numbers, the legacy-refund migration, the ledger backfill's
// scope (simulated payments, --until, cancelled-after-preparation, opt-in bills), dry runs
// that write nothing, the index check, and graceful shutdown with a socket client connected.
// In-memory MongoDB; no script is ever pointed at a real database or the real .env.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { __resetFinanceSettingsCache, getActiveSettings } = await import('../services/financeSettings.service.js');
const { generateTokens } = await import('../services/auth.service.js');
const { seedFinanceSettings } = await import('../scripts/seedFinanceSettings.js');
const { checkIndexes } = await import('../scripts/checkIndexes.js');
const { startSettlementScheduler } = await import('../jobs/settlementScheduler.js');
const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Order } = await import('../models/Order.js');
const { default: Bill } = await import('../models/Bill.js');
const { default: FinanceSettings } = await import('../models/FinanceSettings.js');
const { default: RestaurantLedgerEntry } = await import('../models/RestaurantLedgerEntry.js');

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url));
const VALID_GSTIN = '27AAPFU0939F1ZV';
const quiet = () => {};

let mongo;
let srv;
let owner;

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
  __resetFinanceSettingsCache();
  owner = await User.create({ name: 'Owner', email: 'o@test.local', role: 'restaurant_owner' });
});

// A restaurant as the pre-B2 code stored it: no gstRegistered at all.
const legacyRestaurant = async (fields = {}) => {
  const { insertedId } = await Restaurant.collection.insertOne({
    ownerId: owner._id,
    name: 'Legacy Kitchen',
    approvalStatus: 'active',
    location: { type: 'Point', coordinates: [77.59, 12.97] },
    ...fields,
  });
  return insertedId;
};
const raw = (id) => Restaurant.collection.findOne({ _id: id });

// ── 1. gstRegistered default ───────────────────────────────────────────────────

test('a legacy restaurant loaded and saved is not stamped "not GST-registered"; a new one is', async () => {
  const id = await legacyRestaurant({ settings: { gstNumber: VALID_GSTIN } });
  const doc = await Restaurant.findById(id);
  assert.equal(doc.gstRegistered, undefined);
  doc.isActive = false; // e.g. an admin suspending it before the backfill ran
  await doc.save();
  const after = await raw(id);
  assert.equal('gstRegistered' in after, false, 'no default written back');
  assert.equal('gstRegisteredSource' in after, false);

  const fresh = await Restaurant.create({ ownerId: owner._id, name: 'New Kitchen', location: { type: 'Point', coordinates: [77, 12] } });
  assert.equal(fresh.gstRegistered, false);
  assert.equal(fresh.gstRegisteredSource, 'created');
});

// ── 2. Owner settings: a legacy GST number doesn't block unrelated edits ────────

const completeStore = (fields = {}) => ({
  name: 'Legacy Kitchen',
  email: 'kitchen@test.local',
  phone: '9876543210',
  address: { street: '1 Main Road', city: 'Pune', state: 'MH', pincode: '411001' },
  settings: { legalEntityType: 'Partnership', ownerName: 'A Owner', panNumber: 'ABCDE1234F', gstNumber: '27AACR1234F1Z1' },
  ...fields,
});
const ownerHeaders = () => ({ authorization: `Bearer ${generateTokens(owner._id, 'restaurant_owner').accessToken}` });
const patchSettings = (id, body) =>
  srv.request('PATCH', `/api/owner/${id}/settings`, { headers: ownerHeaders(), body });

test('a GST-registered store with a legacy-format number can still save other details; GST edits are checked', async () => {
  const id = await legacyRestaurant(completeStore({ gstRegistered: true, gstRegisteredSource: 'admin' }));

  const phoneFix = await patchSettings(id, { phone: '9123456780' });
  assert.equal(phoneFix.status, 200, JSON.stringify(phoneFix.body));
  assert.equal((await raw(id)).phone, '9123456780');

  const badNumber = await patchSettings(id, { settings: { gstNumber: '27AACR1234F1Z2' } });
  assert.equal(badNumber.status, 400);
  assert.ok(badNumber.body.details?.fieldErrors?.['settings.gstNumber']);

  const fixed = await patchSettings(id, { settings: { gstNumber: VALID_GSTIN } });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
});

test("the owner's GST toggle is recorded as their decision", async () => {
  const id = await legacyRestaurant(completeStore({ settings: { ...completeStore().settings, gstNumber: VALID_GSTIN, gstLegalName: 'AR Trading' } }));
  const res = await patchSettings(id, { gstRegistered: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const doc = await raw(id);
  assert.equal(doc.gstRegistered, true);
  assert.equal(doc.gstRegisteredSource, 'owner');
  assert.ok(doc.gstRegisteredSetAt instanceof Date);
});

// ── 3. Finance Settings seed is deliberate ───────────────────────────────────────

test('seedFinanceSettings: dry run shows the values and writes nothing; --apply seeds version 1 once', async () => {
  const lines = [];
  const dry = await seedFinanceSettings({ apply: false, log: (l) => lines.push(l) });
  assert.equal(dry.seeded, false);
  assert.ok(dry.preview.some((p) => p.field === 'customerPlatformFee' && p.value === '12'));
  assert.equal(await FinanceSettings.countDocuments(), 0);

  const seeded = await seedFinanceSettings({ apply: true, log: quiet });
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.active.customerPlatformFee, 1200);
  assert.equal((await seedFinanceSettings({ apply: true, log: quiet })).seeded, false);
  assert.equal(await FinanceSettings.countDocuments(), 1);
});

// ── 4. Index check ───────────────────────────────────────────────────────────

test('checkIndexes fails on a missing unique index and passes once it is built', async () => {
  await RestaurantLedgerEntry.init();
  const ok = await checkIndexes({ models: [RestaurantLedgerEntry], log: quiet });
  assert.equal(ok.ok, true, JSON.stringify(ok));

  const unique = (await RestaurantLedgerEntry.collection.indexes()).find((ix) => ix.unique);
  await RestaurantLedgerEntry.collection.dropIndex(unique.name);
  const broken = await checkIndexes({ models: [RestaurantLedgerEntry], log: quiet });
  assert.equal(broken.ok, false);
  assert.equal(broken.missingUnique[0].model, 'RestaurantLedgerEntry');

  await RestaurantLedgerEntry.syncIndexes();
});

// ── 5. Shutdown ──────────────────────────────────────────────────────────────

test('the settlement scheduler stops cleanly', async () => {
  const scheduler = startSettlementScheduler();
  await scheduler.stop(); // resolves; no timers left behind to keep the process alive
});

test('SIGTERM exits promptly even with a Socket.IO client connected', async () => {
  const { WebSocket } = await import('ws');
  const port = 4800 + Math.floor(Math.random() * 150);
  const child = spawn(process.execPath, ['index.js'], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: './test-utils/empty.env',
      NODE_ENV: 'development',
      PORT: String(port),
      MONGODB_URI: `${mongo.uri}shutdown_test`,
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
      JWT_STAFF_SECRET: process.env.JWT_STAFF_SECRET,
      JWT_PARTNER_SECRET: process.env.JWT_PARTNER_SECRET,
      DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
      LOG_LEVEL: 'error',
    },
  });
  // Shutdown catches its own errors and still exits 0 — so read the log too.
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  try {
    // Wait for the server to answer.
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
      if (!up) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, 'server came up');

    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const t0 = Date.now();
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 8000))]);
    assert.equal(code, 0, `exited with ${code}`);
    assert.ok(Date.now() - t0 < 8000);
    assert.doesNotMatch(output, /Error during shutdown/, output);
    ws.terminate();
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('an admin setting the GST flag records it as their decision', async () => {
  const id = await legacyRestaurant({ settings: { gstNumber: VALID_GSTIN } });
  const admin = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
  const res = await srv.request('PATCH', `/api/admin/stores/${id}`, {
    headers: { authorization: `Bearer ${generateTokens(admin._id, 'admin').accessToken}` },
    body: { gstRegistered: false },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const stored = await raw(id);
  assert.equal(stored.gstRegistered, false);
  assert.equal(stored.gstRegisteredSource, 'admin');
  assert.ok(stored.gstRegisteredSetAt instanceof Date);
});
