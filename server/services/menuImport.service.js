// Add many dishes at once from an Excel sheet (owner portal → Menu Items → Upload from Excel).
//
// The owner downloads a template, fills one row per dish and uploads it. Every row is checked
// with the same rules as the Add Items form (controllers/owner/menuItem.controller.js
// buildNewItem). Nothing is saved unless every row passes: the portal first asks for a preview
// (dryRun), shows the problems by Excel row number, and only then imports. Categories named in
// the sheet that don't exist yet are created. Photos are not part of the sheet — the owner adds
// them afterwards from each dish's edit form.
import ExcelJS from 'exceljs';
import Category from '../models/Category.js';
import MenuItem from '../models/MenuItem.js';
import { buildNewItem } from '../controllers/owner/menuItem.controller.js';
import { syncPortionGroup } from './portion.service.js';
import * as menuService from './menu.service.js';
import { ApiError } from '../utils/ApiError.js';

export const MAX_IMPORT_ROWS = 500;
const NAME_MAX = 100;
const CATEGORY_NAME_MAX = 60;
const SHEET_NAME = 'Menu';

// The sheet's columns, in template order. `aliases` let an owner's own sheet use slightly
// different headings; headings are matched ignoring case, spaces and symbols.
export const COLUMNS = [
  { key: 'name', header: 'Dish name *', width: 28, required: true, note: 'The dish name as guests should see it. Up to 100 characters.' },
  { key: 'category', header: 'Category *', width: 20, required: true, note: 'e.g. Starters, Main Course. A category you don\'t have yet is created for you.' },
  { key: 'foodType', header: 'Food type *', width: 13, required: true, note: 'Veg, Non-veg or Egg.', aliases: ['type', 'veg/non-veg', 'veg non veg'] },
  { key: 'sellingPrice', header: 'Price ₹ *', width: 12, required: true, note: 'What guests pay, in rupees, e.g. 250 (the full plate price). For a dish sold by weight, the price of 1 kg.', aliases: ['price (mrp)', 'price (mrp) ₹', 'mrp', 'selling price', 'full plate price'] },
  { key: 'halfPlatePrice', header: 'Half plate price ₹', width: 17, note: 'Optional. Fill it only if the dish also comes as a half plate. Less than the full price.', aliases: ['half price', 'half plate'] },
  { key: 'weightOptions', header: 'Sold by weight (grams)', width: 22, note: 'Optional, for sweets and similar. The weights you sell, in grams, separated by commas: 1000, 500, 250. The first is the default.', aliases: ['weights', 'weight options', 'weights grams'] },
  { key: 'packagingCharge', header: 'Packaging charge ₹', width: 18, note: 'Optional. Per unit, charged on delivery and takeaway only. 0 to 500.', aliases: ['packaging', 'packing charge'] },
  { key: 'prepTime', header: 'Prep time (minutes)', width: 18, note: 'Optional. Whole minutes, 1 to 240.', aliases: ['preparation time', 'prep time'] },
  { key: 'description', header: 'Description', width: 36, note: 'Optional. Up to 300 characters.' },
  { key: 'ingredients', header: 'Ingredients', width: 30, note: 'Optional. Separated by commas: paneer, butter, cream.' },
  { key: 'availableOnline', header: 'Available online', width: 16, note: 'Yes or No. No = dine-in only (hidden from the delivery app). Blank = Yes.', aliases: ['online'] },
  { key: 'hsnCode', header: 'HSN / SAC code', width: 15, note: 'Optional, for GST-registered restaurants. 4 to 8 digits, e.g. 996331.', aliases: ['hsn', 'sac', 'hsn code', 'sac code'] },
  { key: 'priceIncludesGst', header: 'Price includes GST', width: 18, note: 'Yes if the prices above already include GST. Blank or No = GST is added on top.', aliases: ['includes gst', 'gst included', 'with tax'] },
];

const normalise = (text) => String(text ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const HEADER_KEYS = new Map(
  COLUMNS.flatMap((c) => [c.header, c.header.replace('*', ''), ...(c.aliases ?? [])].map((h) => [normalise(h), c.key]))
);

// ── Template ──────────────────────────────────────────────────────────────────

const YES_NO = '"Yes,No"';
const FOOD_TYPES = '"Veg,Non-veg,Egg"';

export const buildTemplate = async ({ categories = [], isPureVeg = false } = {}) => {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Yulo Stores';
  const sheet = wb.addWorksheet(SHEET_NAME, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  const head = sheet.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.alignment = { vertical: 'middle', wrapText: true };
  head.height = 32;
  COLUMNS.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.required ? 'FFE85500' : 'FF23180E' } };
    cell.note = c.note;
  });

  // A hidden sheet holds the restaurant's categories for the Category dropdown. Other names
  // are still allowed (they become new categories), so the dropdown never blocks typing.
  const lists = wb.addWorksheet('Lists', { state: 'veryHidden' });
  categories.forEach((name, i) => { lists.getCell(`A${i + 1}`).value = name; });

  const last = MAX_IMPORT_ROWS + 1;
  const col = (key) => sheet.getColumn(key).letter;
  const range = (key) => `${col(key)}2:${col(key)}${last}`;
  if (categories.length) {
    sheet.dataValidations.add(range('category'), {
      type: 'list', allowBlank: true, showErrorMessage: false,
      formulae: [`Lists!$A$1:$A$${categories.length}`],
    });
  }
  sheet.dataValidations.add(range('foodType'), {
    type: 'list', allowBlank: true, showErrorMessage: true,
    errorTitle: 'Food type', error: 'Choose Veg, Non-veg or Egg',
    formulae: [isPureVeg ? '"Veg"' : FOOD_TYPES],
  });
  for (const key of ['availableOnline', 'priceIncludesGst']) {
    sheet.dataValidations.add(range(key), {
      type: 'list', allowBlank: true, showErrorMessage: true, errorTitle: 'Yes or No', error: 'Choose Yes or No', formulae: [YES_NO],
    });
  }
  for (const key of ['sellingPrice', 'halfPlatePrice', 'packagingCharge']) {
    sheet.getColumn(key).numFmt = '0.00';
  }
  sheet.getColumn('hsnCode').numFmt = '@';
  sheet.getColumn('weightOptions').numFmt = '@';

  const help = wb.addWorksheet('How to fill');
  help.columns = [{ width: 26 }, { width: 100 }];
  help.addRow(['Add your dishes on the "Menu" sheet: one row per dish.']).font = { bold: true, size: 13 };
  help.addRow(['Columns marked * (orange) are required. The rest can be left blank.']);
  help.addRow([`Up to ${MAX_IMPORT_ROWS} dishes per sheet. Don't change the headings in row 1.`]);
  help.addRow(['Photos are added later: after the upload, open each dish on Menu Items and add its photo.']);
  if (isPureVeg) help.addRow(['This is a Pure-veg restaurant, so every dish must be Veg.']);
  help.addRow([]);
  help.addRow(['Column', 'What to enter']).font = { bold: true };
  for (const c of COLUMNS) help.addRow([c.header, c.note]);
  help.addRow([]);
  help.addRow(['Example', 'Paneer Butter Masala | Main Course | Veg | 280 | 160 | (blank) | 10 | 20 | Rich tomato gravy | paneer, butter, cream | Yes | 996331 | No']);
  help.getColumn(2).alignment = { wrapText: true, vertical: 'top' };

  return Buffer.from(await wb.xlsx.writeBuffer());
};

// ── Reading a sheet ───────────────────────────────────────────────────────────

// A cell as plain text, whatever Excel stored: numbers, rich text, hyperlinks, formulas.
const cellText = (cell) => {
  let v = cell?.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v.richText)) v = v.richText.map((r) => r.text).join('');
    else if ('result' in v) v = v.result;
    else if ('text' in v) v = v.text;
    else if ('error' in v) v = '';
  }
  return String(v ?? '').trim();
};

export const readSheet = async (buffer) => {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new ApiError(400, 'INVALID_FILE', "That file couldn't be read. Upload the .xlsx template filled in Excel or Google Sheets.");
  }
  const sheet = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets.find((ws) => ws.state === 'visible') ?? wb.worksheets[0];
  if (!sheet) throw new ApiError(400, 'INVALID_FILE', 'The file has no sheets');

  const columnOf = {};
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const key = HEADER_KEYS.get(normalise(cellText(cell)));
    if (key && !columnOf[key]) columnOf[key] = colNumber;
  });
  const missing = COLUMNS.filter((c) => c.required && !columnOf[c.key]).map((c) => c.header.replace(' *', ''));
  if (missing.length) {
    throw new ApiError(400, 'INVALID_FILE', `The sheet is missing these columns: ${missing.join(', ')}. Use the template's headings in row 1.`);
  }

  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const values = Object.fromEntries(Object.entries(columnOf).map(([key, c]) => [key, cellText(row.getCell(c))]));
    if (Object.values(values).every((v) => v === '')) continue;
    rows.push({ row: r, values });
  }
  if (!rows.length) throw new ApiError(400, 'EMPTY_FILE', 'The sheet has no dishes. Add one dish per row under the headings.');
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ApiError(400, 'TOO_MANY_ROWS', `The sheet has ${rows.length} dishes; upload at most ${MAX_IMPORT_ROWS} at a time.`);
  }
  return rows;
};

// ── Checking rows ─────────────────────────────────────────────────────────────

const FOOD_TYPE_WORDS = { veg: 'veg', vegetarian: 'veg', nonveg: 'non_veg', nonvegetarian: 'non_veg', egg: 'egg', eggetarian: 'egg', containsegg: 'egg' };
const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0']);
const yesNo = (text, label) => {
  if (text === '') return undefined;
  const t = text.toLowerCase();
  if (YES.has(t)) return 'true';
  if (NO.has(t)) return 'false';
  throw new Error(`${label} must be Yes or No`);
};
// "₹1,250.00" → "1250.00"; anything else is left for the price check to refuse.
const money = (text) => text.replace(/[₹,\s]|rs\.?/gi, '');
const listOf = (text) => (text ? JSON.stringify(text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) : undefined);
const dishKey = (name, category) => `${normalise(name)}|${normalise(category)}`;

// Checks every row and returns the report the portal previews. `categoryId` of a row whose
// category doesn't exist yet is filled in by importMenu, after the categories are created.
export const checkRows = async (restaurant, rows) => {
  const categories = await Category.find({ restaurantId: restaurant._id }).select('name').lean();
  const categoryByName = new Map(categories.map((c) => [normalise(c.name), c]));
  const existing = await MenuItem.find({ restaurantId: restaurant._id }).select('name categoryId').lean();
  const categoryNameById = new Map(categories.map((c) => [String(c._id), c.name]));
  const onMenu = new Set(existing.map((i) => dishKey(i.name, categoryNameById.get(String(i.categoryId)) ?? '')));

  const seen = new Map();
  const newCategories = new Map();
  const report = [];
  for (const { row, values } of rows) {
    const errors = [];
    const name = values.name ?? '';
    const categoryName = (values.category ?? '').replace(/\s+/g, ' ');
    if (!name) errors.push('Dish name is required');
    else if (name.length > NAME_MAX) errors.push(`Dish name must be at most ${NAME_MAX} characters`);
    if (!categoryName) errors.push('Category is required');
    else if (categoryName.length > CATEGORY_NAME_MAX) errors.push(`Category must be at most ${CATEGORY_NAME_MAX} characters`);

    const foodType = FOOD_TYPE_WORDS[normalise(values.foodType)];
    if (!values.foodType) errors.push('Food type is required (Veg, Non-veg or Egg)');
    else if (!foodType) errors.push(`Food type "${values.foodType}" isn't Veg, Non-veg or Egg`);

    let item = null;
    try {
      item = await buildNewItem(restaurant, {
        name,
        foodType,
        description: values.description || undefined,
        sellingPrice: money(values.sellingPrice ?? ''),
        halfPlatePrice: money(values.halfPlatePrice ?? ''),
        weightOptions: values.weightOptions ? values.weightOptions.replace(/\s*(g|gm|gms|grams?)\b/gi, '') : undefined,
        packagingCharge: money(values.packagingCharge ?? ''),
        prepTime: values.prepTime ?? '',
        ingredients: listOf(values.ingredients),
        availableOnline: yesNo(values.availableOnline ?? '', 'Available online'),
        hsnCode: values.hsnCode ?? undefined,
        priceIncludesGst: yesNo(values.priceIncludesGst ?? '', 'Price includes GST'),
      }, { checkCategory: false });
    } catch (err) {
      // A missing/invalid food type is already reported above; don't repeat it.
      if (!(foodType === undefined && /Pure-veg/.test(err.message))) errors.push(err.message);
    }

    if (name && categoryName) {
      const key = dishKey(name, categoryName);
      if (onMenu.has(key)) errors.push(`"${name}" is already on your menu in ${categoryName}`);
      else if (seen.has(key)) errors.push(`Same dish as row ${seen.get(key)}`);
      else seen.set(key, row);
    }

    const category = categoryByName.get(normalise(categoryName));
    if (categoryName && !category && !newCategories.has(normalise(categoryName))) {
      newCategories.set(normalise(categoryName), categoryName);
    }
    report.push({
      row,
      name,
      category: category?.name ?? categoryName,
      newCategory: Boolean(categoryName && !category),
      foodType: foodType ?? null,
      sellingPrice: item?.sellingPrice ?? (Number(money(values.sellingPrice ?? '')) || null),
      errors,
      item: errors.length ? null : { ...item, categoryId: category?._id ?? null },
    });
  }

  const errorRows = report.filter((r) => r.errors.length).length;
  return {
    total: report.length,
    ready: report.length - errorRows,
    errorRows,
    newCategories: [...newCategories.values()],
    rows: report,
  };
};

const publicReport = (checked) => ({ ...checked, rows: checked.rows.map(({ item, ...rest }) => rest) });

// ── Preview and import ────────────────────────────────────────────────────────

export const previewMenu = async (restaurant, buffer) => publicReport(await checkRows(restaurant, await readSheet(buffer)));

export const importMenu = async (restaurant, buffer) => {
  const checked = await checkRows(restaurant, await readSheet(buffer));
  if (checked.errorRows) {
    throw new ApiError(400, 'IMPORT_HAS_ERRORS', `${checked.errorRows} row(s) need fixing before anything is added`, publicReport(checked));
  }

  // New categories go after the existing ones, in the order the sheet first names them.
  const last = await Category.findOne({ restaurantId: restaurant._id }).sort({ displayOrder: -1 }).select('displayOrder').lean();
  let order = (last?.displayOrder ?? 0) + 1;
  const createdCategory = new Map();
  for (const name of checked.newCategories) {
    const cat = await Category.create({ restaurantId: restaurant._id, name, displayOrder: order });
    order += 1;
    createdCategory.set(normalise(name), cat._id);
  }

  let added = 0;
  try {
    for (const r of checked.rows) {
      const item = await MenuItem.create({ ...r.item, categoryId: r.item.categoryId ?? createdCategory.get(normalise(r.category)) });
      await syncPortionGroup(item);
      added += 1;
    }
  } finally {
    await menuService.invalidateMenu(restaurant._id);
  }
  return { added, newCategories: checked.newCategories };
};
