// Rider KYC documents and the food safety fee. Client decisions of 2026-12-10:
//   - approval needs Aadhaar, driving licence, vehicle RC and selfie verified; insurance is an
//     optional upload (no expiry tracking);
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

export const REQUIRED_DOCUMENT_TYPES = Object.freeze(['aadhar_card', 'driving_license', 'vehicle_rc', 'profile_photo']);
export const OPTIONAL_DOCUMENT_TYPES = Object.freeze(['insurance_document']);

export const DOCUMENT_LABELS = Object.freeze({
  aadhar_card: 'Aadhaar / Voter ID',
  driving_license: 'Driving licence',
  vehicle_rc: 'Vehicle RC',
  insurance_document: 'Insurance document',
  profile_photo: 'Selfie',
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
