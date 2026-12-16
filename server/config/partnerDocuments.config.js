// Rider KYC documents and the food safety fee. Client decisions of 2026-12-10 and 2026-12-16:
//   - approval needs every REQUIRED document verified. By default that is Aadhaar and the selfie;
//     driving licence, vehicle RC and insurance are optional uploads (no expiry tracking). An
//     admin can make any document required or optional for one rider
//     (DeliveryPartner.documentRequirements);
//   - a rejected optional document never blocks or pauses the rider (they are told the reason and
//     can upload a new one);
//   - when a required document of an approved rider is rejected, the rider keeps working and gets
//     3 working days (Monday–Saturday) to upload a new one; after that they go offline until they
//     do. A re-upload lets them keep working while it is checked;
//   - every rider pays a ₹1,000 food safety fee before they can go online (in the app, or in
//     cash/UPI that the admin records).

import { env } from './env.js';

export const DOCUMENT_FIELD_TYPES = Object.freeze({
  aadharCard: 'aadhar_card',
  drivingLicense: 'driving_license',
  vehicleRc: 'vehicle_rc',
  insuranceDocument: 'insurance_document',
  profilePhoto: 'profile_photo',
});

export const DOCUMENT_TYPES = Object.freeze(Object.values(DOCUMENT_FIELD_TYPES));

// Required for every rider unless an admin overrides it for that rider.
export const DEFAULT_REQUIRED_DOCUMENT_TYPES = Object.freeze(['aadhar_card', 'profile_photo']);

export const DOCUMENT_LABELS = Object.freeze({
  aadhar_card: 'Aadhaar / Voter ID',
  driving_license: 'Driving licence',
  vehicle_rc: 'Vehicle RC',
  insurance_document: 'Insurance document',
  profile_photo: 'Selfie',
});

const overrideOf = (partner, type) => {
  const value = partner?.documentRequirements?.[type];
  return typeof value === 'boolean' ? value : null;
};

/**
 * Whether `type` is required for this rider: the admin's per-rider choice
 * (partner.documentRequirements[type] = true / false) or, when unset, the default.
 */
export const isDocumentRequired = (partner, type) =>
  overrideOf(partner, type) ?? DEFAULT_REQUIRED_DOCUMENT_TYPES.includes(type);

/** This rider's required document types, in the standard order. */
export const requiredDocumentTypes = (partner) => DOCUMENT_TYPES.filter((type) => isDocumentRequired(partner, type));

/**
 * Every document type, whether it is required for this rider and where that comes from:
 * [{ type, label, required, source: 'default' | 'admin', defaultRequired }].
 */
export const documentRequirementList = (partner) =>
  DOCUMENT_TYPES.map((type) => {
    const override = overrideOf(partner, type);
    const defaultRequired = DEFAULT_REQUIRED_DOCUMENT_TYPES.includes(type);
    return {
      type,
      label: DOCUMENT_LABELS[type],
      required: override ?? defaultRequired,
      source: override === null ? 'default' : 'admin',
      defaultRequired,
    };
  });

// Working days a rider has to replace a rejected required document. Sunday is not a working day.
export const REUPLOAD_WORKING_DAYS = 3;
export const NON_WORKING_WEEKDAYS = Object.freeze([0]); // 0 = Sunday

// Food safety fee. RIDER_SECURITY_FEE_REQUIRED=false turns the "pay before going online" rule off
// (e.g. while riders are told about it); the fee can still be paid and recorded.
export const RIDER_FEE_PAISE = 100000;
let feeRequiredOverride; // tests only
export const isRiderFeeRequired = () => feeRequiredOverride ?? env.RIDER_SECURITY_FEE_REQUIRED !== false;
export const __setRiderFeeRequiredForTests = (value) => {
  feeRequiredOverride = value;
};
