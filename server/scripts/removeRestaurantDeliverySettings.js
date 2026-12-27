// One-off: deletes every restaurant's own delivery settings (`delivery.radiusKm`,
// `delivery.baseCharge`, `delivery.freeThreshold`, `delivery.estimatedMinutes`).
//
//   node scripts/removeRestaurantDeliverySettings.js                          # dry run
//   node scripts/removeRestaurantDeliverySettings.js --apply --confirm <dbName>
//
// The Store Settings "Delivery logistics" card and the code that used these were removed:
// every restaurant now delivers up to the platform radius (config/delivery.config.js), the
// customer always pays the per-km delivery fee, and ETAs use the default prep time. The code
// no longer reads the old values, so leaving them changes nothing — this just clears them out.
// The dry run lists the restaurants that had values, so you can tell any whose "free delivery
// above ₹X" or radius is going away. Past orders are not touched.

import 'dotenv/config';
import mongoose from 'mongoose';
import { recordMigrationRun } from './_migrationLog.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const confirmIndex = args.indexOf('--confirm');
const confirmName = confirmIndex !== -1 ? args[confirmIndex + 1] : null;

await mongoose.connect(process.env.MONGODB_URI);
const dbName = mongoose.connection.db.databaseName;
console.log(`connected to "${dbName}" on ${mongoose.connection.host}`);
if (apply && confirmName !== dbName) {
  console.error(`\nStopped: pass --confirm ${dbName} together with --apply.`);
  await mongoose.disconnect();
  process.exit(1);
}
console.log(apply ? 'APPLY mode\n' : 'dry run — nothing is changed (pass --apply --confirm <dbName>)\n');

// The raw collection: the Restaurant model no longer has a `delivery` field.
const restaurants = mongoose.connection.db.collection('restaurants');
const filter = { delivery: { $exists: true } };
const rows = await restaurants.find(filter).project({ name: 1, delivery: 1 }).toArray();

const set = (v) => v !== undefined && v !== null && !(typeof v === 'number' && v === 0);
const counts = { radiusKm: 0, baseCharge: 0, freeThreshold: 0, estimatedMinutes: 0 };
console.log(`Restaurants with a stored delivery object: ${rows.length}`);
for (const r of rows) {
  const d = r.delivery ?? {};
  const shown = Object.keys(counts).filter((k) => set(d[k]));
  for (const k of shown) counts[k] += 1;
  if (shown.length) console.log(`  ${r._id}  ${r.name}  ${shown.map((k) => `${k}=${d[k]}`).join('  ')}`);
}
console.log(`\nWith a value set: radius ${counts.radiusKm}, base charge ${counts.baseCharge}, free delivery above ${counts.freeThreshold}, estimated time ${counts.estimatedMinutes}`);

if (!apply) {
  console.log('\nDry run done. Nothing was changed.');
  await mongoose.disconnect();
  process.exit(0);
}

const { modifiedCount } = await restaurants.updateMany(filter, { $unset: { delivery: '' } });
console.log(`\nCleared the delivery settings of ${modifiedCount} restaurant(s).`);
await recordMigrationRun('removeRestaurantDeliverySettings', { cleared: modifiedCount, ...counts });
await mongoose.disconnect();
