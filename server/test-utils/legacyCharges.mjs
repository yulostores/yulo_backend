// Old orders could carry a restaurant-paid delivery: restaurants once set "free delivery above
// ₹X", and above it the customer paid no delivery fee and the restaurant bore it (paidBy
// 'restaurant'). That setting is gone and computeCustomerCharges never produces it any more, but
// those orders are still in the database and settlements, reports and refunds still read them.
// This turns a freshly priced breakdown into one of those, exactly as the old pricing wrote it,
// so tests (and the settlement demo seed) keep covering them.

import { roundToRupee } from '../utils/money.js';

export const legacyFreeDelivery = (free, charges) => {
  const d = charges.delivery;
  if (!free || !d || d.pending) return charges;
  const subtotalBeforeRoundOff = charges.subtotalBeforeRoundOff - d.customerPays;
  const { rounded: grandTotal, roundOff } = roundToRupee(subtotalBeforeRoundOff);
  const lines = charges.lines
    .filter((l) => l.key !== 'round_off' && l.key !== 'grand_total')
    .map((l) => (l.key === 'delivery_fee' ? { ...l, amountPaise: 0, sublabel: 'Free delivery' } : l));
  if (roundOff !== 0) lines.push({ key: 'round_off', label: 'Round off', amountPaise: roundOff, sublabel: null });
  lines.push({ key: 'grand_total', label: 'To pay', amountPaise: grandTotal, sublabel: null });
  return {
    ...charges,
    delivery: { ...d, paidBy: 'restaurant', customerPays: 0 },
    subtotalBeforeRoundOff,
    roundOff,
    grandTotal,
    lines,
  };
};
