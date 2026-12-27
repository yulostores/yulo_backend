// Half / full plate pricing. A dish with MenuItem.halfPlatePrice set comes in two sizes:
// sellingPrice (or its discounted price) is the full plate, halfPlatePrice the half.
//
// Two ordering paths read it:
//   • table QR, waiter and other raw-item orders send `portion: 'half' | 'full'` per line —
//     resolvePortion() prices and names the line;
//   • the customer app's cart works through item option groups, so every two-size dish also
//     carries a server-maintained "Plate size" option group (systemKey 'portion') that
//     syncPortionGroup() keeps in step with the prices. Full plate is the default (+₹0);
//     Half plate carries the (negative) difference.

//
// Sold by weight (sweets, dry fruits…): a dish with MenuItem.weightOptions (grams, e.g.
// [1000, 500, 250, 100]) is priced per 1 kg — sellingPrice / discountedPrice are the 1 kg
// price — and each listed weight costs its share of it, rounded to the nearest rupee
// (weightPrice). Lines carry `portion: '<grams>g'` ("500g") and the weight in the name
// ("Kaju Katli (500 g)"). The customer app gets a server-maintained "Weight" option group
// (systemKey 'weight') the same way it gets "Plate size". A dish is sold by weight or in
// half/full plates, never both.

import OptionGroup from '../models/OptionGroup.js';
import { ApiError } from '../utils/ApiError.js';

export const WEIGHT_GROUP_TITLE = 'Weight';
export const MIN_WEIGHT_GRAMS = 10;
export const MAX_WEIGHT_GRAMS = 50000;
export const MAX_WEIGHT_OPTIONS = 8;

export const isSoldByWeight = (menuItem) => Array.isArray(menuItem?.weightOptions) && menuItem.weightOptions.length > 0;

/** "1 kg", "1.5 kg", "500 g". */
export const weightLabel = (grams) =>
  grams >= 1000 ? `${Math.round((grams / 1000) * 1000) / 1000} kg` : `${grams} g`;

/** The price of `grams` of a dish priced at `kgPrice` per kg: nearest rupee, at least ₹1. */
export const weightPrice = (kgPrice, grams) => Math.max(1, Math.round((kgPrice * grams) / 1000));

const WEIGHT_PORTION = /^(\d+)g$/;
export const weightPortion = (grams) => `${grams}g`;
/** '500g' → 500; anything else → null. */
export const gramsOfPortion = (portion) => {
  const m = WEIGHT_PORTION.exec(String(portion ?? ''));
  return m ? Number(m[1]) : null;
};

export const PORTION_GROUP_TITLE = 'Plate size';
export const FULL_OPTION = 'Full plate';
export const HALF_OPTION = 'Half plate';

const fullPriceOf = (menuItem) => menuItem.discountedPrice ?? menuItem.sellingPrice;
const round2 = (n) => Math.round(n * 100) / 100;

export const hasPortions = (menuItem) => menuItem?.halfPlatePrice != null;

/** The line a raw-item order gets for this dish and requested size. */
export const resolvePortion = (menuItem, portion) => {
  if (isSoldByWeight(menuItem)) {
    // No weight sent (an older app): the first weight the owner listed.
    const grams = portion == null ? menuItem.weightOptions[0] : gramsOfPortion(portion);
    if (grams == null || !menuItem.weightOptions.includes(grams)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `Choose one of the weights "${menuItem.name}" is sold in`);
    }
    return {
      name: `${menuItem.name} (${weightLabel(grams)})`,
      price: weightPrice(fullPriceOf(menuItem), grams),
      portion: weightPortion(grams),
    };
  }
  if (gramsOfPortion(portion) != null) {
    throw new ApiError(400, 'VALIDATION_ERROR', `"${menuItem.name}" is not sold by weight`);
  }
  if (!hasPortions(menuItem)) {
    if (portion === 'half') {
      throw new ApiError(400, 'VALIDATION_ERROR', `"${menuItem.name}" is not sold as a half plate`);
    }
    return { name: menuItem.name, price: fullPriceOf(menuItem), portion: null };
  }
  if (portion === 'half') {
    return { name: `${menuItem.name} (Half)`, price: menuItem.halfPlatePrice, portion: 'half' };
  }
  return { name: `${menuItem.name} (Full)`, price: fullPriceOf(menuItem), portion: 'full' };
};

/** For a cart line priced through option groups: which size it picked, if the dish has two. */
export const portionFromSelections = (groups = [], selectedOptions = []) => {
  const weightGroup = groups.find((g) => g.systemKey === 'weight');
  if (weightGroup) {
    const picked = (selectedOptions ?? []).find((s) => String(s.groupId) === String(weightGroup._id));
    const option = picked && weightGroup.options.find((o) => String(o._id) === String(picked.optionId));
    return option?.grams ? weightPortion(option.grams) : null;
  }
  const group = groups.find((g) => g.systemKey === 'portion');
  if (!group) return null;
  const picked = (selectedOptions ?? []).find((s) => String(s.groupId) === String(group._id));
  const option = picked && group.options.find((o) => String(o._id) === String(picked.optionId));
  if (!option) return null;
  return option.name === HALF_OPTION ? 'half' : 'full';
};

export const nameWithPortion = (name, portion) =>
  gramsOfPortion(portion) != null ? `${name} (${weightLabel(gramsOfPortion(portion))})`
  : portion === 'half' ? `${name} (Half)` : portion === 'full' ? `${name} (Full)` : name;

/**
 * Create, update or remove the item's "Plate size" option group so it matches its prices.
 * Option ids are kept on update, so carts already holding a selection stay valid.
 */
export const syncPortionGroup = async (menuItem) => {
  await syncWeightGroup(menuItem);
  const existing = await OptionGroup.findOne({ menuItemId: menuItem._id, systemKey: 'portion' });
  if (!hasPortions(menuItem)) {
    if (existing) await existing.deleteOne();
    return null;
  }
  const halfDelta = round2(menuItem.halfPlatePrice - fullPriceOf(menuItem));
  if (!existing) {
    return OptionGroup.create({
      menuItemId: menuItem._id,
      title: PORTION_GROUP_TITLE,
      type: 'single_choice',
      required: true,
      sortOrder: -1,
      systemKey: 'portion',
      options: [
        { name: FULL_OPTION, priceDeltaMinor: 0, isDefaultSelected: true },
        { name: HALF_OPTION, priceDeltaMinor: halfDelta },
      ],
    });
  }
  const half = existing.options.find((o) => o.name === HALF_OPTION);
  if (half) half.priceDeltaMinor = halfDelta;
  else existing.options.push({ name: HALF_OPTION, priceDeltaMinor: halfDelta });
  await existing.save();
  return existing;
};

/**
 * Create, update or remove the item's "Weight" option group so it matches its weights and
 * 1 kg price. Each option keeps its _id while its weight stays listed, so carts already
 * holding that weight stay valid; the first listed weight is the default.
 */
export const syncWeightGroup = async (menuItem) => {
  const existing = await OptionGroup.findOne({ menuItemId: menuItem._id, systemKey: 'weight' });
  if (!isSoldByWeight(menuItem)) {
    if (existing) await existing.deleteOne();
    return null;
  }
  const kgPrice = fullPriceOf(menuItem);
  const options = menuItem.weightOptions.map((grams, i) => {
    const kept = existing?.options.find((o) => o.grams === grams);
    return {
      ...(kept ? { _id: kept._id } : {}),
      name: weightLabel(grams),
      grams,
      priceDeltaMinor: round2(weightPrice(kgPrice, grams) - kgPrice),
      isDefaultSelected: i === 0,
    };
  });
  if (!existing) {
    return OptionGroup.create({
      menuItemId: menuItem._id,
      title: WEIGHT_GROUP_TITLE,
      type: 'single_choice',
      required: true,
      sortOrder: -1,
      systemKey: 'weight',
      options,
    });
  }
  existing.options = options;
  await existing.save();
  return existing;
};
