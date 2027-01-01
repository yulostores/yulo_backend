// Adding many dishes from an Excel sheet (services/menuImport.service.js). In-memory MongoDB.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { default: User } = await import('../models/User.js');
const { default: Restaurant } = await import('../models/Restaurant.js');
const { default: Category } = await import('../models/Category.js');
const { default: MenuItem } = await import('../models/MenuItem.js');
const { default: OptionGroup } = await import('../models/OptionGroup.js');
const { generateTokens } = await import('../services/auth.service.js');

let mongo;
let srv;
let owner;
let restaurant;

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
  await Category.create({ restaurantId: restaurant._id, name: 'Main Course', displayOrder: 1 });
});

const auth = () => ({ authorization: `Bearer ${generateTokens(owner._id, 'restaurant_owner').accessToken}` });
const base = () => `${srv.base}/api/owner/${restaurant._id}/menu-items`;

const downloadTemplate = async () => {
  const res = await fetch(`${base()}/import-template`, { headers: auth() });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
};

// Fills the downloaded template's Menu sheet with `rows` (arrays in column order).
const sheetWith = async (rows) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await downloadTemplate());
  const sheet = wb.getWorksheet('Menu');
  rows.forEach((r, i) => { sheet.getRow(i + 2).values = r; });
  return Buffer.from(await wb.xlsx.writeBuffer());
};

const upload = async (buffer, { dryRun = false, filename = 'menu.xlsx' } = {}) => {
  const form = new FormData();
  form.append('file', new Blob([buffer]), filename);
  const res = await fetch(`${base()}/import${dryRun ? '?dryRun=true' : ''}`, { method: 'POST', headers: auth(), body: form });
  return { status: res.status, body: await res.json() };
};

// Columns: name, category, foodType, price, half, weights, packaging, prep, description,
// ingredients, online, HSN, includes GST.
const PANEER = ['Paneer Butter Masala', 'Main Course', 'Veg', 280, 160, '', 10, 20, 'Rich tomato gravy', 'paneer, butter, cream', 'Yes', '996331', 'No'];
const KATLI = ['Kaju Katli', 'Sweets', 'Veg', '₹1,200', '', '1000, 500, 250g', '', '', '', '', 'No', '', 'Yes'];
const CHICKEN = ['Chicken Tikka', 'Starters', 'Non-veg', 320];

test('the template has the Menu sheet headings, the restaurant\'s categories for the dropdown and a how-to sheet', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await downloadTemplate());
  const headings = wb.getWorksheet('Menu').getRow(1).values.filter(Boolean);
  assert.equal(headings[0], 'Dish name *');
  assert.ok(headings.includes('Price ₹ *'));
  assert.ok(headings.includes('Sold by weight (grams)'));
  assert.equal(wb.getWorksheet('Lists').getCell('A1').value, 'Main Course');
  assert.ok(wb.getWorksheet('How to fill'));
});

test('preview: every row checked, problems listed by Excel row number, nothing saved', async () => {
  const sheet = await sheetWith([
    PANEER,
    ['Dal Tadka', 'Main Course', 'Vegan', 180],
    ['Lassi', '', 'Veg', 90, 120],
    KATLI,
  ]);
  const { status, body } = await upload(sheet, { dryRun: true });
  assert.equal(status, 200, JSON.stringify(body));
  const { report } = body.data;
  assert.equal(report.total, 4);
  assert.equal(report.ready, 2);
  assert.equal(report.errorRows, 2);
  assert.deepEqual(report.newCategories, ['Sweets']);
  const byRow = Object.fromEntries(report.rows.map((r) => [r.row, r]));
  assert.deepEqual(byRow[2].errors, []);
  assert.match(byRow[3].errors.join(), /Food type "Vegan"/);
  assert.match(byRow[4].errors.join(), /Category is required/);
  assert.match(byRow[4].errors.join(), /Half plate price must be less than the full plate price/);
  assert.equal(byRow[5].newCategory, true);
  assert.equal(await MenuItem.countDocuments(), 0);
  assert.equal(await Category.countDocuments(), 1);
});

test('import refuses a sheet with any problem and adds nothing', async () => {
  const { status, body } = await upload(await sheetWith([PANEER, ['No Price', 'Main Course', 'Veg', '']]));
  assert.equal(status, 400);
  assert.equal(body.code, 'IMPORT_HAS_ERRORS');
  assert.match(body.details.rows.find((r) => r.row === 3).errors.join(), /Selling price must be a positive amount/);
  assert.equal(await MenuItem.countDocuments(), 0);
});

test('import adds every dish with the same rules as the form: half plate, weights, yes/no, new categories', async () => {
  const { status, body } = await upload(await sheetWith([PANEER, KATLI, CHICKEN]));
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.data.added, 3);
  assert.deepEqual(body.data.newCategories, ['Sweets', 'Starters']);

  const cats = await Category.find({ restaurantId: restaurant._id }).sort({ displayOrder: 1 }).lean();
  assert.deepEqual(cats.map((c) => c.name), ['Main Course', 'Sweets', 'Starters']);

  const paneer = await MenuItem.findOne({ name: 'Paneer Butter Masala' }).lean();
  assert.equal(String(paneer.categoryId), String(cats[0]._id));
  assert.equal(paneer.foodType, 'veg');
  assert.equal(paneer.sellingPrice, 280);
  assert.equal(paneer.discountedPrice, null);
  assert.equal(paneer.halfPlatePrice, 160);
  assert.equal(paneer.packagingCharge, 10);
  assert.equal(paneer.prepTime, 20);
  assert.deepEqual(paneer.ingredients, ['paneer', 'butter', 'cream']);
  assert.equal(paneer.hsnCode, '996331');
  assert.equal(paneer.availableOnline, true);
  assert.equal(paneer.priceIncludesGst, false);
  assert.equal(paneer.image, undefined, 'photos are added afterwards');
  assert.ok(await OptionGroup.exists({ menuItemId: paneer._id, systemKey: 'portion' }), 'half plate offered like a form-made dish');

  const katli = await MenuItem.findOne({ name: 'Kaju Katli' }).lean();
  assert.equal(katli.sellingPrice, 1200);
  assert.deepEqual(katli.weightOptions, [1000, 500, 250]);
  assert.equal(katli.availableOnline, false);
  assert.equal(katli.priceIncludesGst, true);
  assert.equal(String(katli.categoryId), String(cats[1]._id));
  assert.ok(await OptionGroup.exists({ menuItemId: katli._id, systemKey: 'weight' }));

  const chicken = await MenuItem.findOne({ name: 'Chicken Tikka' }).lean();
  assert.equal(chicken.foodType, 'non_veg');
  assert.equal(chicken.availableOnline, true);
});

test('a dish already on the menu, or twice in the sheet, is flagged so a re-upload never doubles the menu', async () => {
  assert.equal((await upload(await sheetWith([PANEER]))).status, 201);
  const { body } = await upload(await sheetWith([PANEER, CHICKEN, ['chicken tikka', 'starters', 'Non-veg', 300]]), { dryRun: true });
  const byRow = Object.fromEntries(body.data.report.rows.map((r) => [r.row, r]));
  assert.match(byRow[2].errors.join(), /already on your menu/);
  assert.deepEqual(byRow[3].errors, []);
  assert.match(byRow[4].errors.join(), /Same dish as row 3/);
});

test('a Pure-veg restaurant\'s sheet may only hold veg dishes', async () => {
  await Restaurant.updateOne({ _id: restaurant._id }, { $set: { isPureVeg: true } });
  const { body } = await upload(await sheetWith([PANEER, CHICKEN]), { dryRun: true });
  const byRow = Object.fromEntries(body.data.report.rows.map((r) => [r.row, r]));
  assert.deepEqual(byRow[2].errors, []);
  assert.match(byRow[3].errors.join(), /Pure-veg/);
});

test('only a real .xlsx with the template headings is read', async () => {
  const notExcel = await upload(Buffer.from('name,price\nDal,100\n'), { filename: 'menu.csv' });
  assert.equal(notExcel.status, 400);
  assert.equal(notExcel.body.code, 'INVALID_FILE_TYPE');

  const renamed = await upload(Buffer.from('name,price\nDal,100\n'), { filename: 'menu.xlsx' });
  assert.equal(renamed.status, 400);
  assert.equal(renamed.body.code, 'INVALID_FILE_TYPE');

  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Sheet1').addRow(['Item', 'Cost']);
  wb.getWorksheet('Sheet1').addRow(['Dal', 100]);
  const wrong = await upload(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.message, /missing these columns: Dish name, Category, Food type, Price ₹/);

  const empty = await upload(await sheetWith([]));
  assert.equal(empty.body.code, 'EMPTY_FILE');
});
