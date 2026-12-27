// One-off: removes every RESTAURANT OWNER account on one mobile number, with its restaurants.
//
//   node scripts/removeRestaurantOwner.js --phone 7454953559                              # dry run
//   node scripts/removeRestaurantOwner.js --phone 7454953559 --apply --confirm <dbName>   # really do it
//   ... --include-orders              # also delete the restaurants' orders and money records
//   ... --include-contact-phone       # also remove owners of restaurants whose CONTACT number is this one
//
// Matched: owner accounts (role "restaurant_owner") whose login number is the number, in any
// stored form (7454953559, +917454953559, 917454953559). With --include-contact-phone, also the
// owners of restaurants that list the number as their contact phone. The dry run lists both.
//
// DELETED for each owner: the account and its devices, and every restaurant it owns with its
// menu (categories, sub-categories, items, option groups), tables, table sessions, waiter
// requests, staff, discounts, loyalty program and milestones, carts, guest sessions, activity
// events, reviews, support tickets and per-restaurant counters.
// MONEY RECORDS (orders, bills, ledger entries, settlements, restaurant payments, stray
// payments): if a restaurant has any, the script stops unless --include-orders is passed, and
// then deletes them too. Tax invoices Yulo issued to the restaurant are never deleted — their
// numbers are a gapless GST series — they are listed and kept.
// NOT matched: a customer, staff or other account on the same number. The dry run reports it,
// because a number held by another account can't be used for a new owner signup.
//
// Safety: a dry run writes nothing. --apply only runs when --confirm names the exact database
// it is connected to.

import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';
import UserDevice from '../models/UserDevice.js';
import Restaurant from '../models/Restaurant.js';
import Category from '../models/Category.js';
import SubCategory from '../models/SubCategory.js';
import MenuItem from '../models/MenuItem.js';
import OptionGroup from '../models/OptionGroup.js';
import Table from '../models/Table.js';
import TableSession from '../models/TableSession.js';
import Request from '../models/Request.js';
import StaffMember from '../models/StaffMember.js';
import Discount from '../models/Discount.js';
import LoyaltyProgram from '../models/LoyaltyProgram.js';
import LoyaltyMilestone from '../models/LoyaltyMilestone.js';
import Cart from '../models/Cart.js';
import CustomerSession from '../models/CustomerSession.js';
import ActivityEvent from '../models/ActivityEvent.js';
import Review from '../models/Review.js';
import SupportTicket from '../models/SupportTicket.js';
import Counter from '../models/Counter.js';
import Order from '../models/Order.js';
import Bill from '../models/Bill.js';
import RestaurantLedgerEntry from '../models/RestaurantLedgerEntry.js';
import RestaurantSettlement from '../models/RestaurantSettlement.js';
import RestaurantPayment from '../models/RestaurantPayment.js';
import StrayPayment from '../models/StrayPayment.js';
import Invoice from '../models/Invoice.js';
import { recordMigrationRun } from './_migrationLog.js';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : null;
};
const apply = args.includes('--apply');
const confirmName = arg('--confirm');
const includeOrders = args.includes('--include-orders');
const includeContact = args.includes('--include-contact-phone');
const phone = String(arg('--phone') ?? '').replace(/\D/g, '').slice(-10);

const stop = async (msg) => {
  console.error(`\nStopped: ${msg}`);
  await mongoose.disconnect();
  process.exit(1);
};

if (phone.length !== 10) {
  console.error('Pass --phone with a 10-digit mobile number');
  process.exit(1);
}

await mongoose.connect(process.env.MONGODB_URI);
const dbName = mongoose.connection.db.databaseName;
console.log(`connected to "${dbName}" on ${mongoose.connection.host}`);
if (apply && confirmName !== dbName) await stop(`pass --confirm ${dbName} together with --apply.`);
console.log(apply ? 'APPLY mode\n' : 'dry run — nothing is changed (pass --apply --confirm <dbName>)\n');

const forms = [phone, `+91${phone}`, `91${phone}`, `0${phone}`, `+91 ${phone}`];
const onNumber = await User.find({ phone: { $in: forms } }).lean();
const contactRestaurants = await Restaurant.find({ phone: { $in: forms } }).select('_id name ownerId').lean();

console.log(`Accounts with login number ${phone}: ${onNumber.length}`);
for (const u of onNumber) console.log(`  ${u._id}  role: ${u.role}  name: ${u.name ?? '-'}  email: ${u.email ?? '-'}  phone: ${u.phone}`);
const others = onNumber.filter((u) => u.role !== 'restaurant_owner');
if (others.length) {
  console.log(`  NOTE: ${others.map((u) => u.role).join(', ')} account(s) above are NOT removed, and they keep`);
  console.log('        this number taken, so a new owner signup with it will say "already registered".');
}
console.log(`Restaurants listing ${phone} as their contact number: ${contactRestaurants.length}`);
for (const r of contactRestaurants) console.log(`  ${r._id}  ${r.name}  owner: ${r.ownerId}`);

const ownerIds = new Set(onNumber.filter((u) => u.role === 'restaurant_owner').map((u) => String(u._id)));
if (includeContact) for (const r of contactRestaurants) ownerIds.add(String(r.ownerId));
else if (contactRestaurants.some((r) => !ownerIds.has(String(r.ownerId)))) {
  console.log('  (their owners are only removed with --include-contact-phone)');
}

const owners = await User.find({ _id: { $in: [...ownerIds] }, role: 'restaurant_owner' }).lean();
if (owners.length === 0) {
  console.log('\nNo restaurant owner account to remove.');
  await mongoose.disconnect();
  process.exit(0);
}

const PER_RESTAURANT = {
  categories: Category,
  'sub-categories': SubCategory,
  'menu items': MenuItem,
  tables: Table,
  'table sessions': TableSession,
  'waiter requests': Request,
  staff: StaffMember,
  discounts: Discount,
  'loyalty programs': LoyaltyProgram,
  'loyalty milestones': LoyaltyMilestone,
  carts: Cart,
  'guest sessions': CustomerSession,
  'activity events': ActivityEvent,
  reviews: Review,
  'support tickets': SupportTicket,
};
const MONEY = {
  orders: Order,
  bills: Bill,
  'ledger entries': RestaurantLedgerEntry,
  settlements: RestaurantSettlement,
  'restaurant payments': RestaurantPayment,
  'stray payments': StrayPayment,
};

const plan = [];
let moneyBlocked = false;
for (const owner of owners) {
  const restaurants = await Restaurant.find({ ownerId: owner._id }).select('_id name approvalStatus isActive createdAt').lean();
  console.log(`\nOwner ${owner._id}  ${owner.name ?? '-'}  ${owner.email ?? '-'}  login ${owner.phone}`);
  console.log(`  restaurants: ${restaurants.length}`);
  for (const r of restaurants) {
    const filter = { restaurantId: r._id };
    const menuItemIds = (await MenuItem.find(filter).select('_id').lean()).map((m) => m._id);
    const counts = {};
    for (const [k, M] of Object.entries(PER_RESTAURANT)) counts[k] = await M.countDocuments(filter);
    counts['option groups'] = await OptionGroup.countDocuments({ menuItemId: { $in: menuItemIds } });
    counts.counters = await Counter.countDocuments({ _id: { $regex: `:${r._id}$` } });
    const money = {};
    for (const [k, M] of Object.entries(MONEY)) money[k] = await M.countDocuments(filter);
    const invoices = await Invoice.countDocuments({ 'buyer.refId': r._id });
    const hasMoney = Object.values(money).some((n) => n > 0);
    if (hasMoney && !includeOrders) moneyBlocked = true;

    console.log(`  • ${r.name}  (${r._id})  status: ${r.approvalStatus ?? '-'}  active: ${r.isActive}`);
    console.log(`      deleted: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    console.log(`      money records: ${Object.entries(money).map(([k, n]) => `${k} ${n}`).join(', ')}${hasMoney ? (includeOrders ? '  → deleted (--include-orders)' : '  → BLOCKS removal') : ''}`);
    if (invoices) console.log(`      tax invoices issued to it: ${invoices} (kept)`);
    plan.push({ owner, restaurant: r, menuItemIds, hasMoney });
  }
  if (restaurants.length === 0) plan.push({ owner, restaurant: null });
}

if (moneyBlocked) {
  await stop('a restaurant above has orders or money records. Re-run with --include-orders to delete them too.');
}

if (!apply) {
  console.log(`\nDry run done. ${owners.length} owner account(s) would be removed. Nothing was changed.`);
  await mongoose.disconnect();
  process.exit(0);
}

const out = { owners: 0, restaurants: 0, records: 0 };
for (const { restaurant: r, menuItemIds, hasMoney } of plan) {
  if (!r) continue;
  const filter = { restaurantId: r._id };
  if (hasMoney) for (const M of Object.values(MONEY)) out.records += (await M.deleteMany(filter)).deletedCount;
  out.records += (await OptionGroup.deleteMany({ menuItemId: { $in: menuItemIds } })).deletedCount;
  for (const M of Object.values(PER_RESTAURANT)) out.records += (await M.deleteMany(filter)).deletedCount;
  out.records += (await Counter.deleteMany({ _id: { $regex: `:${r._id}$` } })).deletedCount;
  out.restaurants += (await Restaurant.deleteOne({ _id: r._id })).deletedCount;
}
for (const owner of owners) {
  out.records += (await UserDevice.deleteMany({ userId: owner._id })).deletedCount;
  out.owners += (await User.deleteOne({ _id: owner._id, role: 'restaurant_owner' })).deletedCount;
}

console.log('\nDone:', out);
await recordMigrationRun('removeRestaurantOwner', { phone: `******${phone.slice(-4)}`, includeOrders, ...out });
await mongoose.disconnect();
