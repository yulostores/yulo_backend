// Fixed lists and prices behind the super admin's Transactions page (Inward / Outward / Cash in
// hand). Client answers of 11 Dec 2026 ("Transactions page final answers").

// Manual money entries the super admin makes (models/FinanceEntry.js).
export const ENTRY_KINDS = ['expense', 'gst_payment', 'money_received', 'bank_correction', 'opening_balance'];

// Expense categories. 'product' is shown as its own Outward line ("Product cost").
export const EXPENSE_CATEGORIES = {
  product: 'Product cost',
  salary: 'Salary',
  rent: 'Rent',
  marketing: 'Marketing',
  software: 'Software',
  utilities: 'Electricity & internet',
  travel: 'Travel',
  other: 'Other',
};

// Money reaching Yulo outside Razorpay (Q24).
export const MONEY_RECEIVED_SOURCES = {
  seller_transfer: 'Seller bank transfer',
  rider_cash: 'Rider cash deposit',
  owner_investment: 'Owner investment',
  other: 'Other',
};

export const ENTRY_MODES = ['bank', 'upi', 'cash', 'cheque', 'other'];

// Restaurant ledger debits the super admin makes from the payouts screen (Q11, Q14).
export const PENALTY_CATEGORIES = {
  late_preparation: 'Late preparation',
  restaurant_cancelled: 'Order cancelled by restaurant',
  wrong_or_missing_item: 'Wrong or missing item',
  quality_complaint: 'Food quality complaint',
  policy_violation: 'Policy violation',
  other: 'Other',
};

// One Product QR code stand: ₹250 + 18% GST, taken from the restaurant's payout (Q14).
export const QR_STAND_PRICE_PAISE = 25_000;
export const QR_STAND_GST_PERCENT = 18;
export const MAX_QR_STANDS = 100;

// GST inside Yulo's own fees that are charged GST-inclusive (application fees, rider fee).
export const FEE_GST_PERCENT = 18;
