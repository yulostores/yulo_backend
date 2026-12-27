// How far a customer can SEE, and how far a restaurant's food actually TRAVELS.
//
// These are two different questions and they used to be answered by one number, which is
// what made newly-added restaurants invisible:
//
//   * DISCOVERY — "which restaurants appear in my app at all". Platform-wide, one radius for
//     everybody, the thing the customer means by "restaurants near me".
//   * DELIVERY  — "can this restaurant bring food to my pin". Once a per-restaurant radius;
//     now one platform radius (DELIVERY_RADIUS_KM below), equal to discovery.
//
// Before this split, the list WAS the delivery check: a restaurant only appeared if the
// customer was inside its own radius. Since `delivery.radiusKm` is optional on every form
// that creates a restaurant (owner sign-up, the admin console's Add Store), every new store
// fell back to the 5 km default and vanished for anyone further out — with nothing anywhere
// to say why. Discovery is now its own radius, and the per-restaurant zone only decides
// whether the card says "delivers here", never whether it is listed.

// The customer's browse radius: every live restaurant within this many kilometres is listed,
// nearest first. Also bounds the $geoNear candidate scan.
export const DISCOVERY_RADIUS_KM = 25;

// How far every restaurant delivers. A platform rule, the same for all restaurants: they no
// longer set their own delivery radius (the Store Settings "Delivery logistics" card was
// removed). Equal to the discovery radius, so every restaurant a customer can see delivers to
// them — "listed" and "deliverable" can never disagree.
export const DELIVERY_RADIUS_KM = DISCOVERY_RADIUS_KM;

// How far from a RESTAURANT we look for a rider to offer a pickup to. A platform policy,
// not a restaurant setting: it is about how far a rider will ride to collect an order, which
// has nothing to do with how far that restaurant is willing to send food afterwards.
//
// Deliberately smaller than DELIVERY_RADIUS_KM: reusing the 25 km delivery area here would
// offer pickups to riders 25 km from the kitchen.
export const PARTNER_PICKUP_SEARCH_RADIUS_KM = 7;

// "Does THIS restaurant deliver to the pin?" as an aggregation expression, against the
// `distanceMeters` $geoNear writes. Returned on every listed restaurant as `deliversToPin`
// so a card can say "too far to deliver" instead of the restaurant simply not existing.
export const DELIVERS_TO_PIN_EXPR = Object.freeze({
  $lte: ['$distanceMeters', DELIVERY_RADIUS_KM * 1000],
});
