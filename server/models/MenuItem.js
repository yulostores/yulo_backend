import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';

const menuItemSchema = new mongoose.Schema(
  {
    restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', required: true },
    categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', required: true },
    subCategoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubCategory' },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String },
    image: { type: String },
    prepTime: { type: Number },
    foodType: { type: String, enum: ['veg', 'non_veg', 'egg'], required: true },
    sellingPrice: { type: Number, required: true, min: 0 },
    discountedPrice: { type: Number, default: null },
    // Half-plate price; null when the dish comes in one size. sellingPrice is then the
    // full-plate price. Guests pick the size when ordering (services/portion.service.js).
    halfPlatePrice: { type: Number, default: null, min: 0 },
    // Sold by weight: the weights offered, in grams (e.g. [1000, 500, 250, 100]); empty for a
    // dish sold per piece / plate. sellingPrice and discountedPrice are then the 1 kg price and
    // each weight's price is worked out from it (services/portion.service.js weightPrice).
    weightOptions: { type: [Number], default: undefined },
    // ₹ per unit charged for packing this dish on delivery and takeaway orders (never dine-in).
    // Restaurant income; food GST applies to it like the food (services/charges.service.js).
    packagingCharge: { type: Number, default: 0, min: 0 },
    // GST details for a GST-registered restaurant. hsnCode: the dish's HSN / SAC code for tax
    // invoices (restaurant service is usually SAC 996331). priceIncludesGst: the prices above
    // already include GST ("with tax") — the bill takes the GST out of them instead of adding
    // it on top (services/charges.service.js foodInclusivePaise). Default: GST added on top.
    hsnCode: { type: String, trim: true, default: null, match: [/^\d{4,8}$/, 'HSN / SAC code must be 4 to 8 digits'] },
    priceIncludesGst: { type: Boolean, default: false },
    // Off = a dine-in-only dish: hidden from the delivery app and refused in its carts and
    // orders, still on the table-QR menu and the waiter app (utils/onlineMenu.js).
    availableOnline: { type: Boolean, default: true },
    ingredients: [String],
    isAvailable: { type: Boolean, default: true },
    // Free-form tags for menu/search cards (e.g. "bestseller", "highly_reordered") —
    // no dedicated boolean existed to replace; populated once search/home (prompts 7-8)
    // have something to put here.
    badges: [String],
    // Points from a non-veg item to its veg substitute (e.g. "Hyderabadi Biryani" ->
    // "Veg Hyderabadi Biryani"), so veg-mode menu serving can swap one for the other at
    // the same catalog position instead of just hiding the non-veg item. Opt-in per pair,
    // set by the owner only when a real veg alternative exists — never auto-generated.
    // Deliberately not restaurant-scoped or existence-checked at this layer (see the
    // owner menu-item controller) — the same way categoryId/subCategoryId aren't either;
    // the actual substitution *lookup* is prompt 8's job, not this one.
    vegVariantId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem', default: null },
  },
  { timestamps: true }
);

menuItemSchema.virtual('effectivePrice').get(function () {
  return this.discountedPrice ?? this.sellingPrice;
});

menuItemSchema.set('toJSON', { virtuals: true });
menuItemSchema.set('toObject', { virtuals: true });
// Callers across cart/order/menu services fetch this model with `.lean({ virtuals: true })`
// expecting `effectivePrice` to come along — plain `.lean()` skips virtuals entirely, so
// without this plugin that option silently does nothing and effectivePrice is undefined.
menuItemSchema.plugin(mongooseLeanVirtuals);

menuItemSchema.index({ restaurantId: 1, categoryId: 1 });
menuItemSchema.index({ restaurantId: 1, isAvailable: 1 });
menuItemSchema.index({ name: 'text' });

export default mongoose.model('MenuItem', menuItemSchema);
