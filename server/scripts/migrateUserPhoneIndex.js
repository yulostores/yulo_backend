// One-off: lets one mobile number hold a customer account AND a restaurant owner account.
//
//   node scripts/migrateUserPhoneIndex.js                          # dry run: shows the indexes
//   node scripts/migrateUserPhoneIndex.js --apply --confirm <dbName>
//
// models/User.js used to make `phone` unique across ALL users (index `phone_1`), so a customer's
// number could not be used to sign up as a restaurant owner. It is now unique per role (index
// `phone_1_role_1`). Mongoose builds missing indexes on startup but never drops old ones, so on an
// existing database the old `phone_1` keeps blocking until this script removes it.
//
// Order: build `phone_1_role_1` first, then drop `phone_1` — the number stays protected by a
// unique index throughout. Safe to run more than once. Run it after deploying the code.

import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';
import { recordMigrationRun } from './_migrationLog.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const confirmIndex = args.indexOf('--confirm');
const confirmName = confirmIndex !== -1 ? args[confirmIndex + 1] : null;

const NEW_NAME = 'phone_1_role_1';
const NEW_OPTIONS = { unique: true, name: NEW_NAME, partialFilterExpression: { phone: { $type: 'string' } } };

await mongoose.connect(process.env.MONGODB_URI);
const dbName = mongoose.connection.db.databaseName;
console.log(`connected to "${dbName}" on ${mongoose.connection.host}`);
if (apply && confirmName !== dbName) {
  console.error(`\nStopped: pass --confirm ${dbName} together with --apply.`);
  await mongoose.disconnect();
  process.exit(1);
}
console.log(apply ? 'APPLY mode\n' : 'dry run — nothing is changed (pass --apply --confirm <dbName>)\n');

const describe = (i) => `${i.name}  key ${JSON.stringify(i.key)}${i.unique ? '  unique' : ''}${i.sparse ? '  sparse' : ''}${i.partialFilterExpression ? `  partial ${JSON.stringify(i.partialFilterExpression)}` : ''}`;
const phoneIndexes = async () => (await User.collection.indexes()).filter((i) => 'phone' in i.key);

const before = await phoneIndexes();
console.log('Phone indexes on users now:');
for (const i of before) console.log(`  ${describe(i)}`);
if (!before.length) console.log('  (none)');

const oldIndex = before.find((i) => i.name === 'phone_1');
const hasNew = before.some((i) => i.name === NEW_NAME);
console.log(`\n${hasNew ? '✓' : '→'} ${NEW_NAME} (unique per role) ${hasNew ? 'exists' : 'will be created'}`);
console.log(`${oldIndex ? '→ phone_1 (unique across all users) will be dropped' : '✓ phone_1 is already gone'}`);

if (!apply) {
  console.log('\nDry run done. Nothing was changed.');
  await mongoose.disconnect();
  process.exit(0);
}

if (!hasNew) await User.collection.createIndex({ phone: 1, role: 1 }, NEW_OPTIONS);
if (oldIndex) await User.collection.dropIndex('phone_1');

console.log('\nPhone indexes on users after:');
for (const i of await phoneIndexes()) console.log(`  ${describe(i)}`);
await recordMigrationRun('migrateUserPhoneIndex', { created: !hasNew, droppedPhone1: Boolean(oldIndex) });
await mongoose.disconnect();
