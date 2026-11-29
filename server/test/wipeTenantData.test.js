// scripts/wipeTenantData.js against a throwaway in-memory database: it empties restaurants,
// customers and sellers but keeps the careers portal's applications (job and seller) — with the
// refunds owed to applicants, their form-fee invoices and the YJ- / YB- / invoice counters — plus
// the admins.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const run = promisify(execFile);

const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: JobApplication } = await import('../models/JobApplication.js');
const { default: PartnerApplication } = await import('../models/PartnerApplication.js');
const { default: StrayPayment } = await import('../models/StrayPayment.js');
const { default: Counter } = await import('../models/Counter.js');
const { default: Invoice } = await import('../models/Invoice.js');

let mongo;
before(async () => {
  mongo = await startMemoryMongo();
});
after(async () => {
  await mongo?.stop();
});

const wipe = (...args) =>
  run(process.execPath, ['scripts/wipeTenantData.js', ...args], {
    env: { ...process.env, MONGODB_URI: `${mongo.uri.replace(/\/$/, '')}/yulo_test` },
  });

const raw = (Model, docs) => Model.collection.insertMany(docs);

test('wipes everything but the applications, their refunds and their counters', async () => {
  await raw(User, [
    { name: 'Root', email: 'root@test.local', role: 'admin' },
    { name: 'Customer', phone: '9000000001', role: 'customer' },
  ]);
  await raw(Restaurant, [{ name: 'Spice Garden' }]);
  const jobs = await raw(JobApplication, [
    { fullName: 'Asha', phone: '9000000002', applicationNumber: 'YJ-000001', payment: { status: 'paid', amountPaise: 10000 } },
    { fullName: 'Ravi', phone: '9000000003', payment: { status: 'pending', amountPaise: 10000 } },
  ]);
  const sellerApps = await raw(PartnerApplication, [{ businessName: 'Glow Salon', payment: { status: 'paid', amountPaise: 10000 } }]);
  await raw(StrayPayment, [
    { kind: 'job_application_duplicate_payment', razorpayPaymentId: 'pay_job', jobApplicationId: jobs.insertedIds[0] },
    { kind: 'duplicate_payment', razorpayPaymentId: 'pay_order', jobApplicationId: null },
    { kind: 'partner_application_duplicate_payment', razorpayPaymentId: 'pay_biz', partnerApplicationId: sellerApps.insertedIds[0] },
    { kind: 'refused_payment', razorpayPaymentId: 'pay_old' }, // written before the fields existed
  ]);
  await raw(Invoice, [
    { invoiceNumber: 'YS/2627/00001', source: { kind: 'job_application', id: jobs.insertedIds[0] } },
    { invoiceNumber: 'YS/2627/00002', source: { kind: 'partner_application', id: sellerApps.insertedIds[0] } },
    { invoiceNumber: 'YS/2627/00003', source: { kind: 'seller_plan', id: new mongoose.Types.ObjectId() } },
    { invoiceNumber: 'YS/2627/00004', source: { kind: 'manual', id: null } },
  ]);
  await Counter.collection.insertMany([
    { _id: 'job_application', seq: 1 },
    { _id: 'partner_application', seq: 1 },
    { _id: 'seller_bill', seq: 7 },
    { _id: 'invoice:2627', seq: 4 },
  ]);

  // A dry run changes nothing and says what it keeps.
  const dry = await wipe();
  assert.match(dry.stdout, /dry run/);
  assert.match(dry.stdout, /Job applications: keeping 2 \(1 paid\)/);
  assert.match(dry.stdout, /Seller applications: keeping 1 \(1 paid\)/);
  assert.match(dry.stdout, /Stray payments owed to applicants: keeping 2/);
  assert.match(dry.stdout, /Applicants' form-fee invoices: keeping 2/);
  assert.equal(await Restaurant.collection.countDocuments(), 1);

  // The wrong database name is refused.
  await assert.rejects(wipe('--apply', '--confirm', 'some_other_db'));
  assert.equal(await Restaurant.collection.countDocuments(), 1);

  await wipe('--apply', '--confirm', 'yulo_test', '--reset-counters');

  assert.equal(await Restaurant.collection.countDocuments(), 0);
  assert.equal(await PartnerApplication.collection.countDocuments(), 1, 'seller applications stay');
  assert.deepEqual((await User.collection.find().toArray()).map((u) => u.role), ['admin']);
  assert.equal(await JobApplication.collection.countDocuments(), 2, 'every job application stays, paid or not');
  assert.deepEqual((await StrayPayment.collection.find().toArray()).map((s) => s.razorpayPaymentId).sort(), ['pay_biz', 'pay_job']);
  assert.deepEqual((await Invoice.collection.find().toArray()).map((i) => i.invoiceNumber).sort(), ['YS/2627/00001', 'YS/2627/00002'], "only the applicants' invoices stay");
  // Invoice numbers never restart: a GST invoice number may not repeat within a year.
  assert.deepEqual((await Counter.collection.find().toArray()).map((c) => c._id).sort(), ['invoice:2627', 'job_application', 'partner_application']);
  await mongoose.connection.db.collection('migrations_applied').deleteMany({});
});
