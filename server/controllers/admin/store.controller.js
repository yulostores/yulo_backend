import crypto from 'crypto';
import { z } from 'zod';
import Restaurant from '../../models/Restaurant.js';
import User from '../../models/User.js';
import Bill from '../../models/Bill.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { logActivity } from '../../services/activityLog.service.js';
import { streamDocument } from '../../services/restaurantDocument.service.js';
import { hashPassword } from '../../services/auth.service.js';
import { geocodeAddress, resolveRestaurantCoordinates } from '../../services/geocode.service.js';
import { STORE_STATUSES, shapeCounts } from '../../services/adminStats.service.js';
import { setRestaurantLiveActivity } from '../../services/liveActivityAccess.service.js';
import { isLiveActivityEnabled } from '../../config/liveActivity.config.js';
import { DELIVERY_FIELDS } from '../../config/storeSettings.config.js';
import { normalizeIndianPhone } from '../../utils/phone.js';
import {
  effectiveField,
  getStoreSettingsField,
  validateField,
} from '../../config/storeSettings.config.js';

// `operatingHours` and the two image fields are here because the admin console edits them
// (Business Hours card, banner URL field on the store profile) — without them those saves
// returned 200 while silently discarding the payload.
const UPDATABLE_FIELDS = [
  'name',
  'description',
  'category',
  'cuisineTypes',
  'address',
  'delivery',
  'settings',
  'plan',
  'operatingHours',
  'logo',
  'bannerImage',
  // The restaurant's own public contact details — distinct from the owner's
  // User.email / User.phone login credentials.
  'email',
  'phone',
  'website',
  'establishedYear',
  // Whether food GST is charged on this restaurant's orders — see Restaurant.gstRegistered.
  'gstRegistered',
];

export const list = asyncHandler(async (req, res) => {
  const { status, plan, search, page = 1, limit = 20 } = req.query;
  // A removed store (soft-deleted: isActive false, approval status untouched) is off the
  // platform: left out of the list and its counts unless asked for with status=removed.
  const removedOnly = status === 'removed';
  const filter = removedOnly ? { isActive: false } : { isActive: { $ne: false } };
  if (status && !removedOnly) filter.approvalStatus = status;
  if (plan) filter.plan = plan;
  if (search) filter.name = { $regex: search, $options: 'i' };

  const skip = (Number(page) - 1) * Number(limit);
  const [stores, total, statusCountsAgg, removedCount] = await Promise.all([
    Restaurant.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit))
      .populate('ownerId', 'name email phone')
      .lean(),
    Restaurant.countDocuments(filter),
    Restaurant.aggregate([
      { $match: { isActive: { $ne: false } } },
      { $group: { _id: '$approvalStatus', count: { $sum: 1 } } },
    ]),
    Restaurant.countDocuments({ isActive: false }),
  ]);

  const revenueAgg = await Bill.aggregate([
    { $match: { status: 'paid', restaurantId: { $in: stores.map((s) => s._id) } } },
    { $group: { _id: '$restaurantId', revenue: { $sum: '$grandTotal' } } },
  ]);
  const revenueByStore = new Map(revenueAgg.map((r) => [r._id.toString(), r.revenue]));
  const storesWithRevenue = stores.map((s) => ({
    ...s,
    revenue: revenueByStore.get(s._id.toString()) ?? 0,
  }));

  sendSuccess(res, 200, 'Stores', {
    stores: storesWithRevenue,
    total,
    page: Number(page),
    pages: Math.ceil(total / Number(limit)),
    statusCounts: { ...shapeCounts(STORE_STATUSES, statusCountsAgg), removed: removedCount },
  });
});

const createSchema = z.object({
  name: z.string().min(1),
  category: z.string().optional(),
  description: z.string().optional(),
  cuisineTypes: z.array(z.string()).optional(),
  logo: z.string().optional(),
  bannerImage: z.string().optional(),
  coverImage: z.string().optional(),
  email: z.string().email().optional(),
  phone: z.string().optional(),
  website: z.string().optional(),
  establishedYear: z.number().int().min(1800).optional(),
  address: z
    .object({
      street: z.string().optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      pincode: z.string().optional(),
    })
    .optional(),
  // [longitude, latitude], each inside its real range.
  location: z
    .object({ coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]) })
    .optional(),
  // The same bounds the owner's own delivery form is held to (config/storeSettings.config.js)
  // — a negative radius used to be saved here and then read as "unset", i.e. the full 25 km.
  delivery: z
    .object(
      Object.fromEntries(
        DELIVERY_FIELDS.map((field) => {
          let schema = z.number();
          if (field.integer) schema = schema.int();
          if (field.min !== undefined) schema = schema.min(field.min);
          if (field.max !== undefined) schema = schema.max(field.max);
          return [field.path.split('.').pop(), schema.optional()];
        })
      )
    )
    .optional(),
  settings: z.record(z.any()).optional(),
  // HHMM integers, matching Restaurant.operatingHours (900 = 09:00).
  operatingHours: z
    .array(
      z.object({
        day: z.enum([
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
          'saturday',
          'sunday',
        ]),
        isOpen: z.boolean().optional(),
        openTime: z.number().int().min(0).max(2359).optional(),
        closeTime: z.number().int().min(0).max(2359).optional(),
      })
    )
    .optional(),
  plan: z.enum(['trial', 'basic', 'standard', 'premium']).optional(),
  owner: z.object({
    name: z.string().min(1),
    email: z.string().email(),
    // The owner signs in to the restaurant portal with this number.
    phone: z.string().transform((v, ctx) => {
      const phone = normalizeIndianPhone(v);
      if (!phone) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid 10-digit owner mobile number' });
        return z.NEVER;
      }
      return phone;
    }),
  }),
});

export const create = asyncHandler(async (req, res) => {
  const result = createSchema.safeParse(req.body);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid store data', result.error.flatten());
  }
  const { owner, location, ...storeData } = result.data;
  // Partner names: up to 4, only for a partnership (config/storeSettings.config.js).
  if (storeData.settings) {
    const raw = Array.isArray(storeData.settings.partnerNames) ? storeData.settings.partnerNames : [];
    const names = raw.map((n) => String(n ?? '').trim()).filter(Boolean);
    if (storeData.settings.legalEntityType === 'Partnership') {
      const field = effectiveField(getStoreSettingsField('settings.partnerNames'), { settings: storeData.settings });
      const message = validateField(field, names);
      if (message) throw new ApiError(400, 'VALIDATION_ERROR', message, { fieldErrors: { 'settings.partnerNames': message } });
      storeData.settings.partnerNames = names;
    } else {
      delete storeData.settings.partnerNames;
    }
  }

  // The admin form only collects an address, so the map point comes from geocoding it — same
  // as owner sign-up. This used to default to [0, 0], which parked every store added here in
  // the Gulf of Guinea: approved, "active", and invisible to every customer's nearby feed.
  // Resolved before anything is written so an address that can't be located leaves nothing
  // behind — a new owner account created first would be orphaned, and its one-time temp
  // password lost, when the request is rejected.
  const coordinates = await resolveRestaurantCoordinates({
    address: storeData.address,
    coordinates: location?.coordinates,
  });

  let ownerUser = await User.findOne({ email: owner.email });
  let tempPassword = null;

  if (ownerUser && ownerUser.role !== 'restaurant_owner') {
    throw new ApiError(409, 'DUPLICATE_KEY', 'This email is already registered under a different account role');
  }
  // The mobile number is the owner's login: one owner account per number (a customer account on
  // the same number is separate and doesn't count).
  const phoneHolder = await User.findOne({ phone: owner.phone, role: 'restaurant_owner' }).select('_id').lean();
  if (phoneHolder && String(phoneHolder._id) !== String(ownerUser?._id)) {
    throw new ApiError(409, 'DUPLICATE_KEY', 'This mobile number is already registered to another restaurant owner');
  }
  // An existing owner without a number (signed up when it was optional) gets this one, so
  // they can sign in.
  if (ownerUser && !ownerUser.phone) {
    ownerUser.phone = owner.phone;
    await ownerUser.save();
  }

  if (!ownerUser) {
    tempPassword = crypto.randomBytes(9).toString('base64url');
    ownerUser = await User.create({
      name: owner.name,
      email: owner.email,
      phone: owner.phone,
      passwordHash: await hashPassword(tempPassword),
      role: 'restaurant_owner',
    });
  }

  const store = await Restaurant.create({
    ...storeData,
    ownerId: ownerUser._id,
    location: { type: 'Point', coordinates },
    approvalStatus: 'active',
    reviewedAt: new Date(),
    reviewedBy: req.user._id,
  });

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_CREATED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 201, 'Store created', {
    store,
    ownerCreated: tempPassword !== null,
    tempPassword,
  });
});

export const getOne = asyncHandler(async (req, res) => {
  const store = await Restaurant.findById(req.params.id)
    .select('+liveActivityEnabled')
    .populate('ownerId', 'name email phone')
    .lean();
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');
  // Live customer activity: this store's own switch (unset = off) and whether the server-wide
  // LIVE_ACTIVITY_ENABLED is on, so the store page can say when a choice has no effect yet.
  store.liveActivityEnabled = Boolean(store.liveActivityEnabled);
  sendSuccess(res, 200, 'Store', { store, liveActivity: { serverEnabled: isLiveActivityEnabled() } });
});

// PATCH /api/admin/stores/:id/live-activity — turn live customer activity on or off for this
// store (services/liveActivityAccess.service.js). Audit-logged.
const liveActivitySchema = z.object({ enabled: z.boolean() }).strict();

export const updateLiveActivity = asyncHandler(async (req, res) => {
  const result = liveActivitySchema.safeParse(req.body ?? {});
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'enabled must be true or false', result.error.flatten());
  }
  const liveActivity = await setRestaurantLiveActivity({
    restaurantId: req.params.id,
    enabled: result.data.enabled,
    adminId: req.user._id,
  });
  sendSuccess(res, 200, liveActivity.enabled ? 'Live customer activity turned on' : 'Live customer activity turned off', {
    liveActivity,
  });
});

export const approve = asyncHandler(async (req, res) => {
  const store = await Restaurant.findByIdAndUpdate(
    req.params.id,
    // rejectionReason is cleared, not left behind: approving is the resolution of whatever
    // the earlier rejection said, and a live store carrying "your FSSAI licence is
    // unreadable" is one unguarded read away from being shown that as if it still applied.
    {
      $set: {
        approvalStatus: 'active',
        reviewedAt: new Date(),
        reviewedBy: req.user._id,
        rejectionReason: null,
      },
    },
    { new: true }
  );
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_APPROVED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 200, 'Store approved', { store });
});

const rejectSchema = z.object({ reason: z.string().min(1) });

export const reject = asyncHandler(async (req, res) => {
  const result = rejectSchema.safeParse(req.body);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid reject data', result.error.flatten());
  }
  const { reason } = result.data;

  const store = await Restaurant.findByIdAndUpdate(
    req.params.id,
    {
      $set: {
        approvalStatus: 'rejected',
        rejectionReason: reason,
        reviewedAt: new Date(),
        reviewedBy: req.user._id,
      },
    },
    { new: true }
  );
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_REJECTED',
    targetType: 'restaurant',
    targetId: store._id,
    metadata: { reason },
  });

  sendSuccess(res, 200, 'Store rejected', { store });
});

export const suspend = asyncHandler(async (req, res) => {
  const store = await Restaurant.findById(req.params.id);
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');
  if (store.approvalStatus !== 'active') {
    throw new ApiError(400, 'INVALID_STATE', 'Only active stores can be suspended');
  }
  store.approvalStatus = 'suspended';
  await store.save();

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_SUSPENDED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 200, 'Store suspended', { store });
});

export const reactivate = asyncHandler(async (req, res) => {
  const store = await Restaurant.findById(req.params.id);
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');
  if (store.approvalStatus !== 'suspended') {
    throw new ApiError(400, 'INVALID_STATE', 'Only suspended stores can be reactivated');
  }
  store.approvalStatus = 'active';
  await store.save();

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_REACTIVATED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 200, 'Store reactivated', { store });
});

export const update = asyncHandler(async (req, res) => {
  const data = {};
  for (const field of UPDATABLE_FIELDS) {
    if (req.body[field] !== undefined) data[field] = req.body[field];
  }

  // Held to the same rules as creating a store: delivery fields in range (a negative radius
  // used to be saved, then read as "unset" — the full 25 km) and well-formed opening hours.
  for (const field of ['delivery', 'operatingHours']) {
    if (data[field] === undefined) continue;
    const checked = createSchema.shape[field].safeParse(data[field]);
    if (!checked.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', `Invalid ${field === 'delivery' ? 'delivery charges' : 'opening hours'}`, checked.error.flatten());
    }
    data[field] = checked.data;
  }

  // The fields an admin types by hand, against the same rules as the owner's store settings
  // (a 10-digit "pincode" used to be saved). Blank optional values stay allowed, so a store
  // created with gaps can still be edited.
  const typed = [
    ['name', data.name],
    ['email', data.email],
    ['phone', data.phone],
    ['description', data.description],
    ['address.pincode', data.address?.pincode],
  ];
  const fieldErrors = {};
  // Only values that changed: the edit forms send every field back, and a store saved before
  // these checks (a pincode with a space, a phone with +91) must still accept other edits.
  const before = await Restaurant.findById(req.params.id).select('name email phone description address.pincode').lean();
  const stored = (path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), before);
  for (const [path, value] of typed) {
    if (value === undefined || (path !== 'name' && String(value).trim() === '')) continue;
    if (before && value === stored(path)) continue;
    const message = validateField(getStoreSettingsField(path), value);
    if (message) fieldErrors[path] = message;
  }
  // Business settings: the whole object comes back on every save, so only values that
  // changed are checked — a store with an old, malformed value can still be edited otherwise.
  const SETTINGS_CHECKED = ['legalEntityType', 'ownerName', 'panNumber', 'gstLegalName', 'healthPermitId', 'registrationNo'];
  if (data.settings && typeof data.settings === 'object' && SETTINGS_CHECKED.some((k) => Object.hasOwn(data.settings, k))) {
    const current = await Restaurant.findById(req.params.id).select('settings').lean();
    for (const key of SETTINGS_CHECKED) {
      const value = data.settings[key];
      if (value === undefined || value === null || String(value).trim() === '' || value === current?.settings?.[key]) continue;
      const message = validateField(getStoreSettingsField(`settings.${key}`), value);
      if (message) fieldErrors[`settings.${key}`] = message;
    }
  }
  // Partner names (config/storeSettings.config.js): up to 4, only for a partnership — cleaned
  // here and cleared for any other legal entity type.
  if (data.settings && typeof data.settings === 'object' && (Object.hasOwn(data.settings, 'partnerNames') || Object.hasOwn(data.settings, 'legalEntityType'))) {
    const current = await Restaurant.findById(req.params.id).select('settings.legalEntityType settings.partnerNames').lean();
    const entity = data.settings.legalEntityType ?? current?.settings?.legalEntityType;
    const raw = Object.hasOwn(data.settings, 'partnerNames') ? data.settings.partnerNames : current?.settings?.partnerNames ?? [];
    const names = Array.isArray(raw) ? raw.map((n) => String(n ?? '').trim()).filter(Boolean) : raw;
    if (entity === 'Partnership') {
      const field = effectiveField(getStoreSettingsField('settings.partnerNames'), { settings: { legalEntityType: entity } });
      const message = validateField(field, names);
      if (message) fieldErrors['settings.partnerNames'] = message;
      else data.settings.partnerNames = names;
    } else {
      data.settings.partnerNames = [];
    }
  }
  if (Object.keys(fieldErrors).length) {
    throw new ApiError(400, 'VALIDATION_ERROR', Object.values(fieldErrors)[0], { fieldErrors });
  }

  // The same rule the owner's store-settings form is held to: a GST-registered restaurant
  // must carry a valid GSTIN. Checked against the store as it would be after this update, so
  // switching the flag on without a number (or clearing the number) is refused.
  if (data.gstRegistered !== undefined && typeof data.gstRegistered !== 'boolean') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'gstRegistered must be true or false');
  }
  if (data.settings !== undefined && (data.settings === null || typeof data.settings !== 'object' || Array.isArray(data.settings))) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'settings must be an object');
  }
  const sendsGstNumber = data.settings != null && Object.hasOwn(data.settings, 'gstNumber');
  if (data.gstRegistered !== undefined || sendsGstNumber) {
    const current = await Restaurant.findById(req.params.id).select('gstRegistered settings.gstNumber').lean();
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Store not found');
    const after = {
      gstRegistered: data.gstRegistered ?? current.gstRegistered,
      settings: { gstNumber: sendsGstNumber ? data.settings.gstNumber : current.settings?.gstNumber },
    };
    const field = effectiveField(getStoreSettingsField('settings.gstNumber'), after);
    const message = validateField(field, after.settings.gstNumber);
    if (message) {
      throw new ApiError(400, 'VALIDATION_ERROR', message, { fieldErrors: { 'settings.gstNumber': message } });
    }
  }

  // Address changed — re-geocode so the map point follows it instead of staying on the old
  // premises (or on [0, 0] for a store created before creation geocoded). Best-effort, like
  // the owner portal's edit: a geocoder outage must not block an admin fixing a typo, and the
  // existing point stays until a lookup succeeds.
  if (data.address) {
    const coords = await geocodeAddress(data.address);
    if (coords) data.location = { type: 'Point', coordinates: coords };
  }

  // `settings` is merged key by key, never replaced whole: an edit that sends only some
  // settings must not wipe the rest (the GSTIN of a GST-registered store among them, which
  // would slip past the check above).
  const update = { ...data };
  // Recorded as an explicit decision, so scripts/backfillGstRegistered.js never overrides it.
  if (data.gstRegistered !== undefined) {
    update.gstRegisteredSource = 'admin';
    update.gstRegisteredSetAt = new Date();
  }
  if (data.settings) {
    delete update.settings;
    for (const [key, value] of Object.entries(data.settings)) update[`settings.${key}`] = value;
  }

  const store = await Restaurant.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');
  sendSuccess(res, 200, 'Store updated', { store });
});

// PATCH /api/admin/stores/:id/location
//
// The map point, on its own. A restaurant that is approved, active and correctly addressed
// is still invisible to every customer if its point is wrong, and until now there was no
// way for an admin to SEE that, let alone fix it — the store profile showed the street,
// city, state and pincode, and never the coordinates those had been turned into. That is
// how a Hazaribagh restaurant sat at [0, 0] off the coast of West Africa, "active" and
// unreachable, with nobody able to tell why.
//
// Two ways to fix one: send explicit `coordinates` (an admin reading a pin off a map), or
// send nothing and have the stored address re-geocoded. Unlike the address-edit path this
// is NOT best-effort — an admin who pressed this button is asking whether the lookup
// works, so a failure is a 400 that says so rather than a 200 that changed nothing.
const locationSchema = z.object({
  // [longitude, latitude], each inside its real range.
  coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]).optional(),
});

export const updateLocation = asyncHandler(async (req, res) => {
  const result = locationSchema.safeParse(req.body ?? {});
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid coordinates', result.error.flatten());
  }

  const store = await Restaurant.findById(req.params.id).select('address location name');
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  const coordinates = await resolveRestaurantCoordinates({
    address: store.address,
    coordinates: result.data.coordinates,
  });

  const updated = await Restaurant.findByIdAndUpdate(
    req.params.id,
    { $set: { location: { type: 'Point', coordinates } } },
    { new: true }
  );

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_LOCATION_UPDATED',
    targetType: 'restaurant',
    targetId: store._id,
    metadata: { coordinates, source: result.data.coordinates ? 'manual' : 'geocoded' },
  });

  sendSuccess(res, 200, 'Store location updated', { store: updated });
});

const noteSchema = z.object({ note: z.string().min(1) });

export const addNote = asyncHandler(async (req, res) => {
  const result = noteSchema.safeParse(req.body);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid note data', result.error.flatten());
  }
  const { note } = result.data;

  const store = await Restaurant.findByIdAndUpdate(
    req.params.id,
    { $push: { adminNotes: { note, addedBy: req.user._id, addedAt: new Date() } } },
    { new: true }
  );
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_NOTE_ADDED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 200, 'Note added', { store });
});

// Streams the document to the reviewing admin. Same reasoning as the owner-side endpoint
// (services/restaurantDocument.service.js): a Cloudinary delivery URL is public to whoever
// holds it, refuses to serve PDFs on this account, and would hand a reviewer a download
// prompt instead of a preview.
export const getDocumentFile = asyncHandler(async (req, res) => {
  const store = await Restaurant.findById(req.params.id).select('documents');
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  const doc = store.documents?.id(req.params.docId);
  if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found');

  await streamDocument(doc, res);
});

const verifyDocumentSchema = z.object({ status: z.enum(['verified', 'rejected']) });

export const verifyDocument = asyncHandler(async (req, res) => {
  const result = verifyDocumentSchema.safeParse(req.body);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid document status', result.error.flatten());
  }
  const { status } = result.data;

  const updateResult = await Restaurant.updateOne(
    { _id: req.params.id, 'documents._id': req.params.docId },
    { $set: { 'documents.$.status': status } }
  );
  if (updateResult.matchedCount === 0) {
    throw new ApiError(404, 'NOT_FOUND', 'Store or document not found');
  }
  sendSuccess(res, 200, 'Document status updated', null);
});

export const remove = asyncHandler(async (req, res) => {
  const store = await Restaurant.findByIdAndUpdate(
    req.params.id,
    { $set: { isActive: false } },
    { new: true }
  );
  if (!store) throw new ApiError(404, 'NOT_FOUND', 'Store not found');

  await logActivity({
    adminId: req.user._id,
    action: 'STORE_REMOVED',
    targetType: 'restaurant',
    targetId: store._id,
  });

  sendSuccess(res, 200, 'Store deactivated', { store });
});
