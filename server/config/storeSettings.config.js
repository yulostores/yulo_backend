// The store-settings form's field contract, in one place.
//
// Which fields exist, what they're labelled, which of them an owner *must* fill in before
// a save is accepted, and the shape each value has to take — all of it lives here and
// nowhere else. Two consumers read it:
//
//   * controllers/owner/settings.controller.js enforces it on PATCH /owner/:rId/settings,
//     so the rule holds for anyone holding the owner's token, not just the form.
//   * GET /api/owner/settings-requirements serves it to the restaurant portal, which
//     renders the labels, the required markers, the dropdown options and the input limits
//     from it and re-runs the same checks client-side for instant feedback.
//
// That second consumer is why the rules are declarative data rather than a zod schema: a
// schema can only answer yes/no on the server, while this can also *describe* itself over
// the wire, so the portal never has to keep its own copy of a label, a pattern or a list
// of options in sync with this file.

import { ALLOWED_IMAGE_MIME_TYPES } from '../middleware/upload.js';
import { MAX_DELIVERY_RADIUS_KM } from './delivery.config.js';

// Indian company classifications — from company law, not from our data, so there is no
// collection to derive them from (unlike cuisines, see controllers/cuisine.controller.js).
export const LEGAL_ENTITY_TYPES = [
  'Sole proprietorship',
  'Partnership',
  'Private Limited',
  'Public Limited',
  'NGO',
  'AOP/BOI',
];

// A partnership firm lists at most this many partners in its business details.
export const MAX_PARTNERS = 4;

// The `day` enum on models/Restaurant.js's operatingHours, in the order the week reads.
export const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

export const DEFAULT_OPEN_TIME = 900;   // 09:00, as the HHMM integer the model stores
export const DEFAULT_CLOSE_TIME = 2200; // 22:00

// A single ceiling across both brand images — multer has no per-field limit, so
// routes/owner/settings.routes.js passes this to uploadFields and the portal checks a pick
// against it before spending an upload round trip on a file the server will refuse.
export const BRAND_IMAGE_FIELDS = ['logo', 'banner'];
export const BRAND_IMAGE_MAX_MB = 5;

export const EARLIEST_ESTABLISHED_YEAR = 1800; // Restaurant.establishedYear has `min: 1800`

// Patterns are strings, not RegExp literals, because they travel to the browser as JSON
// and are compiled there with `new RegExp` — the source has to stay portable between the
// two. The phone rule is the platform-wide one (routes/auth.routes.js).
const EMAIL_PATTERN = '^[^\\s@]+@[^\\s@]+\\.[A-Za-z]{2,}$';
const PHONE_PATTERN = '^[0-9]{10}$';
const PINCODE_PATTERN = '^[1-9][0-9]{5}$';
const PAN_PATTERN = '^[A-Z]{5}[0-9]{4}[A-Z]$';
// GSTIN: 2-digit state code, the holder's PAN, entity number, 'Z', checksum character.
export const GSTIN_PATTERN = '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$';
// A web address, with or without http(s)://. The storefront renders it as a link, so
// anything that isn't one ("javascript:…", free text) is refused.
const WEBSITE_PATTERN = '^(https?://)?[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+(:[0-9]{1,5})?([/?#][^\\s]*)?$';
// Delivery money is in rupees; past these it is a typo, not a price.
export const MAX_DELIVERY_CHARGE = 1000;
export const MAX_FREE_DELIVERY_THRESHOLD = 100000;

// Every field the store-settings screen edits, addressed by its path in the PATCH payload
// (which is also its path on the Restaurant document). `section` is the card it sits in;
// `onCreate` marks the subset POST /owner/restaurants accepts, so the "Add Your
// Restaurant" step can be built from this list too instead of repeating it.
//
// `wide` / `createWide` say the field takes the full width of its two-column card, in the
// settings form and in the create step respectively — the two disagree (the city sits
// beside the state/PIN pair in one and above it in the other), which is why they are two
// flags and not one.
export const STORE_SETTINGS_FIELDS = [
  {
    path: 'name',
    createWide: true,
    label: 'Restaurant Name',
    section: 'profile',
    type: 'text',
    required: true,
    onCreate: true,
    minLength: 2,
    maxLength: 120,
    placeholder: 'Your restaurant name',
  },
  {
    path: 'cuisineTypes',
    label: 'Cuisine Types',
    section: 'profile',
    type: 'tags',
    required: false,
    maxItems: 20,
    itemMaxLength: 40,
  },
  {
    path: 'email',
    label: 'Business Email',
    section: 'profile',
    type: 'email',
    required: true,
    maxLength: 160,
    pattern: EMAIL_PATTERN,
    patternMessage: 'Enter a valid business email, e.g. contact@yourrestaurant.com',
    placeholder: 'contact@yourrestaurant.com',
    help: "Your restaurant's own email — where Yulo sends orders, statements and review updates.",
  },
  {
    path: 'phone',
    label: 'Phone Number',
    section: 'profile',
    type: 'tel',
    required: true,
    digitsOnly: true,
    maxLength: 10,
    pattern: PHONE_PATTERN,
    patternMessage: 'Enter a valid 10-digit phone number',
    placeholder: '9876543210',
  },
  {
    path: 'website',
    label: 'Website',
    section: 'profile',
    type: 'url',
    required: false,
    maxLength: 200,
    pattern: WEBSITE_PATTERN,
    patternMessage: 'Enter a web address, e.g. https://example.com',
    placeholder: 'https://example.com',
  },
  {
    path: 'establishedYear',
    label: 'Established Year',
    section: 'profile',
    type: 'number',
    required: false,
    digitsOnly: true,
    maxLength: 4,
    min: EARLIEST_ESTABLISHED_YEAR,
    // `max` is filled in per request by buildStoreSettingsRequirements — "this year" is not
    // a constant, and a hardcoded one starts rejecting valid input next January.
    integer: true,
    placeholder: '1998',
  },
  {
    path: 'description',
    wide: true,
    label: 'Description',
    section: 'profile',
    type: 'text',
    required: false,
    maxLength: 500,
    placeholder: 'What your restaurant is known for',
  },
  {
    path: 'address.street',
    wide: true,
    createWide: true,
    label: 'Street',
    section: 'profile',
    type: 'text',
    required: true,
    onCreate: true,
    minLength: 3,
    maxLength: 200,
    placeholder: '12 Main Road',
  },
  {
    path: 'address.city',
    createWide: true,
    label: 'City',
    section: 'profile',
    type: 'text',
    required: true,
    onCreate: true,
    minLength: 2,
    maxLength: 80,
    placeholder: 'Delhi',
  },
  {
    path: 'address.state',
    label: 'State',
    section: 'profile',
    type: 'text',
    required: true,
    onCreate: true,
    minLength: 2,
    maxLength: 80,
    placeholder: 'Delhi',
  },
  {
    path: 'address.pincode',
    label: 'PIN Code',
    section: 'profile',
    type: 'text',
    required: true,
    onCreate: true,
    digitsOnly: true,
    maxLength: 6,
    pattern: PINCODE_PATTERN,
    patternMessage: 'Enter a valid 6-digit PIN code',
    placeholder: '110001',
  },

  // ── Business details — all three required. They name the legal entity the store trades
  // as, which is what admin reviews the application against.
  {
    path: 'settings.legalEntityType',
    label: 'Legal Entity Type',
    section: 'business',
    type: 'select',
    required: true,
    options: LEGAL_ENTITY_TYPES,
    placeholder: 'Select type',
  },
  // A partnership names its partners — up to 4. Only shown (and required) while the legal entity
  // type is Partnership (`showWhen` / `requiredWhen`); for any other type it is cleared on save.
  {
    path: 'settings.partnerNames',
    wide: true,
    label: 'Partner Names',
    section: 'business',
    type: 'tags',
    required: false,
    maxItems: MAX_PARTNERS,
    itemMaxLength: 120,
    help: `The name of each partner in the firm — up to ${MAX_PARTNERS}.`,
    showWhen: { path: 'settings.legalEntityType', equals: 'Partnership' },
    requiredWhen: {
      path: 'settings.legalEntityType',
      equals: 'Partnership',
      rules: { requiredMessage: "Add at least one partner's name" },
    },
  },
  {
    path: 'settings.ownerName',
    label: 'Owner Name',
    section: 'business',
    type: 'text',
    required: true,
    minLength: 2,
    maxLength: 120,
    placeholder: 'Full name',
  },
  {
    path: 'settings.panNumber',
    wide: true,
    label: 'Tax Identifier (PAN)',
    section: 'business',
    type: 'text',
    required: true,
    transform: 'uppercase',
    maxLength: 10,
    pattern: PAN_PATTERN,
    patternMessage: 'Enter a valid PAN, e.g. ABCDE1234F',
    placeholder: 'ABCDE1234F',
  },

  // ── Licenses & tax — optional here; the scans behind them are reviewed separately
  // (POST /owner/:rId/documents).
  //
  // Optional on its own — but mandatory, and checked as a real GSTIN, once the restaurant says
  // it is GST-registered (the `gstRegistered` toggle below). `requiredWhen` carries the extra
  // rules that switch on; see effectiveField. Kept conditional rather than adding the pattern
  // outright so a restaurant holding a legacy, non-standard number that is NOT registered can
  // still save the rest of its form.
  {
    path: 'settings.gstNumber',
    wide: true,
    label: 'GST Number',
    section: 'licenses',
    type: 'text',
    required: false,
    transform: 'uppercase',
    maxLength: 15,
    placeholder: '27AAPFU0939F1ZV',
    requiredWhen: {
      path: 'gstRegistered',
      equals: true,
      rules: {
        requiredMessage: 'GST Number is required for a GST-registered restaurant',
        pattern: GSTIN_PATTERN,
        patternMessage: 'Enter a valid 15-character GSTIN, e.g. 27AAPFU0939F1ZV',
      },
    },
  },
  // The legal name behind the GSTIN — what Yulo's invoices to the restaurant are billed to.
  // Customers never see it: their bills carry the store's brand name. Required alongside the
  // GST number once the restaurant is GST-registered.
  {
    path: 'settings.gstLegalName',
    wide: true,
    label: 'Registered Business Name (as on GST)',
    section: 'licenses',
    type: 'text',
    required: false,
    minLength: 2,
    maxLength: 120,
    placeholder: 'AR Trading',
    help: "The legal name on your GST registration. Yulo's tax invoices to you use this name; your customers' bills keep showing your store name.",
    requiredWhen: {
      path: 'gstRegistered',
      equals: true,
      rules: { requiredMessage: 'Registered business name is required for a GST-registered restaurant' },
    },
  },
  {
    path: 'settings.healthPermitId',
    label: 'FSSAI License No.',
    section: 'licenses',
    type: 'text',
    required: false,
    maxLength: 40,
    placeholder: 'H-992-B',
  },
  {
    path: 'settings.licenseExpiry',
    label: 'FSSAI Expiry Date',
    section: 'licenses',
    type: 'date',
    required: false,
  },
  {
    path: 'settings.registrationNo',
    label: 'Trade License No.',
    section: 'licenses',
    type: 'text',
    required: false,
    maxLength: 40,
    placeholder: 'REG-9912002',
  },
  {
    path: 'settings.tradeLicenseExpiry',
    label: 'Trade License Expiry',
    section: 'licenses',
    type: 'date',
    required: false,
  },

  // ── Tax status. Its own section so a portal that predates it simply doesn't render it.
  // Whether food GST is charged on this restaurant's orders, and whether the GST number above
  // is mandatory.
  {
    path: 'gstRegistered',
    label: 'GST registered',
    section: 'tax',
    type: 'toggle',
    required: false,
    help: 'Turn on if this restaurant is registered for GST. Food GST is then charged on its orders, and the GST number becomes mandatory.',
  },

  // ── Delivery logistics. The zod schema on PATCH /settings/delivery is built from these
  // same bounds — see routes/owner/settings.routes.js.
  {
    path: 'delivery.radiusKm',
    label: 'Radius (km)',
    section: 'delivery',
    type: 'number',
    required: false,
    min: 0,
    // The platform ceiling itself, not the 100 this used to allow. Accepting a number the
    // platform then silently clamps is worse than rejecting it: an owner who saved 50 km
    // believed they were reaching 50 km, saw the value persisted, and had no way to learn
    // that everything past the ceiling was never served.
    max: MAX_DELIVERY_RADIUS_KM,
    step: 0.5,
    help: `How far you will actually deliver, up to ${MAX_DELIVERY_RADIUS_KM} km. Leave it blank to deliver anywhere customers can see you; they can see you up to ${MAX_DELIVERY_RADIUS_KM} km away either way.`,
  },
  {
    path: 'delivery.baseCharge',
    label: 'Base Charge (₹)',
    section: 'delivery',
    type: 'number',
    required: false,
    min: 0,
    max: MAX_DELIVERY_CHARGE,
  },
  {
    path: 'delivery.freeThreshold',
    label: 'Free Delivery Above (₹)',
    section: 'delivery',
    type: 'number',
    required: false,
    min: 0,
    max: MAX_FREE_DELIVERY_THRESHOLD,
    placeholder: 'Leave blank for none',
  },
  {
    path: 'delivery.estimatedMinutes',
    label: 'Estimated Time (min)',
    section: 'delivery',
    type: 'number',
    required: false,
    min: 0,
    max: 24 * 60,
    integer: true,
  },

  // ── Dine-in billing.
  {
    path: 'settings.serviceChargeAmount',
    label: 'Service charge (₹ per table bill)',
    section: 'billing',
    type: 'number',
    required: false,
    min: 0,
    max: 5000,
    step: 1,
    placeholder: '0',
    help: 'A fixed amount added to every dine-in table bill. 0 = no service charge. You can remove it from any single bill in Bills.',
  },

  // ── Brand assets. Not form values — the limits are what the portal validates a pick
  // against, and they mirror the multer config these same constants configure.
  {
    path: 'logo',
    label: 'Store Logo',
    section: 'brand',
    type: 'image',
    required: false,
    hint: `Square, 512 × 512 px recommended (at least 200 × 200) · JPG, PNG or WebP · max ${BRAND_IMAGE_MAX_MB} MB`,
  },
  {
    path: 'bannerImage',
    label: 'Banner Image',
    section: 'brand',
    type: 'image',
    required: false,
    hint: `1920 × 1080 px recommended (16:9) · max ${BRAND_IMAGE_MAX_MB} MB`,
  },
];

export const DELIVERY_FIELDS = STORE_SETTINGS_FIELDS.filter((f) => f.section === 'delivery');

const fieldsByPath = new Map(STORE_SETTINGS_FIELDS.map((f) => [f.path, f]));
export const getStoreSettingsField = (path) => fieldsByPath.get(path);

// Reads `address.city` out of { address: { city } }. Mongoose subdocuments answer to
// property access the same way plain objects do, so this works on a hydrated document.
export const getByPath = (obj, path) =>
  path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

// One rule engine, applied to one field. The restaurant portal carries a line-for-line twin
// of this (src/lib/fieldRules.js) so the message an owner sees while typing is the same one
// the server would answer with.
export const validateField = (field, rawValue) => {
  const value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  const isEmpty =
    value === undefined ||
    value === null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0);

  if (isEmpty) {
    return field.required ? field.requiredMessage ?? `${field.label} is required` : null;
  }

  if (field.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return `${field.label} must be a number`;
    if (field.integer && !Number.isInteger(n)) return `${field.label} must be a whole number`;
    if (field.min !== undefined && n < field.min) return `${field.label} must be ${field.min} or more`;
    if (field.max !== undefined && n > field.max) return `${field.label} must be ${field.max} or less`;
    return null;
  }

  if (field.type === 'tags') {
    if (!Array.isArray(value)) return `${field.label} must be a list`;
    if (field.maxItems && value.length > field.maxItems) return `${field.label}: at most ${field.maxItems}`;
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) return `${field.label} must be text`;
      if (field.itemMaxLength && item.trim().length > field.itemMaxLength) {
        return `Each of ${field.label.toLowerCase()} must be at most ${field.itemMaxLength} characters`;
      }
    }
    return null;
  }

  if (field.type === 'date') {
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? `Enter a valid date for ${field.label}` : null;
  }

  // A text rule can't be checked on a number/object — and must not wave it through either
  // (a GSTIN sent as a number would otherwise pass its pattern unchecked).
  if (typeof value !== 'string') {
    const hasTextRules = field.pattern || field.minLength || field.maxLength || field.options;
    return hasTextRules ? `${field.label} must be text` : null;
  }

  if (field.minLength && value.length < field.minLength) {
    return `${field.label} must be at least ${field.minLength} characters`;
  }
  if (field.maxLength && value.length > field.maxLength) {
    return `${field.label} must be at most ${field.maxLength} characters`;
  }
  if (field.pattern && !new RegExp(field.pattern).test(value)) {
    return field.patternMessage ?? `Enter a valid ${field.label.toLowerCase()}`;
  }
  if (field.options && !field.options.includes(value)) {
    return `Choose a ${field.label.toLowerCase()} from the list`;
  }
  return null;
};

// A field's rules as they apply to one particular document: the static descriptor, plus the
// extra rules of its `requiredWhen` when that condition holds (e.g. the GST number once the
// restaurant is GST-registered). Twinned in the portal's fieldRules.js like validateField.
export const effectiveField = (field, doc) => {
  const condition = field.requiredWhen;
  if (!condition || getByPath(doc, condition.path) !== condition.equals) return field;
  return { ...field, required: true, ...condition.rules };
};

// Values compared the way an owner sees them: trimmed text, blank = absent, dates by instant.
const comparable = (v) => {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return null;
    const asDate = /^\d{4}-\d{2}-\d{2}/.test(t) ? new Date(t) : null;
    return asDate && !Number.isNaN(asDate.getTime()) ? asDate.toISOString() : t;
  }
  if (Array.isArray(v)) return v.length ? JSON.stringify(v.map(comparable)) : null;
  return v ?? null;
};
const isBlankValue = (v) => comparable(v) === null;

/**
 * The gate for an edit of an existing restaurant (PATCH /owner/:rId/settings and
 * /restaurant): every field the save CHANGES is checked against its full rules, required or
 * optional; a field it leaves alone only blocks the save when it is required and missing.
 * A value saved in an older format (a GSTIN, a year, a website from before a rule existed)
 * therefore never stops an owner fixing something else — it is checked when it is edited.
 * `paths` limits the check to the fields the endpoint writes; `onlyChanged` skips the
 * required-and-missing check too, for a route that is not the settings form.
 */
export const validateStoreSettingsChanges = (before, after, { paths, onlyChanged = false } = {}) => {
  const fieldErrors = {};
  for (const listed of STORE_SETTINGS_FIELDS) {
    if (paths && !paths.includes(listed.path)) continue;
    const baseField = listed.path === 'establishedYear' ? { ...listed, max: new Date().getFullYear() } : listed;
    const value = getByPath(after, baseField.path);
    const condition = baseField.requiredWhen;
    const changed =
      comparable(getByPath(before, baseField.path)) !== comparable(value) ||
      Boolean(condition && comparable(getByPath(before, condition.path)) !== comparable(getByPath(after, condition.path)));
    let message = null;
    if (changed) message = validateField(effectiveField(baseField, after), value);
    else if (!onlyChanged && baseField.required && isBlankValue(value)) message = validateField(baseField, value);
    if (message) fieldErrors[baseField.path] = message;
  }
  return fieldErrors;
};

// The gate for POST /owner/restaurants, which accepts only the `onCreate` subset —
// checking the rest there would reject an application for details the endpoint has no way
// to receive.
export const validateCreateRestaurant = (doc) => {
  const fieldErrors = {};
  for (const field of STORE_SETTINGS_FIELDS) {
    if (!field.required || !field.onCreate) continue;
    const message = validateField(field, getByPath(doc, field.path));
    if (message) fieldErrors[field.path] = message;
  }
  return fieldErrors;
};

// The requirements document the portal fetches. Assembled per request because
// `establishedYear`'s upper bound is "this year".
export const buildStoreSettingsRequirements = () => ({
  fields: STORE_SETTINGS_FIELDS.map((field) =>
    field.path === 'establishedYear' ? { ...field, max: new Date().getFullYear() } : field
  ),
  hours: {
    days: DAYS,
    defaultOpenTime: DEFAULT_OPEN_TIME,
    defaultCloseTime: DEFAULT_CLOSE_TIME,
    incompleteMessage: 'Set an opening and closing time for every open day',
  },
  brandImage: {
    fields: BRAND_IMAGE_FIELDS,
    maxSizeMB: BRAND_IMAGE_MAX_MB,
    maxBytes: BRAND_IMAGE_MAX_MB * 1024 * 1024,
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    accept: ALLOWED_IMAGE_MIME_TYPES.join(','),
  },
});
