# YuloStores Backend — API Reference

Frontend integration guide for all REST endpoints and WebSocket events.

---

## Table of Contents

 1. [Base URL & Transport](#base-url--transport)
 2. [Authentication](#authentication)
 3. [Response Envelope](#response-envelope)
 4. [Error Codes](#error-codes)
 5. [Rate Limiting](#rate-limiting)
 6. [Public — Auth](#public--auth)
 7. [Public — Restaurants](#public--restaurants)
 8. [Public — Search](#public--search)
 9. [Public — App Config](#public--app-config)
10. [Customer — Profile](#customer--profile)
11. [Customer — Preferences](#customer--preferences)
12. [Customer — Orders](#customer--orders)
13. [Customer — Reviews](#customer--reviews)
14. [Owner — Authentication](#owner--authentication)
15. [Owner — Restaurant Management](#owner--restaurant-management)
16. [Owner — Staff Management](#owner--staff-management)
17. [Owner — Categories & Subcategories](#owner--categories--subcategories)
18. [Owner — Menu Items](#owner--menu-items)
19. [Owner — Tables & QR](#owner--tables--qr)
20. [Owner — Orders (view only)](#owner--orders-view-only)
21. [Owner — Bills](#owner--bills)
22. [Owner — Discounts](#owner--discounts)
23. [Owner — Loyalty Program](#owner--loyalty-program)
24. [Owner — Dashboard](#owner--dashboard)
25. [Owner — Live Monitor](#owner--live-monitor)
26. [Admin](#admin)
27. [Staff — Authentication](#staff--authentication)
28. [Waiter — Tables & Orders](#waiter--tables--orders)
29. [Kitchen — KDS](#kitchen--kds)
30. [Partner — Authentication](#partner--authentication)
31. [WebSocket Events](#websocket-events)
32. [Payments & Pricing (2026-10)](#payments--pricing-2026-10)
33. [Refunds & Cancellations](#refunds--cancellations)
34. [Owner — Bank Account, Ledger & Settlements](#owner--bank-account-ledger--settlements)
35. [Admin — Finance (settings, money views, refunds, settlements, payouts)](#admin--finance-settings-money-views-refunds-settlements-payouts)
36. [Partner — Earnings & Config](#partner--earnings--config)
37. [Razorpay Webhooks](#razorpay-webhooks)

> **Payments update (Oct 2026).** Sections 32–37 describe the payment, refund and settlement
> system. Where an older section below disagrees with them, sections 32–37 are current.

---

## Base URL & Transport

```
http://localhost:3000/api          (development)
https://your-domain.com/api       (production)
```

All request and response bodies are `application/json` unless the endpoint accepts a file upload (`multipart/form-data`).

---

## Authentication

Each portal has its own login endpoint — a token minted by one portal's login is only ever usable for that portal's role, and each login endpoint only accepts credentials for its own role (e.g. an admin account gets `401 INVALID_CREDENTIALS` at `/api/owner/auth/login`, not just a wrong-role error — the account is treated as if it doesn't exist there).

| Portal | Login endpoint | Role |
| --- | --- | --- |
| Customer | `POST /api/auth/login` | `customer` |
| Restaurant Owner | `POST /api/owner/auth/login` | `restaurant_owner` |
| Super Admin | `POST /api/admin/auth/login` | `admin` |

### Customer / Owner / Admin tokens

Each of the three login endpoints above issues the same shape of token pair:

| Token | Where sent | Lifetime |
| --- | --- | --- |
| `accessToken` | `Authorization: Bearer <token>` header | 15 min |
| `refreshToken` | `Set-Cookie: refreshToken=...; HttpOnly; SameSite=Strict` (web); also in the `otp/verify` response body for the customer mobile app | 7 days |

Include the access token on every protected request:

```
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

`POST /api/auth/refresh` and `POST /api/auth/logout` are shared across all three roles — they key off the refresh cookie / access token itself, not off which login endpoint was used.

Each portal gets its **own** refresh cookie, because cookies ignore the port and every portal on one host therefore shares a jar:

| Portal | Cookie |
| --- | --- |
| Customer | `yulo_rt_customer` |
| Restaurant owner | `yulo_rt_owner` |
| Super admin | `yulo_rt_admin` |

So `POST /api/auth/refresh?portal=owner` reads `yulo_rt_owner` and will only ever mint a `restaurant_owner` access token. A request with no `?portal=` falls back to the legacy shared `refreshToken` cookie, which existing sessions still carry until it expires. `logout` clears only the calling portal's cookie — signing out of the QR ordering app no longer signs the owner out of the portal on the same machine.

### Staff token

Obtained from `POST /api/staff/auth/otp/verify` (phone + OTP). A single token that lasts exactly **24 hours** from sign-in and is never refreshed — staff sign in again every day:

```
Authorization: Bearer <staffToken>
```

### Owner route scoping

Every owner endpoint is scoped to a restaurant they own:

```
/api/owner/:restaurantId/<resource>
```

`restaurantId` must belong to the authenticated owner, otherwise `403 FORBIDDEN`.

### Staff route scoping

Every staff endpoint is scoped to the restaurant they are assigned to:

```
/api/staff/:restaurantId/waiter/<resource>
/api/staff/:restaurantId/kitchen/<resource>
```

The `restaurantId` in the URL must match the staff member's assigned restaurant, otherwise `403 FORBIDDEN`.

---

## Response Envelope

**Success**

```json
{
  "status": "success",
  "message": "Human-readable description",
  "data": { ... }
}
```

`data` is `null` for delete/void operations.

**Error**

```json
{
  "status": "error",
  "code": "ERROR_CODE",
  "message": "Human-readable description",
  "details": { ... }
}
```

`details` is present only for validation errors and contains field-level messages.

---

## Error Codes

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Request body failed schema validation — check `details` |
| 400 | `INVALID_TRANSITION` | Kitchen status change is not allowed from `currentStatus` to `newStatus` |
| 400 | `ORDER_ITEM_UNAVAILABLE` | One or more cart items are currently unavailable |
| 400 | `TABLE_SESSION_CLOSED` | Table session is no longer open |
| 400 | `QR_VOID` | QR code has been voided — rescan with the new QR |
| 400 | `DISCOUNT_EXPIRED` | Discount code date range has passed |
| 400 | `DISCOUNT_MIN_VALUE` | Order subtotal below discount minimum |
| 401 | `UNAUTHORIZED` | No token provided |
| 401 | `INVALID_TOKEN` | Malformed or revoked token |
| 401 | `TOKEN_EXPIRED` | Access token has expired — call `/auth/refresh` |
| 401 | `INVALID_CREDENTIALS` | Wrong email/password, or a staff number that is no longer registered |
| 403 | `FORBIDDEN` | Authenticated but not permitted for this action |
| 403 | `RESTAURANT_NOT_APPROVED` | Restaurant's `approvalStatus` isn't `active` yet — staff/menu-item/category routes are locked until an admin approves it |
| 403 | `NOT_OWNER` | `:restaurantId` in the URL doesn't belong to the authenticated owner |
| 400 | `INVALID_STATE` | Admin store transition not allowed from its current `approvalStatus` (e.g. suspending a non-active store) |
| 404 | `NOT_FOUND` | Resource does not exist |
| 409 | `CONCURRENT_UPDATE` | Kitchen status was changed by another request — retry with the new `currentStatus` |
| 409 | `DUPLICATE` | Unique constraint violated (e.g. duplicate discount code) |
| 429 | `RATE_LIMITED` | Too many requests |
| 500 | `INTERNAL_ERROR` | Unexpected server error |
| 502 | `SMS_PROVIDER_ERROR` | The SMS provider failed to send or validate the OTP |
| 500 | `UPLOAD_FAILED` | Cloudinary upload failed |
| 400 | `INVALID_FILE_TYPE` | Uploaded file is not one of the accepted image types |
| 400 | `LIMIT_FILE_SIZE` | Uploaded file exceeds the endpoint's size limit — `details.field` names the input |
| 400 | `LIMIT_UNEXPECTED_FILE` | A file was sent under a field name the endpoint doesn't accept |
| 400 | `COD_UNAVAILABLE` | Cash on delivery is switched off (Finance Settings → `codEnabled`) — pay online |
| 400 | `ADDRESS_NOT_LOCATED` | The delivery address has no map point, so it can't be priced or delivered — re-pick it on the map |
| 400 | `OUT_OF_DELIVERY_RANGE` | The restaurant doesn't deliver to this address |
| 400 | `OUT_OF_SERVICE_AREA` | Yulo doesn't deliver to this address yet — see [Service areas](#service-areas-hexagons) |
| 400 | `RESTAURANT_NOT_LOCATED` | The restaurant has no map point — it can't take delivery orders |
| 400 | `PAYMENT_VERIFICATION_FAILED` | Bad signature, or the payment's amount / currency / order didn't match — not counted |
| 400 | `CONFIRMATION_REQUIRED` | The action needs an explicit confirmation flag (e.g. `confirmNoRefund`, `confirmNotUploaded`) |
| 400 | `NOT_ONLINE_PAYMENT` | Payment retry on an order that isn't paid online |
| 409 | `ALREADY_PAID` / `BILL_ALREADY_PAID` | The order / bill is already settled |
| 409 | `PAYMENT_ALREADY_RECEIVED` / `PAYMENT_IN_PROGRESS` / `PAID_ONLINE` | A Razorpay payment for it is authorized or captured — poll the payment-status endpoint instead |
| 409 | `ORDER_CANCELLED` / `ORDER_NOT_CANCELLABLE` | Cancelled order / order already on its way |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | A request with the same `Idempotency-Key` is still being processed |
| 409 | `REFUND_NOT_RETRYABLE` | Nothing to retry on this refund |
| 409 | `NO_CHANGES` | A Finance Settings save that changes nothing |
| 409 | `NOT_APPROVABLE` / `NOTHING_TO_PAY` / `NOT_PAYABLE` / `NOT_HOLDABLE` / `NOT_MANUALLY_HELD` / `NOT_RETRYABLE` / `NOT_CARRYABLE` | Settlement action not allowed in its current status |
| 409 | `PAYOUT_ACCOUNT_NOT_VERIFIED` / `NO_PAYOUT_ACCOUNT` / `NOT_PENDING_VERIFICATION` | Bank-account state doesn't allow the action |
| 409 | `BATCH_CLOSED` / `NOT_CANCELLABLE` | Payout-batch action not allowed in its current status |
| 409 | `PAYOUT_FROZEN` | A paid rider payout can't be changed |
| 409 | `DUPLICATE_KEY` | Unique constraint violated (the server's actual code; older text says `DUPLICATE`) |
| 501 | `PAYOUT_PROVIDER_UNAVAILABLE` | RazorpayX / Route payouts aren't available yet |
| 502 | `PAYMENT_GATEWAY_ERROR` | Razorpay couldn't be reached — retry; a payment may still settle by webhook |
| 503 | `PAYMENT_GATEWAY_UNAVAILABLE` | No payment gateway configured — online payment refused, nothing created |
| 503 | `ENCRYPTION_NOT_CONFIGURED` | `DATA_ENCRYPTION_KEY` missing — bank details can't be stored |
| 400 | `TIP_TOO_HIGH` | Tip above the ₹500 cap |
| 404 | `ADDRESS_NOT_FOUND` | `addressId` isn't one of the customer's saved addresses |
| 409 | `BILL_TOTAL_CHANGED` | The bill was re-priced while it was being paid — the payment is recorded as owed back; fetch the bill and pay again |
| 409 | `REFUND_AMOUNT_UNKNOWN` | No refund amount recorded — decide it and refund from the Razorpay dashboard |
| 409 | `WEEK_NOT_STARTED` / `WEEK_NOT_ENDED` | Settlement generate for a future week / approve before the week is over |
| 409 | `SETTLEMENT_BUSY` | The settlement is being re-calculated — retry in a moment |
| 409 | `ACCOUNT_CHANGED` | The owner changed the bank account after the admin opened it — re-check before verifying |
| 409 | `BENEFICIARY_CHANGED` | A batched restaurant's bank account changed after batching — cancel the batch and create a new one (`details.changed`) |
| 409 | `PRICE_CHANGED` | Checkout `expectedTotalPaise` no longer matches — `details.charges` has the new total; nothing created |
| 409 | `ORDER_CANCELLED` / `ORDER_UNAVAILABLE` | Rider action on an order that was cancelled / reassigned |
| 400 | `INVALID_JSON` | Request body isn't valid JSON |
| 413 | `PAYLOAD_TOO_LARGE` | Request body too large |
| 409 | `NOT_SCHEDULED` / `NOT_PROCESSING` / `AMOUNT_CHANGED` | Payout action not allowed in its transfer state / amount changed since the admin looked |
| 409 | `NOT_PAID` | A payout receipt PDF before the payout is recorded as paid |
| 409 | `NO_OPEN_REQUEST` | No open bank change request |
| 400 | `MESSAGE_REQUIRED` | Asking a restaurant for information needs a message |
| 409 | `CONCURRENT_UPDATE` (finance) | A settlement / settings record changed under the request — refresh and retry |

---

## Rate Limiting

| Scope | Limit |
| --- | --- |
| Auth endpoints (`/api/auth/*`, `/api/owner/auth/*`, `/api/admin/auth/*`) | 10 requests / 15 min per IP |
| Staff OTP (`/api/staff/auth/otp/send`, `/otp/verify`) | 60 requests / min per IP — a whole shift signs in from one restaurant Wi-Fi; guessing is capped per code and per number instead |
| `GET /api/staff/auth/restaurants` (login typeahead) | 60 requests / min per IP |
| All other `/api/*` endpoints | 100 requests / 15 min per IP |

Exceeded limits return `429` with `Retry-After` header.

---

## Public — Auth

Customer-only. Restaurant owners sign up at `POST /api/owner/auth/signup`instead — admins have no public signup endpoint at all (see [Admin — Authentication](#admin)).

### Sign Up

```
POST /api/auth/signup
```

**No auth required.**

**Body**

```json
{
  "name": "Amir Suhail",
  "email": "amir@example.com",
  "password": "mypassword123"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | Yes | Min 2 chars |
| `email` | string | Yes | Valid email |
| `password` | string | Yes | Min 8 chars |

Always creates a `customer` account — there is no `role` field here anymore. This keeps the customer portal from ever being able to mint a `restaurant_owner` or `admin` account.

**Response** `201`

```json
{
  "status": "success",
  "message": "Account created",
  "data": {
    "user": {
      "_id": "664abc...",
      "name": "Amir Suhail",
      "email": "amir@example.com",
      "role": "customer"
    },
    "accessToken": "eyJ..."
  }
}
```

A `refreshToken` cookie is also set automatically.

---

### Log In

```
POST /api/auth/login
```

**No auth required.** Customer accounts only — a `restaurant_owner` or `admin` email/password gets `401 INVALID_CREDENTIALS` here (not a role error) even if the password is correct; use that role's own login endpoint instead.

**Body**

```json
{
  "email": "amir@example.com",
  "password": "mypassword123"
}
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": {
      "_id": "664abc...",
      "name": "Amir Suhail",
      "email": "amir@example.com",
      "role": "customer"
    },
    "accessToken": "eyJ..."
  }
}
```

A `refreshToken` HttpOnly cookie is set. Store `accessToken` in memory (not localStorage).

---

### Send Customer OTP

```
POST /api/auth/customer/otp/send
```

**No auth required.**

**Body**

```json
{
  "phone": "9876543210"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `phone` | string | Yes | 10-digit phone number |

**Response** `200`

```json
{
  "status": "success",
  "message": "OTP sent",
  "data": {
    "phone": "9876543210"
  }
}
```

Outside production (`NODE_ENV !== 'production'`), `data` also includes a `devOtp` field with the generated code, since no real SMS is sent in that mode. In production this field is always absent — the OTP is delivered via SMS through 2Factor.in (`SMS_PROVIDER=2factor`).

When the server runs with `SMS_PROVIDER=bypass` (testing only — never in production), `data` includes `"otpBypass": true` instead. No SMS is sent and `POST /api/auth/customer/otp/verify` accepts **any** 6-digit code for a number that has requested one; everything else (the 5-minute expiry, the send rate limit) behaves normally. Clients should use the flag to tell the customer no code is coming rather than showing a resend timer for an SMS that will never arrive.

Failures to reach the provider return `503` with `SMS_PROVIDER_UNAVAILABLE` (network/timeout — the call is capped at 10s), `SMS_QUOTA_EXHAUSTED` (the provider rejected it for balance/quota reasons) or `SMS_PROVIDER_ERROR` (anything else).

---

### Verify Customer OTP

```
POST /api/auth/customer/otp/verify
```

**No auth required.**

**Body**

```json
{
  "phone": "9876543210",
  "code": "123456",
  "tosAccepted": true,
  "guestToken": "eyJ..."
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `phone` | string | Yes | 10-digit phone number |
| `code` | string | Yes | 6-digit OTP |
| `tosAccepted` | boolean | Yes | Must be `true` |
| `guestToken` | string | No | The **refresh** token (not the access token — that only lives 15 minutes) of a guest session (`POST /api/auth/customer/guest`) that's completing a real sign-in. If it's a valid, unexpired guest token: a brand-new phone number upgrades that same account in place (no data to migrate); a phone that already belongs to a customer instead merges the guest's cart/favorites/addresses into that account and deletes the guest record. Invalid/expired/absent → behaves exactly like an ordinary sign-in. Max 2000 characters. |

**Response** `200` **/** `201`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": {
      "_id": "664abc...",
      "phone": "9876543210",
      "role": "customer"
    },
    "accessToken": "eyJ...",
    "refreshToken": "eyJ...",
    "isNewUser": false
  }
}
```

`201` + `"Account created"` + `isNewUser: true` on first verification for a phone number that has no existing account; `200` + `"Login successful"` + `isNewUser: false` otherwise. A `refreshToken` HttpOnly cookie is also set; `refreshToken` is **additionally** returned in the body for the customer mobile app, which has no cookie jar and stores it in secure device storage (web clients ignore the body field and use the cookie).

---

### Start a Guest Session

```
POST /api/auth/customer/guest
```

**No auth required.**

**Body** — none.

**Response** `201`

```json
{
  "status": "success",
  "message": "Guest session started",
  "data": {
    "user": {
      "_id": "664abc...",
      "role": "guest"
    },
    "accessToken": "eyJ...",
    "refreshToken": "eyJ..."
  }
}
```

Creates an anonymous `role: 'guest'` account and returns real tokens for it — same shape as `otp/verify`, including the refresh cookie. A guest can browse and use every endpoint a `customer` can **except** checkout, order placement/history, reviews and support tickets, which reject it with `401 GUEST_ACCOUNT_REQUIRED` (the app treats this exactly like an expired session — "sign in to continue"). Cart, favorites, saved addresses and preferences all work normally and are carried over automatically if the guest later signs in for real — see `guestToken` on `otp/verify` above.

Guest accounts that are never upgraded are reaped by `server/scripts/cleanupStaleGuests.js` (see `server/scripts/README.md`), not by this endpoint.

---

### Refresh Access Token

```
POST /api/auth/refresh?portal=owner
```

**No auth required.** Reads that portal's refresh cookie automatically.

**Query** — `portal`: `customer` | `owner` | `admin`. Optional, but always send it: without it the endpoint falls back to the legacy shared `refreshToken` cookie and cannot tell one portal's session from another's. A cookie whose role does not match the requested portal is rejected with `401 INVALID_TOKEN`.

**Body** — none for web clients (the cookie carries the token). The customer mobile app, which has no cookie jar, instead sends the refresh token it received from `otp/verify`:

```json
{
  "refreshToken": "eyJ..."
}
```

The cookie takes precedence when both are present; the body token is a fallback. A token whose role does not match `?portal=` is rejected with `401 INVALID_TOKEN`.

**Response** `200`

```json
{
  "status": "success",
  "message": "Token refreshed",
  "data": {
    "accessToken": "eyJ..."
  }
}
```

Call this automatically in your axios/fetch interceptor when any request returns `401 TOKEN_EXPIRED`.

---

### Log Out

```
POST /api/auth/logout
```

**Auth: Bearer token (customer or owner)**

**Body** — none

**Response** `200`

```json
{
  "status": "success",
  "message": "Logged out",
  "data": null
}
```

The access token is blacklisted server-side and the refresh cookie is cleared.

---

## Public — Restaurants

### List Restaurants

```
GET /api/restaurants
```

**No auth required.**

**Query parameters**

| Param | Type | Example | Notes |
| --- | --- | --- | --- |
| `q` | string | `"biryani"` | Text search — matches restaurant name, cuisine, or the name of an available dish the restaurant serves. When given, `lat`/`lng` are not required and results are not geo-sorted. |
| `lat` | number | `28.6139` | Required for geo-sort (omit when `q` is used) |
| `lng` | number | `77.2090` | Required for geo-sort (omit when `q` is used) |
| `page` | number | `1` | Default 1. Page size is fixed at 20. |
| `minRating` | number | `4` | Minimum `avgRating` |
| `hasOffers` | string | `"true"` | Only restaurants with a live offer |
| `vegOnly` | string | `"true"` | Only pure-veg restaurants |

There is no `radius` parameter (a value sent is ignored). **Listing and delivering are two
different radii** (`config/delivery.config.js`):

* **Discovery** — every approved, active restaurant within **25 km** (`DISCOVERY_RADIUS_KM`) of
  `lat`/`lng` is listed, **ordered nearest first**. This is the whole listing rule.
* **Delivery** — each row carries `deliversToPin`: the pin is inside Yulo's
  [service area](#service-areas-hexagons) and within the platform delivery radius (25 km, the same
  for every restaurant). `false` means "visible and browsable, but not deliverable here" — a state the client is expected to render, not to filter out.

These were one rule until recently: a restaurant only appeared if the customer was inside *its*
radius, and because `delivery.radiusKm` defaulted to 5 km on every store created through a form
that doesn't ask about delivery, newly-added restaurants were invisible to most of their own city.

Each geo-scoped row also carries `distanceKm` (straight-line, one decimal) — the same figure the
sort used. Geo-browse has no `total`/`pages` — use `hasMore`. Text search (`q`) **with** `lat`/`lng`
is scoped and sorted the same way; without them it is unscoped and returns `total`/`pages` and no
`distanceKm`/`deliversToPin`.

**Response** `200`

```json
{
  "status": "success",
  "message": "Restaurants",
  "data": {
    "restaurants": [
      {
        "_id": "664abc...",
        "name": "Spice Garden",
        "description": "Authentic Indian cuisine",
        "cuisineType": ["Indian", "Mughlai"],
        "avgRating": 4.3,
        "totalRatings": 128,
        "priceRange": "$$",
        "isOpen": true,
        "address": {
          "street": "12 Main Road",
          "city": "Delhi",
          "state": "Delhi",
          "pincode": "110001"
        },
        "location": {
          "type": "Point",
          "coordinates": [77.209, 28.614]
        },
        "logo": "https://res.cloudinary.com/..."
      }
    ],
    "page": 1,
    "hasMore": true
  }
}
```

Each restaurant in a geo-browse response also has `"distanceKm": 1.2`. Results are cached in Redis
for 60 seconds.

---

### Get Restaurant

```
GET /api/restaurants/:id
```

**No auth required.**

**Response** `200`

```json
{
  "status": "success",
  "message": "Restaurant",
  "data": {
    "restaurant": {
      "_id": "664abc...",
      "name": "Spice Garden",
      "description": "...",
      "cuisineType": ["Indian"],
      "avgRating": 4.3,
      "totalRatings": 128,
      "priceRange": "$$",
      "isOpen": true,
      "openingHours": {
        "monday": { "open": "09:00", "close": "22:00" },
        "tuesday": { "open": "09:00", "close": "22:00" }
      },
      "address": { ... },
      "location": { ... },
      "logo": "https://...",
      "coverImage": "https://...",
      "ownerId": "664..."
    }
  }
}
```

---

### Get Restaurant Menu

```
GET /api/restaurants/:id/menu
```

**No auth required.**

**Response** `200`

```json
{
  "status": "success",
  "message": "Menu",
  "data": {
    "menu": [
      {
        "_id": "664cat...",
        "name": "Starters",
        "subCategories": [
          {
            "_id": "664sub...",
            "name": "Soups",
            "items": [
              {
                "_id": "664item...",
                "name": "Tomato Soup",
                "description": "Fresh tomatoes blended smooth",
                "foodType": "veg",
                "sellingPrice": 150,
                "discountedPrice": 120,
                "effectivePrice": 120,
                "prepTime": 10,
                "ingredients": ["tomato", "cream", "herbs"],
                "image": "https://...",
                "isAvailable": true
              }
            ]
          }
        ],
        "items": []
      }
    ]
  }
}
```

Menu is served from a 5-minute Redis cache. `effectivePrice` = `discountedPrice` if set, else `sellingPrice`. This returns the **entire** menu tree in one response — use it for the owner portal / QR menu. Phone clients that only need to page through a storefront menu should use *Get Restaurant Menu Items* below.

---

### Get Restaurant Menu Items (lazy-load)

```
GET /api/restaurants/:id/menu-items
```

**No auth required.** Optional-auth: a valid customer token adds `isFavorited` per item.

A flat, paginated slice of the available menu — one category (or the whole menu) a page at a
time. Backs the customer app's restaurant screen, which fetches item detail only for the
categories a customer actually expands or scrolls to. Not cached (unlike `/menu`).

**Query parameters**

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `categoryId` | string | — | Restrict to one category. Omit for the whole menu. |
| `subCategoryId` | string | — | Restrict to one subcategory. |
| `foodType` | string | — | One of `veg` \| `non_veg` \| `egg`. Anything else is ignored. |
| `page` | number | `1` | 1-indexed. |
| `limit` | number | `10` | Clamped to 1–30. |

Only `isAvailable: true` items are returned, oldest first (stable paging). Pair with
*Get Menu Categories* (`GET /api/restaurants/:id/menu/categories`) for the collapsed section
list and per-category counts.

**Response** `200`

```json
{
  "status": "success",
  "message": "Menu items",
  "data": {
    "items": [
      {
        "_id": "664item...",
        "name": "Tomato Soup",
        "description": "Fresh tomatoes blended smooth",
        "foodType": "veg",
        "sellingPrice": 150,
        "discountedPrice": 120,
        "effectivePrice": 120,
        "prepTime": 10,
        "ingredients": ["tomato", "cream", "herbs"],
        "badges": ["bestseller"],
        "image": "https://...",
        "isAvailable": true,
        "optionGroupCount": 2
      }
    ],
    "total": 8,
    "page": 1,
    "pages": 1
  }
}
```

`optionGroupCount` is the number of customization groups (`OptionGroup` docs) on
the dish. `> 0` means the item needs the customization screen
(`GET /api/items/:id`) before it can be added — a bare `POST /api/cart/items` with
no `selectedOptions` is rejected `400 VALIDATION_ERROR` when any of those groups is
required. The same field is attached to *in-menu search* results
(`GET /api/restaurants/:id/menu/search`).

An unknown or unapproved `:id` returns `404 NOT_FOUND`, same as every other
`/api/restaurants/:id/*` route.

---

### Get Restaurant Reviews

```
GET /api/restaurants/:id/reviews
```

**No auth required.**

**Query parameters**

| Param | Type | Default |
| --- | --- | --- |
| `page` | number | 1 |
| `limit` | number | 20 |

**Response** `200`

```json
{
  "status": "success",
  "message": "Reviews",
  "data": {
    "reviews": [
      {
        "_id": "664rev...",
        "userId": { "_id": "664u...", "name": "John" },
        "orderId": "664ord...",
        "rating": 5,
        "comment": "Excellent food and service!",
        "createdAt": "2026-06-17T10:30:00.000Z"
      }
    ],
    "total": 128,
    "page": 1,
    "pages": 7
  }
}
```

---

### Place an Order from the Table QR

```
POST /api/restaurants/:id/tables/:tableId/orders
```

Public, table-scoped self-ordering. Optionally authenticated: the same QR link serves a
walk-in guest with no account and a signed-in customer who happens to be at the table.

While the table's bill is being paid online (session `bill_requested`) a new round is refused with
`409 PAYMENT_IN_PROGRESS` — no second sitting is opened; wait for the payment or ask staff to release it.

**Headers**

| Header | Required | Notes |
| --- | --- | --- |
| `Authorization` | No | `Bearer <accessToken>`. Present ⇒ the order is attributed to that account |
| `Idempotency-Key` | Recommended | UUID v4 — prevents duplicate rounds on network retry |

**Body**

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `items` | array | Yes | Min 1 — `{ menuItemId, quantity, note? }` |
| `specialInstructions` | string | No | Kitchen-facing |
| `guestName` | string | No | Who is at the table. **Ignored when authenticated** |
| `guestPhone` | string | No | Contact for the receipt. **Ignored when authenticated** |

Which identity applies is decided once, server-side, and never guessed downstream:

- **Signed in** → the order gets `userId`, and `customerName`/`customerPhone` are
  snapshotted from the verified account. The body's `guestName`/`guestPhone` are discarded,
  so a client can't attach an unverified name and number to an order the restaurant will
  act on. The order also appears in that customer's own order history.
- **Anonymous** → `guestName`/`guestPhone` are stored on the table sitting and snapshotted
  onto the order. Both are optional; a guest who declines simply orders without a name.

Guest details are written onto a sitting that is still missing them — a guest who gives
their number on their second round has it applied to the sitting and every later order —
but never **overwrite** details already there, so a second person ordering from the same
table QR can't replace the name the sitting is under.

Either way the order carries the same `customerName`/`customerPhone` fields, which is what
lets every staff screen ask "who ordered" once. See
[Owner — List Orders](#who-the-order-is-for).

---

### Get the Table's Bill (guest)

```
GET /api/restaurants/:id/tables/:tableId/bill
```

Public — scoped by the table the guest scanned into, no auth. This is the bill the person
paying reads, and it is the **same payload** the waiter settles against and the owner and
platform admin later open ([see Owner — Bills](#the-bill-payload)): the table number they
are sitting at, the restaurant's GSTIN/FSSAI, every round ordered, and the full tax,
service-charge and discount breakdown.

**Response** `200` — `data: { bill }`, or `data: { bill: null }` when the table's session
has no orders yet.

`404 NOT_FOUND` when no session is open on the table at all — i.e. nobody is seated. A
client should render that as "nothing ordered yet", not as an error.

---

### Pay the Table's Bill (guest)

```
POST /api/restaurants/:id/tables/:tableId/bill/pay
POST /api/restaurants/:id/tables/:tableId/bill/verify
POST /api/restaurants/:id/tables/:tableId/bill/pay/simulate
POST /api/restaurants/:id/tables/:tableId/bill/cancel
```

The guest-initiated counterpart to the waiter's mark-paid — not a replacement for it: a
waiter can still settle the same bill in cash at any point up to payment.

| Endpoint | Body | Notes |
| --- | --- | --- |
| `.../bill/pay` (alias `.../bill/pay/retry`) | — | Starts or resumes paying: **reuses** the bill's Razorpay order while Razorpay still accepts payments on it for the same amount, else creates one; locks the session (`bill_requested`). Returns `data: { bill, razorpayOrder, reused, paymentSimulated }`. `409 ORDERS_PENDING` while a round is unserved; `409 PAYMENT_ALREADY_RECEIVED` if a payment already went through; `503 PAYMENT_GATEWAY_UNAVAILABLE` / `502 PAYMENT_GATEWAY_ERROR` **without** locking the table. |
| `.../bill/verify` | `{ razorpay_payment_id, razorpay_order_id, razorpay_signature }` | Verifies the signature **and** the payment itself with Razorpay (amount in paise, currency, order), then settles the bill (`paymentChannel: "online"`). Already settled by the webhook with this payment → `200`. Signature/amount mismatch → `400 PAYMENT_VERIFICATION_FAILED` and the session reopens; gateway unreachable → `502`, session stays locked. |
| `.../bill/payment[?razorpayOrderId=]` (GET) | — | Status of a bill payment: `{ bill: {…} | null }` — poll this when verify failed or never returned. Pass the `razorpayOrderId` being paid to get that bill; without it, only the current sitting's bill (or one closed in the last 15 min) — never an earlier party's. Status only: no names, raw refund or failure internals. |
| `.../bill/pay/simulate` | — | Exists only when `ALLOW_PAYMENT_SIMULATION=true` **and** `NODE_ENV` isn't production — otherwise `404`. |
| `.../bill/cancel` | — | The guest closed checkout. Reopens the session — but **`409 PAYMENT_IN_PROGRESS`** (table stays locked) while a payment on the bill is authorized/captured. |

All bill payloads on these public routes are **masked**: names reduced to an initial, phone
numbers to their last four digits, internal ids removed. The bill carries `chargeBreakdown`
(see [Payments & Pricing](#payments--pricing-2026-10)).

---

## Public — Search

Backs the customer app's Search tab. `typeahead` and `popular` are public; the `recent`
routes are the caller's own history and require a `customer` token.

### Search Typeahead

```
GET /api/search/typeahead?q=<text>
```

**No auth required.** `q` is required (`400 VALIDATION_ERROR` when empty). Matches
restaurant names and dish names across every restaurant's menu, capped at 6 per source.

**Response** `200`

```json
{
  "status": "success",
  "message": "Typeahead results",
  "data": {
    "results": [
      { "id": "664abc...", "name": "Spice Garden", "type": "restaurant", "thumbnailUrl": "https://res.cloudinary.com/...", "foodType": null },
      { "id": "664def...", "name": "Paneer Tikka", "type": "dish", "thumbnailUrl": "https://res.cloudinary.com/...", "foodType": "veg" }
    ]
  }
}
```

### Popular Searches

```
GET /api/search/popular?vegOnly=true
```

**No auth required.** Top free-text queries over the last 7 days; falls back to a curated
seed list until there is enough history. `vegOnly=true` swaps the seed list for its veg
variant. Each entry carries a representative `imageUrl` resolved server-side (a curated
quick-filter icon, else a matching dish photo, else a restaurant image for that cuisine),
or `null` when nothing matches — the app renders a placeholder tile for `null`. The
enriched list is cached for 10 minutes.

**Response** `200`

```json
{
  "status": "success",
  "message": "Popular searches",
  "data": {
    "popular": [
      { "query": "Biryani", "imageUrl": "https://res.cloudinary.com/..." },
      { "query": "Sandwich", "imageUrl": null }
    ]
  }
}
```

### Recent Searches

```
GET    /api/search/recent          → { "recent": [ { "_id", "query", "createdAt" } ] }  (newest first, max 20)
POST   /api/search/recent          → body { "query": "Biryani" }  records a search (201)
DELETE /api/search/recent/:id      → removes one entry (200)
```

**Auth required** (`customer`). Re-recording an existing query moves it to the top rather
than duplicating it.

---

## Public — App Config

> `config.payments` also carries two runtime switches (Oct 2026): `codEnabled` — hide "Pay on
> delivery" when `false`; `paymentSimulationEnabled` — dev builds settle online payments through
> `…/payment/simulate` instead of Razorpay (never `true` in production).

Backs the customer app's **Settings** screen and its **bottom tab bar**. Everything they
render — the languages the app can be switched to, the payment-method catalogue, the
"About Yulo Stores" block, the legal documents, and the tab bar's destinations, labels,
icons, colours and proportions — comes from here, so the app hard-codes none of it. The
per-user piece (the customer's chosen language) is on
[Customer — Preferences](#customer--preferences).

Source of truth: `server/config/appConfig.config.js`.

### Get App Config

```
GET /api/app/config
```

**No auth required.** Legal documents appear here as summaries only — fetch a document's
text with *Get Legal Document* below.

**Response** `200`

```json
{
  "status": "success",
  "message": "App config",
  "data": {
    "config": {
      "languages": [
        { "code": "en", "label": "English", "endonym": "English", "available": true },
        { "code": "hi", "label": "Hindi", "endonym": "हिन्दी", "available": false }
      ],
      "defaultLanguage": "en",
      "payments": {
        "groups": [
          { "id": "upi", "title": "UPI", "subtitle": "Pay by any UPI app", "defaultOpen": true }
        ],
        "methods": [
          { "id": "phonepe", "group": "upi", "label": "PhonePe UPI", "hint": "UPI", "icon": "phone-portrait", "tint": "#5F259F", "wire": "online", "gatewayMethod": "upi" },
          { "id": "cod", "group": "cod", "label": "Pay on Delivery", "hint": "Cash / UPI on delivery", "icon": "cash", "tint": "#0D8A16", "wire": "cod" }
        ]
      },
      "about": {
        "appName": "Yulo Stores",
        "legalName": "Yulo Stores Technologies Pvt. Ltd.",
        "tagline": "Stores and restaurants near you, delivered.",
        "websiteUrl": "https://yulostores.in",
        "helpCentreUrl": "https://yulostores.in/help",
        "supportEmail": "support@yulostores.in",
        "supportPhone": "+91 1800 200 1234",
        "addressLines": ["Yulo Stores Technologies Pvt. Ltd.", "Bengaluru 560001", "Karnataka, India"],
        "socialLinks": [
          { "id": "instagram", "label": "Instagram", "url": "https://instagram.com/yulostores" }
        ],
        "copyrightHolder": "Yulo Stores Technologies Pvt. Ltd.",
        "copyright": "© 2026 Yulo Stores Technologies Pvt. Ltd."
      },
      "legal": [
        { "id": "terms", "title": "Terms of Service", "updatedAt": "2026-01-01", "canonicalUrl": null },
        { "id": "privacy", "title": "Privacy & data", "updatedAt": "2026-01-01", "canonicalUrl": null }
      ],
      "tabBar": {
        "items": [
          { "id": "home", "route": "index", "label": "Delivery", "shape": "pill", "iconSource": "ionicons", "icon": "bicycle-outline", "activeIcon": "bicycle", "badge": null },
          { "id": "scan", "route": "scan", "label": "Scan a QR code", "shape": "fab", "iconSource": "asset", "icon": "qr-scan", "activeIcon": "qr-scan", "badge": null },
          { "id": "orders", "route": "orders", "label": "History", "shape": "pill", "iconSource": "ionicons", "icon": "time-outline", "activeIcon": "time", "badge": null }
        ],
        "themes": {
          "default": { "bar": "#FFFFFF", "activePill": "#FFEDE2", "activeTint": "#FF5A00", "inactiveTint": "#4A4F58", "fab": "#FF5A00", "fabTint": "#FFFFFF", "badge": "#FF5A00", "badgeTint": "#FFFFFF" },
          "pure_veg": { "bar": "#FFFFFF", "activePill": "#E8F5E9", "activeTint": "#0D8A16", "inactiveTint": "#4A4F58", "fab": "#0D8A16", "fabTint": "#FFFFFF", "badge": "#0D8A16", "badgeTint": "#FFFFFF" }
        },
        "layout": {
          "barHeight": 64, "barRadius": 32, "barPadding": 6, "sideInset": 16, "bottomInset": 12,
          "pillHeight": 48, "pillRadius": 24, "pillPaddingX": 18, "pillGap": 8,
          "iconSize": 24, "labelSize": 15, "fabSize": 54, "fabIconSize": 26
        }
      }
    }
  }
}
```

`payments.methods[].wire` (`"online"` \| `"cod"`) is the only value the order API accepts;
everything else on a method is display. `copyright` is stamped with the current year at
request time. A language with `"available": false` is shown in the picker but not
selectable — see the preferred-language rule below.

**`tabBar`** is the customer app's bottom navigation, end to end. `items` is the bar in
draw order:

| field | meaning |
| --- | --- |
| `route` | the expo-router route name inside the app's `(tabs)` group. An item whose route the installed build doesn't have is skipped. |
| `label` | shown on a `pill`; the screen-reader label on a `fab`. |
| `shape` | `"pill"` — icon + label, filled with `activePill` while it is the open screen. `"fab"` — the raised accent circle in the middle of the bar; at most one. |
| `iconSource` | `"ionicons"` for an Ionicons glyph name, or `"asset"` for a key into the icons bundled with the app (currently `qr-scan`). A new `"asset"` key needs an app release to ship the PNG; everything else here takes effect on the next config fetch. |
| `icon` / `activeIcon` | the unfocused and focused glyphs. |
| `badge` | `null`, or `"cart"` to carry the live cart-item count. |

`themes` holds one palette per app-wide accent theme: `default` is the brand orange, and
`pure_veg` is the green the whole app switches to while the customer has veg mode on with
`vegModeScope: "pure_veg_only"` (see [Customer — Preferences](#customer--preferences)).
Both palettes must define the same keys. `layout` is every measurement of the bar in dp;
`sideInset`/`bottomInset` are how far the floating pill sits off the screen edges, with
`bottomInset` raised to the device's own gesture inset when that is larger.

A route not listed in `items` gets no tab bar on that screen — that is how the app's cart,
search and profile screens, which live in the same `(tabs)` group, present as screens you
back out of rather than as destinations.

### Get Legal Document

```
GET /api/app/legal/:docId
```

**No auth required.** `:docId` is one of the `legal[].id` values from *Get App Config*
(`terms`, `privacy`).

**Response** `200`

```json
{
  "status": "success",
  "message": "Legal document",
  "data": {
    "document": {
      "id": "terms",
      "title": "Terms of Service",
      "updatedAt": "2026-01-01",
      "canonicalUrl": null,
      "sections": [
        { "heading": "Acceptance of these terms", "body": "By creating an account or placing an order …" }
      ]
    }
  }
}
```

| Status | Code | When |
|---|---|---|
| 404 | `NOT_FOUND` | `:docId` is not a known document |

---

## Customer — Profile

All routes require `Authorization: Bearer <accessToken>` with role `customer` or `restaurant_owner`.

### Get My Profile

```
GET /api/users/me
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Profile",
  "data": {
    "user": {
      "_id": "664u...",
      "name": "Amir Suhail",
      "email": "amir@example.com",
      "role": "customer",
      "phone": "+919876543210",
      "savedAddresses": [
        {
          "_id": "664addr...",
          "label": "Home",
          "street": "45 Park Lane",
          "city": "Mumbai",
          "state": "Maharashtra",
          "pincode": "400001",
          "location": { "coordinates": [72.8777, 19.0760] }
        }
      ],
      "createdAt": "2026-01-15T08:00:00.000Z"
    }
  }
}
```

`passwordHash` is never returned.

---

### Update Profile

```
PATCH /api/users/me
```

**Body** — send only fields to change

```json
{
  "name": "Amir S.",
  "phone": "+919876543210"
}
```

Also accepts `multipart/form-data` so a profile photo can be uploaded directly.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | text | No | Min 2 characters |
| `phone` | text | No | |
| `avatar` | file | No | Max 2 MB, JPEG/PNG/WebP |
| `profilePicture` | text | No | An already-hosted image URL. `avatarUrl` is an accepted alias for the same field. |

An uploaded `avatar` is stored in Cloudinary under `yulostores/avatars/<userId>` and its
secure URL written to `user.profilePicture`, overriding any `profilePicture`/`avatarUrl`
string sent in the same request. The previous photo is deleted from Cloudinary only after
the database write succeeds; if the write fails, the newly uploaded file is removed instead.

Over multipart every field arrives as text, and blank fields are ignored rather than
rejected — so an untouched input does not trip `name`'s minimum length.

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_FILE_TYPE` | `avatar` is not JPEG, PNG or WebP |
| 400 | `LIMIT_FILE_SIZE` | `avatar` exceeds 2 MB (`details.field` names the input) |
| 500 | `UPLOAD_FAILED` | Cloudinary upload failed |

**Response** `200`

```json
{
  "status": "success",
  "message": "Profile updated",
  "data": {
    "user": { ... }
  }
}
```

---

### Add Saved Address

```
POST /api/users/me/addresses
```

**Body**

```json
{
  "label": "other",
  "customLabel": "Parents' place",
  "houseNumber": "B-402",
  "building": "Sunrise Apartments",
  "floor": "4",
  "landmark": "Near City Mall",
  "area": "Indiranagar",
  "street": "100 Business Park Road",
  "city": "Bangalore",
  "state": "Karnataka",
  "pincode": "560001",
  "location": { "type": "Point", "coordinates": [77.5946, 12.9716] },
  "contactName": "Anita Sharma",
  "contactPhone": "9876543210"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `label` | `"home"` \| `"work"` \| `"other"` | No | Defaults to `"home"` |
| `customLabel` | string | Only when `label` is `"other"` | 1–40 chars. Cleared server-side whenever `label` goes back to `home`/`work` |
| `houseNumber` | string | No | Flat / house / block number — the line a rider reads at the door |
| `building` | string | No | Building / apartment / society name |
| `floor` | string | No | |
| `landmark` | string | No | |
| `area` | string | No | Locality / neighbourhood / sector |
| `street` | string | No | The **road** only. Composed server-side — see below |
| `city`, `state`, `pincode`, `country` | string | No | `country` defaults to `"India"` |
| `formattedAddress` | string | No | The geocoder's own single-line rendering, kept verbatim |
| `location.coordinates` | `[lng, lat]` | No | GeoJSON order. See coordinates below |
| `contactName` | string | No | Who receives orders **here**, when that isn't the account holder |
| `contactPhone` | string | No | Contact at this address |
| `isDefault` | boolean | No | The first address saved becomes the default automatically |

At least one of `location`, `city` or `pincode` is required on create — an address with none
of them cannot be placed and would be silently excluded from every distance calculation.

#### `street` is composed, not sent whole

The parts are stored separately and the server writes the one-line display form back into
`street` as `houseNumber, building, Floor N, landmark, street` (de-duplicated). So a client
sends the road in `street` and the flat number in `houseNumber`, and reads `street` back as
the full line. Anything that renders a single address line is unaffected; anything that needs
the parts — the restaurant's order ticket, the rider's screen, the edit form — now has them.

Clients used to join these into `street` themselves before sending, which made an address
un-editable: the flat number could not be recovered from the joined line.

#### Coordinates are validated and resolved server-side

An address's coordinates are what the delivery fee, the partner's distance pay, the ETA and
partner eligibility are all computed from — so they are neither trusted blindly nor inferred
from a placeholder.

- Send `location.coordinates` when the client has a real device/map fix; it is used as-is (a
  GPS reading beats anything a geocoder can infer from a text line).
- They are **rejected** (`400 VALIDATION_ERROR`) when they are `[0, 0]`, malformed, outside
  the served area, or **reversed** — `[latitude, longitude]` instead of GeoJSON's
  `[longitude, latitude]`. A reversed pair is individually valid on both axes anywhere in
  India, so nothing used to catch it and the address was simply wrong forever.
- Omit it and the server geocodes `street, area, city, state, pincode` with the same provider
  that resolves restaurant addresses (`services/geocode.service.js` — HERE when `HERE_API_KEY`
  is set, otherwise Google or Nominatim).
- If the lookup fails, the address saves **without** a `location` at all — never as an empty
  point. Distance-based features degrade for it, which is honest.
- `locationSource` (`device` \| `map_pin` \| `geocoded` \| `unknown`) records which of these
  happened.

On **update**, the lookup re-runs only when a postal field's **value actually changed**. Sending
the same street back with a new phone number leaves the pin alone — it used to re-geocode on the
mere presence of the key, which quietly replaced a pin the customer had dragged on the map.

#### The lookup is retried at checkout

An address that saved without a `location` is looked up again on the two endpoints that are
about to depend on it — `GET /api/checkout/summary` and `POST /api/orders/checkout` — and a hit
is written back onto the saved address, so it costs one lookup per address rather than one per
order. Most save-time failures have nothing to do with the address (a timeout, a rate limit, a
provider outage, an address added with no signal), and the order is where it finally matters:
`Order.deliveryAddress.coordinates` is what the drop distance, the partner's distance pay, the
ETA, the auto-assignment ranking and the tracking map are all computed from.

An address the geocoder still cannot place is **not** blocked — a postal address the customer
knows is real must still be orderable. The order carries `coordinates: null` and those features
degrade. The summary response is the client's signal: the `address` it returns has no `location`
key, which is what the customer app's checkout screen uses to offer a map pin before the order
is paid for.

**Response** `201`

```json
{
  "status": "success",
  "message": "Address added",
  "data": {
    "savedAddresses": [ { "_id": "664adr...", "label": "other", "isDefault": true, "...": "..." } ]
  }
}
```

Every address endpoint returns the whole `savedAddresses` array, so a client updates its
copy in place rather than re-fetching the profile.

---

### Update Saved Address

```
PATCH /api/users/me/addresses/:addrId
```

Same fields as *Add*, all optional, at least one required. Returns `{ savedAddresses }`.

---

### Set Default Address

```
PATCH /api/users/me/addresses/:addrId/default
```

Exactly one address is ever `isDefault` — every sibling is unset in the same write. Checkout
uses the default when `addressId` is omitted. Returns `{ savedAddresses }`.

---

### Remove Saved Address

```
DELETE /api/users/me/addresses/:addrId
```

Deleting the default promotes another address to default, so a customer with any address
always has one selected.

**Response** `200`

```json
{
  "status": "success",
  "message": "Address removed",
  "data": null
}
```

---

## Customer — Preferences

The signed-in customer's saved app preferences. Requires `Authorization: Bearer
<accessToken>` (`customer` or `restaurant_owner`). The list of languages a
`preferredLanguage` may be set to comes from [Get App Config](#get-app-config).

### Get Preferences

```
GET /api/users/me/preferences
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Preferences",
  "data": {
    "preferences": {
      "vegModeEnabled": false,
      "vegModeScope": "all_restaurants",
      "vegFleetPreferenceEnabled": false,
      "preferredLanguage": "en",
      "notifications": {
        "pushEnabled": false,
        "categories": [{ "key": "orders_and_purchases", "enabled": true }]
      }
    }
  }
}
```

### Update Preferences

```
PATCH /api/users/me/preferences
```

Merge-update — send only the fields you are changing; the server never wipes a field you
did not send, and echoes the whole document back.

| Field | Type | Notes |
|---|---|---|
| `vegModeEnabled` | boolean | Filter menu content to vegetarian app-wide |
| `vegModeScope` | `"all_restaurants"` \| `"pure_veg_only"` | Only meaningful when `vegModeEnabled` |
| `vegFleetPreferenceEnabled` | boolean | Default answer to the per-order "veg-only delivery fleet?" choice |
| `preferredLanguage` | string | A language `code` from *Get App Config* whose `available` is `true`. An unavailable / unknown code is `400 VALIDATION_ERROR` |
| `notifications.pushEnabled` | boolean | |
| `notifications.categories` | `[{ key, enabled }]` | Replaces the array |

At least one field is required (`400 VALIDATION_ERROR` otherwise).

**Response** `200`

```json
{
  "status": "success",
  "message": "Preferences updated",
  "data": { "preferences": { "...": "the full merged document" } }
}
```

---

## Customer — Orders

Requires `Authorization: Bearer <accessToken>` with role `customer`.

> **Current behaviour (Oct 2026):** every app order — `POST /api/orders` and
> `POST /api/orders/checkout` — is priced by one pricing engine and frozen as `order.charges`
> (paise, with display lines); delivery orders need an address with a map point inside the
> restaurant's delivery zone (`ADDRESS_NOT_LOCATED` / `OUT_OF_DELIVERY_RANGE`); `cod` is refused
> while COD is off (`COD_UNAVAILABLE`); online payment is verified against Razorpay's own record,
> can be retried and polled. See [Payments & Pricing](#payments--pricing-2026-10) and
> [Refunds & Cancellations](#refunds--cancellations).

### Create Delivery Order

```
POST /api/orders
```

**Headers**

| Header | Required | Notes |
| --- | --- | --- |
| `Authorization` | Yes | Bearer token |
| `Idempotency-Key` | Recommended | UUID v4 — prevents duplicate orders on network retry |

**Body**

```json
{
  "restaurantId": "664abc...",
  "type": "delivery",
  "items": [
    { "menuItemId": "664item...", "quantity": 2 },
    { "menuItemId": "664item2...", "quantity": 1 }
  ],
  "deliveryAddress": {
    "street": "45 Park Lane",
    "city": "Mumbai",
    "state": "Maharashtra",
    "pincode": "400001",
    "coordinates": [72.8777, 19.0760]
  },
  "specialInstructions": "Extra spicy please"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `restaurantId` | string | Yes | MongoDB ObjectId |
| `type` | `"delivery"` | Yes | Customer orders are always delivery |
| `items` | array | Yes | Min 1 item |
| `items[].menuItemId` | string | Yes |  |
| `items[].quantity` | number | Yes | Min 1 |
| `deliveryAddress` | object | Yes | `street`, `city`, `state`, `pincode`, `coordinates` |
| `deliveryAddress.contactName` | string | No | Who receives it at the door. Defaults to the ordering account's name |
| `deliveryAddress.contactPhone` | string | No | Defaults to the ordering account's verified phone |
| `specialInstructions` | string | No |  |

The order's own `customerName`/`customerPhone` are always taken from the **authenticated
account**, never from the body — a client cannot claim a different customer on an order the
restaurant will act on. `contactName`/`contactPhone` are the separate "who to ring at the
door" fields, for an order sent to someone else.

**Response** `201` (or `200` if idempotency key matched)

```json
{
  "status": "success",
  "message": "Order placed",
  "data": {
    "order": {
      "_id": "664ord...",
      "restaurantId": "664abc...",
      "customerId": "664u...",
      "type": "delivery",
      "status": "placed",
      "items": [
        {
          "menuItemId": "664item...",
          "name": "Tomato Soup",
          "price": 120,
          "quantity": 2,
          "subtotal": 240
        }
      ],
      "subtotal": 330,
      "deliveryAddress": { ... },
      "specialInstructions": "Extra spicy please",
      "createdAt": "2026-06-17T10:45:00.000Z"
    }
  }
}
```

Item prices are **snapshotted** at order creation — future menu price changes do not affect this order.

---

### List My Orders

```
GET /api/orders
```

**Query parameters**

| Param | Type | Default |
| --- | --- | --- |
| `page` | number | 1 |
| `limit` | number | 20 |

**Response** `200`

```json
{
  "status": "success",
  "message": "Orders",
  "data": {
    "orders": [
      {
        "_id": "664ord...",
        "restaurantId": "664abc...",
        "restaurant": { "name": "Green Leaf Kitchen", "logo": "https://..." },
        "type": "delivery",
        "status": "delivered",
        "items": [ { "name": "Paneer Tikka", "quantity": 2, "price": 260 } ],
        "subtotal": 520,
        "grandTotal": 859,
        "vegFleetOptIn": true,
        "vegFleetAssignmentStatus": "assigned",
        "rating": { "value": 5, "comment": "...", "createdAt": "..." },
        "createdAt": "2026-06-17T20:12:00.000Z"
      }
    ],
    "total": 15,
    "page": 1,
    "pages": 1
  }
}
```

`restaurant` is joined in per page (`{ name, logo }`), or `null` when the
restaurant has since been removed. `rating` is `null` until the order is reviewed.

---

### Get Order Details

```
GET /api/orders/:id
```

`deliveryAssignment` (delivery orders): `{ partnerId, status, assignedAt, pickupOtpVerifiedAt }`.
The customer does **not** receive the rider pickup OTP (the restaurant hands it to the rider);
order history, cancel and payment-verify responses use the same shape.

**Response** `200`

```json
{
  "status": "success",
  "message": "Order",
  "data": {
    "order": {
      "_id": "664ord...",
      "status": "preparing",
      "items": [ ... ],
      "subtotal": 330,
      "createdAt": "..."
    }
  }
}
```

---

## Customer — Reviews

Requires `Authorization: Bearer <accessToken>` with role `customer`.

### Create Review

```
POST /api/reviews/:orderId/review
```

**Body**

```json
{
  "rating": 5,
  "comment": "Absolutely loved the food!"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `rating` | number | Yes | 1–5 |
| `comment` | string | No |  |

**Response** `201`

```json
{
  "status": "success",
  "message": "Review submitted",
  "data": {
    "review": {
      "_id": "664rev...",
      "restaurantId": "664abc...",
      "orderId": "664ord...",
      "userId": "664u...",
      "rating": 5,
      "comment": "Absolutely loved the food!",
      "createdAt": "2026-06-17T11:00:00.000Z"
    }
  }
}
```

Submitting a review automatically recalculates and updates the restaurant's `avgRating` and `totalRatings`.

---

## Owner — Authentication

The owner portal has its own signup and login, separate from `/api/auth/*` — an owner account can never log in at the customer endpoint, and vice versa (see [Authentication](#authentication)).

**The approval flow:**

1. `POST /api/owner/auth/signup` — create the owner account (no approval needed for this step).
2. `POST /api/owner/restaurants` — submit a restaurant profile. This is unrestricted too; it's the application itself, created with `approvalStatus: "pending"`.
3. An admin reviews it and calls `PATCH /api/admin/stores/:id/approve` (or `/reject`) — see [Approve Store](#approve-store).
4. Only once `approvalStatus` is `"active"` can the owner create staff (`POST /api/owner/:restaurantId/staff`) or build out the menu (`POST /api/owner/:restaurantId/categories`, `POST /api/owner/:restaurantId/menu-items`). Before that, all three return `403 RESTAURANT_NOT_APPROVED`. Viewing/editing the restaurant's own profile (`/restaurant`, `/settings`) and uploading its compliance documents (`/documents`) are allowed at any approval status, so the owner can finish assembling their application while waiting on review.

### Sign Up

```
POST /api/owner/auth/signup
```

**No auth required.**

**Body**

```json
{
  "name": "Amir Suhail",
  "email": "owner@example.com",
  "password": "mypassword123",
  "phone": "9876543210"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | Yes | Min 2 chars |
| `email` | string | Yes | Valid email |
| `password` | string | Yes | Min 8 chars |
| `phone` | string | No |  |

Always creates a `restaurant_owner` account.

**Response** `201`

```json
{
  "status": "success",
  "message": "Account created — add a restaurant to begin admin review",
  "data": {
    "user": {
      "_id": "664abc...",
      "name": "Amir Suhail",
      "email": "owner@example.com",
      "role": "restaurant_owner"
    },
    "accessToken": "eyJ..."
  }
}
```

A `refreshToken` cookie is also set automatically.

---

### Log In

```
POST /api/owner/auth/login
```

**No auth required.** Restaurant-owner accounts only — a `customer` or `admin` email/password gets `401 INVALID_CREDENTIALS` here, not a role error.

**Body**

```json
{
  "email": "owner@example.com",
  "password": "mypassword123"
}
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": {
      "_id": "664abc...",
      "name": "Amir Suhail",
      "email": "owner@example.com",
      "role": "restaurant_owner"
    },
    "accessToken": "eyJ..."
  }
}
```

A `refreshToken` HttpOnly cookie is set.

---

### Log Out

```
POST /api/owner/auth/logout
```

**Requires**: `Authorization: Bearer <accessToken>` with role `restaurant_owner`.

Blacklists the access token and clears the `refreshToken` cookie. Behaves identically to `POST /api/auth/logout` — provided here too so the owner portal is fully self-contained.

---

## Owner — Restaurant Management

All owner routes require:

- `Authorization: Bearer <accessToken>` with role `restaurant_owner`
- Scoped routes: `:restaurantId` must belong to the authenticated owner

### List My Restaurants

```
GET /api/owner/restaurants
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Your restaurants",
  "data": { "restaurants": [ { ... } ] }
}
```

---

### Create Restaurant

```
POST /api/owner/restaurants
```

**Body**

```json
{
  "name": "Spice Garden",
  "description": "Authentic Indian cuisine",
  "cuisineTypes": ["Indian", "Mughlai"],
  "address": { "street": "12 Main Road", "city": "Delhi", "state": "Delhi", "pincode": "110001" }
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | Yes |  |
| `address.street` | Yes |  |
| `address.city` | Yes |  |
| `address.state`, `address.pincode` | No | Improve geocoding accuracy |
| `location.coordinates` | No | `[longitude, latitude]` — GeoJSON order. Omit it: the address is geocoded server-side. Only send it when you already have a real point (admin tooling, imports, a map picker) |
| others | No |  |

The map point is derived from `address` — the client never asks an owner for latitude/longitude. Geocoding uses Google when `GOOGLE_MAPS_API_KEY` is set and OpenStreetMap Nominatim otherwise. If the address can't be placed, the request fails with `400 ADDRESS_NOT_FOUND` rather than storing a bogus point. Editing the address later (`PATCH /owner/:restaurantId/restaurant` or `PATCH /owner/:restaurantId/settings`) re-geocodes it, keeping the old point if the lookup fails.

Always created with `approvalStatus: "pending"` — no approval is needed to submit this, it *is* the submission. See [Owner — Authentication](#owner--authentication) for the full flow.

**Response** `201`

---

Base path for all scoped routes: `/api/owner/:restaurantId`. Viewing/editing the profile below, and uploading compliance documents, are allowed regardless of `approvalStatus`; staff and menu routes further down are not (see [Owner — Staff Management](#owner--staff-management) and [Owner — Categories & Subcategories](#owner--categories--subcategories)).

### Get / Update Restaurant Profile

```
GET   /api/owner/:restaurantId/restaurant
PATCH /api/owner/:restaurantId/restaurant
```

`PATCH` body: any subset of `name`, `description`, `cuisineTypes`, `address`, `location`, `isActive`.

---

### Get / Update Settings (name, logo, banner)

```
GET   /api/owner/:restaurantId/settings
PATCH /api/owner/:restaurantId/settings
```

`PATCH` accepts `multipart/form-data`. Optional file fields: `logo` and `banner` (both max
5 MB; JPEG, PNG or WebP only). Scalar text fields: `name`, `description`, `email`, `phone`,
`website`, `establishedYear`. Structured fields: `cuisineTypes`, `address`, `settings`.

`email`/`phone`/`website` are the **restaurant's** public contact details, stored on the
restaurant document. They are not the owner's `User.email` / `User.phone`, which are login
credentials and are edited through `PATCH /api/users/me`.

Over multipart, `cuisineTypes`, `address` and `settings` must be **JSON-encoded strings**
(e.g. `address={"street":"12 MG Rd","city":"Pune"}`) — they are decoded server-side. A value
that isn't valid JSON, or that decodes to the wrong shape (`address`/`settings` must be
objects, `cuisineTypes` an array), returns `400 VALIDATION_ERROR` rather than being stored
as-is.

`address` is merged field-by-field, so sending only `{"street":"…"}` leaves the stored city,
state and pincode intact. The map point is re-geocoded from the **merged** address; a
geocoder miss leaves the existing coordinates alone rather than failing the save.

Keys omitted from `settings` are left untouched (this is how `gstPercent` and
`serviceChargePercent` keep their values); a key sent as `""` clears that field. `licenseExpiry`
and `tradeLicenseExpiry` store `null` when blank.

The banner is stored on the restaurant's **`bannerImage`** field — not `coverImage`, which is
a separate field this endpoint never writes.

A replaced `logo` or `banner` is deleted from Cloudinary after the database write succeeds;
if the write fails, the newly uploaded files are removed instead. An over-limit file returns
`400 LIMIT_FILE_SIZE` with `details.field` naming the input, and an unsupported format returns
`400 INVALID_FILE_TYPE` — neither is silently discarded behind a `200`.

---

### Get / Update Operating Hours

```
GET   /api/owner/:restaurantId/settings/hours
PATCH /api/owner/:restaurantId/settings/hours
```

**PATCH body**

```json
{
  "operatingHours": [
    { "day": "monday", "isOpen": true, "openTime": 900, "closeTime": 2200 }
  ]
}
```

`openTime`/`closeTime` are integers in HHMM format.

---

### Get / Update Delivery Config

```
GET   /api/owner/:restaurantId/settings/delivery
PATCH /api/owner/:restaurantId/settings/delivery
```

**PATCH body**

```json
{
  "radiusKm": 10,
  "baseCharge": 30,
  "freeThreshold": 500,
  "estimatedMinutes": 45
}
```

---

### Compliance Documents

Scans of the documents behind the licence numbers in `settings` — what admin reviews to
approve a store (`GET /api/admin/stores/:id` returns the same array, and
`PATCH /api/admin/stores/:id/documents/:docId` marks one verified or rejected).

Allowed at any `approvalStatus`: uploading these is how a pending store gets approved, and
how a rejected one answers what admin asked for.

```
GET    /api/owner/:restaurantId/documents
GET    /api/owner/:restaurantId/documents/:docId/file
POST   /api/owner/:restaurantId/documents
DELETE /api/owner/:restaurantId/documents/:docId
```

`GET .../:docId/file` streams the document's bytes with its real `Content-Type` and
`Content-Disposition: inline`. **The `url` on a document is not a link you can open** —
read the file through this endpoint (or, admin-side, through
`GET /api/admin/stores/:id/documents/:docId/file`) instead. Two reasons:

* Cloudinary refuses to deliver PDFs unless the account enables "Allow delivery of PDF and
  ZIP files"; the asset's own URL answers `401`, and signing it or storing it as
  `type: authenticated` does not lift that. The block keys on the URL's file extension, so
  PDFs are uploaded to the `raw` resource type with no extension, and the recorded
  `mimeType` is reapplied when the file is served. Documents stored before this endpoint
  existed are recovered through an api-key-signed download URL, so nothing needs re-uploading.
* A delivery URL is readable by anyone holding it, and these are the owner's FSSAI licence,
  PAN card and bank statement. Going through the API means the caller's own session decides
  access. For the same reason `documents` and `adminNotes` are projected out of every
  customer-facing restaurant read.

`type` is one of `fssai_license`, `business_registration`, `gst_certificate`, `pan_card`,
`address_proof`, `bank_statement`.

**POST** — `multipart/form-data`, one document per request:

| Field      | Type   | Notes                                              |
| ---------- | ------ | -------------------------------------------------- |
| `type`     | string | the document type, from the list above              |
| `document` | file   | JPEG, PNG, WebP or PDF, max 5 MB                    |

Each type has exactly one slot. Uploading again replaces the stored file, resets its
`status` to `"pending"`, and deletes the superseded asset — so a rejected document is
corrected by uploading a new copy, not by accumulating a second entry. A document already
marked `"verified"` cannot be replaced or deleted by the owner: both answer
`409 DOCUMENT_VERIFIED`.

**Response** (`GET`, `POST` and `DELETE` all return the full current array)

```json
{
  "status": "success",
  "message": "Document uploaded",
  "data": {
    "documents": [
      {
        "_id": "665f...",
        "type": "fssai_license",
        "url": "https://res.cloudinary.com/.../fssai_license_1712345678",
        "name": "fssai-certificate.pdf",
        "mimeType": "application/pdf",
        "publicId": "yulostores/restaurants/.../fssai_license_1712345678",
        "resourceType": "raw",
        "status": "pending",
        "uploadedAt": "2026-09-03T10:12:00.000Z"
      }
    ]
  }
}
```

---

## Owner — Staff Management

Base path: `/api/owner/:restaurantId/staff`

**Requires the restaurant to be approved** — every route below (including `GET`) returns `403 RESTAURANT_NOT_APPROVED` until an admin sets `approvalStatus` to `"active"` via `PATCH /api/admin/stores/:id/approve`. See [Owner — Authentication](#owner--authentication).

### List Staff

```
GET /api/owner/:restaurantId/staff
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Staff members",
  "data": {
    "staff": [
      { "_id": "664s...", "name": "Ravi Kumar", "role": "waiter", "staffCode": "W01", "phone": "9876543210", "email": "ravi@x.com", "isActive": true, "sessionVersion": 0 }
    ]
  }
}
```

`phone` is `null` for members created before phone login existed — they cannot sign in
until the owner adds a number.

---

### Create Staff Member

```
POST /api/owner/:restaurantId/staff
```

**Body**

```json
{
  "name": "Ravi Kumar",
  "role": "waiter",
  "phone": "9876543210",
  "email": "ravi@example.com"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | Yes | 1–60 chars |
| `role` | `"waiter"` \| `"chef"` | Yes | `chef` = kitchen display; waiter routes check for `waiter`, kitchen routes check for `chef` |
| `phone` | string | Yes | Indian mobile number — what the member signs in with (an OTP is sent to it). `+91 98765 43210`, `098765 43210` and `9876543210` are all accepted and stored as the 10 digits. Unique among the restaurant's **active** staff (a deactivated member's number can be given to someone new); the same number may be staff at other restaurants. |
| `email` | string | No |  |

The server assigns `staffCode` (`W01`, `W02`… / `C01`, `C02`…), now only a short display id.
There is no PIN.

**Response** `201` — `data: { staff }`

**Errors** — `400 VALIDATION_ERROR` (missing name, bad role, invalid phone), `409 PHONE_TAKEN`
(another member here already has that number).

---

### Update Staff Member

```
PATCH /api/owner/:restaurantId/staff/:staffId
```

**Body** — any of `name`, `phone`, `email`, `isActive`

Changing `phone`, or setting `isActive: false`, **ends every existing session** of that member
at once: their `sessionVersion` is bumped (their tokens stop working on the next request) and
their open kitchen/floor sockets are disconnected. `409 PHONE_TAKEN` as on create — also when
reactivating a member whose number has since been given to another active member.

---

### Deactivate Staff Member

```
DELETE /api/owner/:restaurantId/staff/:staffId
```

Soft delete — sets `isActive: false` and ends the member's sessions, as above.

**Response** `200` — `data: null`

---

## Owner — Categories & Subcategories

Base path: `/api/owner/:restaurantId/categories`

**Requires the restaurant to be approved** — every route below (including `GET`) returns `403 RESTAURANT_NOT_APPROVED` until an admin sets `approvalStatus` to `"active"` via `PATCH /api/admin/stores/:id/approve`. See [Owner — Authentication](#owner--authentication).

### List Categories

```
GET /api/owner/:restaurantId/categories
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Categories",
  "data": {
    "categories": [
      {
        "_id": "664cat...",
        "restaurantId": "664abc...",
        "name": "Starters",
        "sortOrder": 1,
        "isVisible": true
      }
    ]
  }
}
```

---

### Create Category

```
POST /api/owner/:restaurantId/categories
```

**Body**

```json
{
  "name": "Starters",
  "sortOrder": 1
}
```

**Response** `201`

```json
{
  "status": "success",
  "message": "Category created",
  "data": {
    "category": { ... }
  }
}
```

---

### Update Category

```
PATCH /api/owner/:restaurantId/categories/:cId
```

**Body**

```json
{
  "name": "Appetizers",
  "sortOrder": 2,
  "isVisible": false
}
```

**Response** `200`

---

### Delete Category

```
DELETE /api/owner/:restaurantId/categories/:cId
```

**Response** `200` — `data: null`

---

### List Subcategories

```
GET /api/owner/:restaurantId/categories/:cId/subcategories
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Subcategories",
  "data": {
    "subCategories": [
      {
        "_id": "664sub...",
        "categoryId": "664cat...",
        "name": "Soups",
        "sortOrder": 1
      }
    ]
  }
}
```

---

### Create Subcategory

```
POST /api/owner/:restaurantId/categories/:cId/subcategories
```

**Body**

```json
{
  "name": "Soups",
  "sortOrder": 1
}
```

**Response** `201`

---

### Update Subcategory

```
PATCH /api/owner/:restaurantId/categories/:cId/subcategories/:sId
```

---

### Delete Subcategory

```
DELETE /api/owner/:restaurantId/categories/:cId/subcategories/:sId
```

---

## Owner — Menu Items

Base path: `/api/owner/:restaurantId/menu-items`

**Requires the restaurant to be approved** — every route below (including `GET`) returns `403 RESTAURANT_NOT_APPROVED` until an admin sets `approvalStatus` to `"active"` via `PATCH /api/admin/stores/:id/approve`. See [Owner — Authentication](#owner--authentication).

### List Menu Items

```
GET /api/owner/:restaurantId/menu-items
```

Returns all items (including unavailable) for management purposes.

**Response** `200`

```json
{
  "status": "success",
  "message": "Menu items",
  "data": {
    "items": [
      {
        "_id": "664item...",
        "restaurantId": "664abc...",
        "categoryId": "664cat...",
        "subCategoryId": "664sub...",
        "name": "Tomato Soup",
        "description": "Fresh tomatoes blended smooth",
        "foodType": "veg",
        "sellingPrice": 150,
        "discountedPrice": 120,
        "effectivePrice": 120,
        "prepTime": 10,
        "ingredients": ["tomato", "cream"],
        "image": "https://...",
        "isAvailable": true,
        "createdAt": "2026-06-01T10:00:00.000Z"
      }
    ]
  }
}
```

---

### Create Menu Item

```
POST /api/owner/:restaurantId/menu-items
```

**Content-Type:** `multipart/form-data`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | Yes |  |
| `description` | string | No |  |
| `foodType` | `"veg"` | `"non_veg"` | `"egg"` | Yes |  |
| `categoryId` | string | Yes | ObjectId |
| `subCategoryId` | string | No | ObjectId |
| `sellingPrice` | number | Yes | MRP |
| `discountedPrice` | number | No | Offer price; `effectivePrice` uses this if set |
| `prepTime` | number | No | Minutes |
| `ingredients` | JSON array string | No | e.g. `'["tomato","cream"]'` |
| `image` | file | No | Max 5 MB |

**Response** `201`

```json
{
  "status": "success",
  "message": "Menu item created",
  "data": {
    "item": { ... }
  }
}
```

---

### Get Menu Item

```
GET /api/owner/:restaurantId/menu-items/:itemId
```

**Response** `200`

---

### Update Menu Item

```
PATCH /api/owner/:restaurantId/menu-items/:itemId
```

**Content-Type:** `multipart/form-data` (same fields as create — all optional)

If a new `image` is uploaded, the old Cloudinary image is deleted automatically after the DB write succeeds.

**Response** `200`

---

### Delete Menu Item (soft)

```
DELETE /api/owner/:restaurantId/menu-items/:itemId
```

Sets `isAvailable: false`. Does not hard-delete to preserve order history.

**Response** `200` — `data: null`

---

### Toggle Availability

```
PATCH /api/owner/:restaurantId/menu-items/:itemId/toggle
```

**Body** — none

**Response** `200`

```json
{
  "status": "success",
  "message": "Availability toggled",
  "data": {
    "isAvailable": false
  }
}
```

---

### Update Ingredients

```
PATCH /api/owner/:restaurantId/menu-items/:itemId/ingredients
```

**Body**

```json
{
  "ingredients": ["tomato", "basil", "mozzarella"]
}
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Ingredients updated",
  "data": {
    "item": { ... }
  }
}
```

---

## Owner — Tables & QR

Base path: `/api/owner/:restaurantId/tables`

### List Tables

```
GET /api/owner/:restaurantId/tables
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Tables",
  "data": {
    "tables": [
      {
        "_id": "664tbl...",
        "identifier": "T1",
        "capacity": 4,
        "isActive": true,
        "qrCode": {
          "url": "https://yourdomain.com/menu?restaurantId=664abc...&tableId=664tbl...",
          "imageUrl": "data:image/png;base64,...",
          "status": "active"
        }
      }
    ]
  }
}
```

---

### Create Table

```
POST /api/owner/:restaurantId/tables
```

**Body**

```json
{
  "identifier": "T1",
  "capacity": 4
}
```

**Response** `201`

---

### Update Table

```
PATCH /api/owner/:restaurantId/tables/:tableId
```

**Body**

```json
{
  "capacity": 6,
  "isActive": true
}
```

**Response** `200`

---

### Delete Table

```
DELETE /api/owner/:restaurantId/tables/:tableId
```

**Response** `200` — `data: null`

---

### Generate QR Code

```
POST /api/owner/:restaurantId/tables/:tableId/qr
```

Generates a QR code for the table. The QR URL encodes the `tableId` so the waiter can scan and identify the table exactly.

**Body** — none

**Response** `200`

```json
{
  "status": "success",
  "message": "QR generated",
  "data": {
    "qr": {
      "url": "https://yourdomain.com/menu?restaurantId=664abc...&tableId=664tbl...",
      "imageUrl": "https://res.cloudinary.com/... (or base64 data URL if Cloudinary not configured)",
      "tableNumber": "T1",
      "qrDataUrl": "data:image/png;base64,iVBORw0KGgo..."
    }
  }
}
```

---

### Void QR Code

```
PATCH /api/owner/:restaurantId/tables/:tableId/qr/void
```

Invalidates the current QR token. Any waiter scan with the old token will fail.

**Body** — none

**Response** `200` — `data: null`

---

## Owner — Orders

Base path: `/api/owner/:restaurantId/orders`

### Order approval

Every **customer** order waits for the restaurant before anyone cooks it. That covers
delivery app checkout, the raw `POST /api/orders`, and the table QR (`yulo_menu`). Such an
order is created with `status: "placed"`, which now means *waiting for the restaurant to
accept*:

- The chef KDS queue, the waiter's sessions and the rider search all ignore a `placed`
  order.
- The chef and waiter status endpoints answer `409 ORDER_AWAITING_APPROVAL` for one.
- The owner portal accepts the order (→ `confirmed`: it reaches the kitchen and floor, and a
  delivery order starts rider search) or rejects it (→ `cancelled`, with a reason the
  customer sees).

**Waiter-placed orders skip this step.** The waiter took the order in person, so they are
created `confirmed` (history: `placed` then `confirmed`, both by the waiter).

Sockets:

| Event | Room | When |
|---|---|---|
| `order_awaiting_approval` | `owner:<restaurantId>` (joined by `join_restaurant`) | a customer order is placed |
| `order_payment_updated` | `owner:<restaurantId>` | a waiting online order's payment settles (`awaitingPayment` becomes `false`) |
| `new_order` | `kitchen:<id>` + `floor:<id>` (waiters only) | the restaurant accepts an order (not echoed back to the owner) |
| `new_order` | `restaurant:<id>` + `kitchen:<id>` | a waiter places an order (pre-approved) |
| `order_status_updated` | as before, now with `cancellationReason` | accept / reject / cancel / timeout and every later change |

**Every exit from `placed`:**

| Exit | Who | Result |
|---|---|---|
| `PATCH …/orders/:id/accept` | owner | `confirmed` |
| `PATCH …/orders/:id/reject` | owner | `cancelled`, `cancelledBy: "restaurant"` |
| `POST /api/orders/:id/cancel` | the customer who placed it | `cancelled`, `cancelledBy: "customer"`, reason `"Cancelled by you"` — the customer may also cancel later, see [Refunds & Cancellations](#refunds--cancellations) |
| Nobody answers within `ORDER_APPROVAL_TIMEOUT_MINUTES` (env, default 15) | system sweep, every minute | `cancelled`, `cancelledBy: "system"`, reason `"The restaurant didn't respond in time"` |

These rules are enforced inside `updateOrderStatus` itself, so no caller can bypass them.
Only these roles can leave `placed`, and an online order can only be confirmed once it is
paid; the check runs atomically with the status change.

**Refunds.** Paid online orders that are rejected, time out or are cancelled are now
**refunded automatically through Razorpay** — see [Refunds & Cancellations](#refunds--cancellations).
`refundStatus` (`none | pending | refunded`) is kept in step with the new `refund` object.
A late `payment.failed` webhook never downgrades a captured payment.

#### Pending orders (the inbox)

```
GET /api/owner/:restaurantId/orders/pending
```

Every `placed` order, **oldest first**, not paginated (capped at 200). Each is enriched like
*List Orders*, plus:

- `awaitingPayment: true` marks an online order the customer hasn't paid for yet. It is
  listed, but accepting it answers `409 PAYMENT_PENDING`.

```json
{ "data": { "orders": [ { "_id": "...", "status": "placed", "awaitingPayment": false, "...": "..." } ],
            "count": 1,
            "rejectionReasons": ["Restaurant is too busy right now", "One or more items are out of stock", "..."],
            "approvalTimeoutMinutes": 15 } }
```

#### Accept

```
PATCH /api/owner/:restaurantId/orders/:orderId/accept
```

`placed` → `confirmed`, sets `acceptedAt`, and appends a `byRole: "owner"` history entry.
Returns `{ order }`, enriched.

For a veg-fleet order, the 3-minute rider-search countdown (`vegFleetSearchDeadline`)
**starts at acceptance**, not at checkout: it is `null` while the order is `placed`, and
`POST /api/orders/:id/veg-fleet/keep-waiting` answers `409 ORDER_AWAITING_APPROVAL` until then.

| Error | When |
|---|---|
| `409 ORDER_ALREADY_DECIDED` | the order is no longer `placed` |
| `409 PAYMENT_PENDING` | online order not yet paid |
| `404 NOT_FOUND` | not this restaurant's order |

#### Reject

```
PATCH /api/owner/:restaurantId/orders/:orderId/reject
{ "reason": "One or more items are out of stock" }
```

`reason` is required (3–200 characters) and is shown to the customer. The bare chip text
`"Other"` is rejected with `400`; the owner has to type the actual reason. The order becomes
`cancelled`, with `cancellationReason`, `cancelledBy: "restaurant"` and `cancelledAt` set. A rejected dine-in round drops off the bill like any cancelled round.

A dine-in round that is still `placed` is **not billed**: it is left out of the bill
`subtotal` and `items` and reported as `awaitingApprovalCount`. It still holds the bill open
(`409 ORDERS_PENDING` on generate or pay) until it is accepted or rejected. Same errors as *Accept*,
except `PAYMENT_PENDING`.

> A paid order that is rejected is flagged `refundStatus: "pending"` (see above). It is
> **not refunded automatically**, because no refund integration exists yet.

### List Orders

```
GET /api/owner/:restaurantId/orders
```

**Query parameters**

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `status` | string | (all) | Filter by status |
| `type` | `"dine_in"` | `"delivery"` | (all) |  |
| `tableId` | string | (all) | Only orders for one table |
| `page` | number | 1 |  |
| `limit` | number | 20 |  |

**Response** `200`

Every order is returned enriched — the raw document plus the resolved table, the customer
it is for, the staff member who rang it in, the waiter assigned to the sitting, and the
sitting itself:

```json
{
  "status": "success",
  "message": "Orders",
  "data": {
    "orders": [
      {
        "_id": "664ord...",
        "tableNumber": "T4",
        "tableId": "664tbl...",
        "batchNumber": 2,
        "placedBy": "waiter",
        "status": "served",
        "servedAt": "2026-09-05T06:44:10.000Z",
        "customerName": "Priya Sharma",
        "customerPhone": "9876543210",
        "customer": { "_id": "664usr...", "name": "Priya Sharma", "phone": "9876543210", "type": "customer" },
        "table":   { "_id": "664tbl...", "identifier": "T4", "capacity": 4 },
        "staff":   { "_id": "664stf...", "name": "Ravi", "role": "waiter", "staffCode": "W01" },
        "waiter":  { "_id": "664stf...", "name": "Ravi", "role": "waiter", "staffCode": "W01" },
        "session": { "_id": "664sess...", "status": "open", "openedAt": "...", "guestCount": 3, "batchCount": 2 },
        "statusHistory": [
          { "status": "placed",  "at": "...", "byRole": "waiter", "staff": { "name": "Ravi", "role": "waiter" } },
          { "status": "ready",   "at": "...", "byRole": "chef",   "staff": { "name": "Asha", "role": "chef" } },
          { "status": "served",  "at": "...", "byRole": "waiter", "staff": { "name": "Ravi", "role": "waiter" } }
        ]
      }
    ],
    "total": 200,
    "page": 1,
    "pages": 10
  }
}
```

`placedBy` is `"waiter"`, `"guest"` (table QR, no account) or `"customer"` (app) — it is
what distinguishes the two cases where `staff` is `null`.

#### Who the order is for

`placedBy`/`staff` answer which door the order came through and who rang it in. `customer`
answers a different question — who it is *for* — and is populated the same way regardless
of that door, so no client has to branch on order type to name a customer:

| Door | `userId` | `customerName` / `customerPhone` | `customer.type` |
|---|---|---|---|
| App customer (delivery, takeaway, or signed in at a table QR) | set | snapshotted from the account at placement | `"customer"` |
| QR guest with no account | `null` | snapshotted from the sitting's `guestName`/`guestPhone` | `"guest"` |
| Waiter-placed walk-in who gave no details | `null` | `null` | `customer` is `null` |

`customerName`/`customerPhone` are **snapshots taken at placement**, the same convention as
`items[].price` and `tableNumber` — an order reads the way it was taken even if the account
is renamed afterwards. `customer` is the resolved object built from them on read.

These are the same field names `Bill` uses (see *Owner — Bills*), deliberately: a receipt
and the orders it was assembled from describe the customer identically.

For orders placed before `tableId`/`tableNumber`/`statusHistory` or
`customerName`/`customerPhone` existed, both are resolved on read — the table through the
order's table session, the customer through its account or its sitting — so neither is
empty wherever it is recoverable. `scripts/backfillOrderTableInfo.js` and
`scripts/backfillOrderCustomer.js` write those values onto the documents permanently.

---

### Orders By Table

```
GET /api/owner/:restaurantId/orders/by-table
```

Dine-in orders grouped table → sitting → rounds, which is how the floor reads them: the
table is the unit, and under it sit that sitting's rounds in the order they were placed.

**Query parameters**

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `scope` | `"active"` \| `"today"` \| `"all"` | `"active"` | `active` = an order still in play or a sitting not yet paid |
| `search` | string | — | Matches table number, order id, staff name or item name |

**Response** `200`

```json
{
  "status": "success",
  "message": "Orders by table",
  "data": {
    "scope": "active",
    "tables": [
      {
        "tableId": "664tbl...",
        "tableNumber": "T4",
        "capacity": 4,
        "session": {
          "_id": "664sess...",
          "status": "open",
          "openedAt": "2026-09-05T06:10:00.000Z",
          "guestCount": 3,
          "batchCount": 2,
          "waiter": { "_id": "664stf...", "name": "Ravi", "role": "waiter" }
        },
        "orders": [ { "...enriched order...": "", "round": 1 } ],
        "sittings": [
          {
            "sessionId": "664sess...",
            "status": "open",
            "isOpen": true,
            "openedAt": "2026-09-05T06:10:00.000Z",
            "closedAt": null,
            "guestCount": 3,
            "waiter": { "_id": "664stf...", "name": "Ravi", "role": "waiter" },
            "orders": [ { "...enriched order...": "", "round": 1 } ],
            "itemCount": 4,
            "subtotal": 980,
            "status": "preparing"
          }
        ],
        "summary": {
          "orderCount": 2,
          "itemCount": 7,
          "subtotal": 1720,
          "status": "preparing",
          "firstOrderAt": "...",
          "lastOrderAt": "...",
          "staff": [ { "_id": "664stf...", "name": "Ravi", "role": "waiter" } ]
        }
      }
    ]
  }
}
```

`orders` is the table's rounds flat and chronological; `sittings` is the same rounds split
by the party that ordered them, newest sitting first. The split matters because
`batchNumber` (the round number) restarts with each party — a table reused three times in
an evening otherwise shows "Round 1" three times under one heading, meaning three
different things. Within a sitting, rounds run oldest first.

`summary.status` and each sitting's `status` are headline statuses — the furthest-behind
live ticket, since that is the one the floor still has to chase. An occupied table that
hasn't ordered yet is included, with an empty `orders` array and one empty sitting.

---

### Get Order

```
GET /api/owner/:restaurantId/orders/:orderId
```

Returns one order in the same enriched shape as the list above.

`deliveryAssignment` on delivery orders is the restaurant's view of the rider: `{ status:
unassigned|assigned|picked_up|delivered|failed, partnerId, partner { name, maskedPhone,
vehicleType, vehicleNumber } | null, assignedAt, pickupOtp, pickedUpAt }`. **`pickupOtp`** — the
4-digit code staff read to the rider at handover (the rider enters it to confirm pickup) — is set
only while `status` is `assigned` and the rider hasn't picked up; `null` otherwise. Never the
rider's pay or the offer bookkeeping.

**Response** `200`

---

## Owner — Bills

Base path: `/api/owner/:restaurantId/bills`

### The bill payload

Every bill endpoint in this API — owner, waiter, guest and platform admin — answers with
the **same** bill object, shaped by `services/billView.service.js`. A bill therefore reads
identically in all four portals.

A dine-in bill covers a whole table **sitting** and batches every round the table ordered;
a delivery/takeaway bill wraps exactly one order and mirrors the figures frozen at
checkout, so its total equals what the customer was actually charged.

```json
{
  "_id": "664bill...",
  "billNumber": "INV-000123",
  "reference": "INV-000123",
  "type": "dine_in",
  "status": "paid",

  "restaurant": {
    "_id": "664abc...",
    "name": "Ichimaru Ramen Shop",
    "legalName": "Ichimaru Foods Pvt Ltd",
    "logo": "https://res.cloudinary.com/...",
    "phone": "+91...",
    "email": "hello@ichimaru.in",
    "gstNumber": "27AACR1234F1Z1",
    "panNumber": "ABCDE1234F",
    "fssaiNumber": "H-992-B",
    "address": { "street": "...", "city": "...", "state": "...", "pincode": "..." },
    "isSnapshot": true
  },

  "tableNumber": "21",
  "table": { "_id": "664tbl...", "identifier": "21", "capacity": 4 },
  "guestCount": 3,
  "waiter": { "_id": "664stf...", "name": "Asha", "role": "waiter", "staffCode": "W02" },
  "customer": { "_id": null, "name": null, "phone": "+9199..." },
  "deliveryAddress": { "street": null, "city": null },

  "tableSessionId": "664sess...",
  "sessionCode": "4SESS1",
  "session": {
    "_id": "664sess...", "status": "paid",
    "openedAt": "2026-06-17T12:10:00.000Z", "closedAt": "2026-06-17T14:00:00.000Z",
    "guestCount": 3, "guestPhone": "+9199...", "batchCount": 3
  },
  "openedAt": "2026-06-17T12:10:00.000Z",
  "closedAt": "2026-06-17T14:00:00.000Z",

  "batches": [
    {
      "batchNumber": 1,
      "round": 1,
      "orderId": "664ord...",
      "orderCode": "4ORD01",
      "placedAt": "2026-06-17T12:14:00.000Z",
      "status": "served",
      "placedBy": "waiter",
      "staff": { "_id": "664stf...", "name": "Asha", "role": "waiter" },
      "staffName": "Asha",
      "itemCount": 2,
      "batchTotal": 700,
      "items": [
        { "menuItemId": "664itm...", "name": "Butter Chicken",
          "quantity": 2, "price": 350, "lineTotal": 700, "note": "less spicy" }
      ]
    }
  ],

  "items": [
    { "name": "Butter Chicken", "unitPrice": 350, "quantity": 2,
      "lineTotal": 700, "notes": ["less spicy"] }
  ],
  "itemCount": 2,
  "orderCount": 3,
  "cancelledOrderCount": 0,

  "charges": {
    "subtotal": 1200,
    "discountTotal": 0,
    "gstPercent": 5, "gstAmount": 60,
    "cgstPercent": 2.5, "cgstAmount": 30,
    "sgstPercent": 2.5, "sgstAmount": 30,
    "serviceChargePercent": 10, "serviceChargeAmount": 120,
    "deliveryFee": 0, "platformFee": 0, "tip": 0,
    "grandTotal": 1380
  },
  "discountsApplied": [],

  "payment": {
    "status": "paid",
    "isPaid": true,
    "method": "upi",
    "paidAt": "2026-06-17T14:00:00.000Z",
    "transactionId": "pay_...",
    "intentId": "order_..."
  },
  "paymentMethod": "upi"
}
```

Notes:

| Field | Notes |
| --- | --- |
| `billNumber` | Human receipt number, unique per restaurant and running in issue order (`INV-000123`). Assigned once, at creation, and never recomputed. `null` on bills raised before numbering existed until `scripts/backfillBillDetails.js` is run. |
| `reference` | `billNumber` when there is one, otherwise a short `#ABC123` derived from the bill's id. Always present, so a screen always has something to title the bill with. |
| `restaurant` | The restaurant's details **as they stood when the bill was raised** (`isSnapshot: true`). Falls back to the live record for pre-snapshot bills. |
| `tableNumber` | Snapshotted `Table.identifier`, so a renamed or deleted table doesn't erase it from the receipt. `null` for delivery/takeaway. |
| `charges.cgst*` / `charges.sgst*` | The two intra-state halves of the single `gstPercent` the restaurant configures. Derived — there is no separate CGST/SGST setting. |
| `batches` | Order history: one entry per round, oldest first, **including cancelled rounds** (which carry `status: "cancelled"` and are excluded from `subtotal`). |
| `items` | The same items aggregated across rounds — one line per dish, for the receipt view. |
| Money | All plain rupee numbers, rounded to the paisa. |

---

### List Bills

```
GET /api/owner/:restaurantId/bills
```

**Query parameters**

| Param | Type | Notes |
| --- | --- | --- |
| `status` | `"open"` \| `"paid"` \| `"cancelled"` | Filter |
| `type` | `"dine_in"` \| `"delivery"` \| `"takeaway"` | Filter |
| `tableNumber` | string | Exact table identifier |
| `from` / `to` | ISO date | Filters on `createdAt` |
| `q` | string | Case-insensitive match on `billNumber` or `tableNumber` |
| `page` | number | |
| `limit` | number | |

**Response** `200`

```json
{
  "status": "success",
  "message": "Bills",
  "data": { "bills": [ /* bill payload, above */ ], "total": 42, "page": 1, "pages": 3 }
}
```

---

### Get Bill

```
GET /api/owner/:restaurantId/bills/:billId
```

**Response** `200` — `{ "data": { "bill": { /* bill payload */ } } }`

---

### Get the Bill for an Order

```
GET /api/owner/:restaurantId/orders/:orderId/bill
```

Resolves an order to the bill it landed on: a dine-in order to its table session's bill
(which batches several rounds), a delivery/takeaway order to its own single-order bill.

Answers `200` with `bill: null` — not an error — when the order has not been billed yet,
which is the normal state for a sitting whose bill has never been opened or settled.
`404` only when the order itself doesn't exist under this restaurant.

**Response** `200` — `{ "data": { "bill": { /* bill payload */ } | null } }`

### Mark a Bill Paid / Release a Stuck Payment

```
POST /api/owner/:restaurantId/bills/:billId/mark-paid          { method: "cash"|"upi"|"card" }
POST /api/owner/:restaurantId/bills/:billId/release-payment    → data: { bill }
POST /api/staff/:restaurantId/waiter/sessions/:sessionId/bill/release-payment   → data: { bill }
```

When a guest starts paying online the bill's total is held. If they abandon it, the hold
lapses on its own after 30 minutes with no live payment; **release-payment** lets staff
reopen it straight away. `409 PAYMENT_IN_PROGRESS` while a Razorpay payment for it is
authorized/captured (wait for it to settle), `409 BILL_ALREADY_PAID`. Pending-orders rows
(`GET …/orders/pending`) carry `approvalExpiresAt` — online orders count from payment.

---

## Owner — Discounts

Base path: `/api/owner/:restaurantId/discounts`

Discounts start in `draft` status. They must be explicitly published to become `active`.

Create and update accept either `application/json` or `multipart/form-data`. Send
multipart to attach the offer artwork as an `image` file part (JPEG/PNG/WebP, max 2MB); it
is uploaded to Cloudinary and the resulting URL is stored on the discount's `image` field.
In a multipart body the array fields must be JSON-encoded strings (e.g.
`applicableTableNumbers = ["T5"]`), and numbers may be sent as plain strings.

### List Discounts

```
GET /api/owner/:restaurantId/discounts
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Discounts",
  "data": {
    "discounts": [
      {
        "_id": "664disc...",
        "offerName": "Weekend Special",
        "type": "percentage",
        "percentage": 15,
        "code": "WEEKEND15",
        "applicableTo": "both",
        "minimumOrderValue": 300,
        "startDate": "2026-06-20T00:00:00.000Z",
        "endDate": "2026-06-22T23:59:59.000Z",
        "image": "https://res.cloudinary.com/.../yulostores/discounts/664rest.../offer_1750000000000.jpg",
        "status": "active"
      }
    ]
  }
}
```

---

### Create Discount

```
POST /api/owner/:restaurantId/discounts
```

**Common fields (all types)**

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `type` | see below | Yes | Discriminated union |
| `offerName` | string | Yes |  |
| `code` | string | No | Coupon code (unique per restaurant) |
| `applicableTo` | `"dine_in"` | `"delivery"` | `"both"` | No | Default `"both"` |
| `minimumOrderValue` | number | No | Default 0 |
| `startDate` | ISO date string | Yes |  |
| `endDate` | ISO date string | Yes | Must be after `startDate` |
| `applicableTableNumbers` | string\[\] | No |  |
| `applicableCategories` | ObjectId\[\] | No |  |
| `applicableItems` | ObjectId\[\] | No |  |
| `image` | file | No | Multipart only — offer artwork, JPEG/PNG/WebP up to 2MB |

**Type-specific fields**

`"percentage"`

```json
{
  "type": "percentage",
  "offerName": "Weekend 15% Off",
  "percentage": 15,
  "startDate": "2026-06-20T00:00:00.000Z",
  "endDate": "2026-06-22T23:59:59.000Z"
}
```

| Extra field | Type | Required |
| --- | --- | --- |
| `percentage` | number 1–100 | Yes |

`"flat_amount"`

```json
{
  "type": "flat_amount",
  "offerName": "₹50 Off",
  "flatAmount": 50,
  "minimumOrderValue": 300,
  "startDate": "2026-06-20T00:00:00.000Z",
  "endDate": "2026-06-30T23:59:59.000Z"
}
```

| Extra field | Type | Required |
| --- | --- | --- |
| `flatAmount` | positive number | Yes |

`"free_item"`

```json
{
  "type": "free_item",
  "offerName": "Free Dessert",
  "freeItemId": "664item...",
  "freeItemName": "Gulab Jamun",
  "startDate": "2026-06-17T00:00:00.000Z",
  "endDate": "2026-06-30T23:59:59.000Z"
}
```

| Extra field | Type | Required |
| --- | --- | --- |
| `freeItemId` | ObjectId string | Yes |
| `freeItemName` | string | No |

`"tablewise"`

```json
{
  "type": "tablewise",
  "offerName": "Table 5 Loyalty Discount",
  "flatAmount": 100,
  "applicableTableNumbers": ["T5"],
  "startDate": "2026-06-17T00:00:00.000Z",
  "endDate": "2026-06-30T23:59:59.000Z"
}
```

| Extra field | Type | Required |
| --- | --- | --- |
| `flatAmount` | positive number | Yes |
| `applicableTableNumbers` | string\[\] min 1 | Yes |

**Response** `201`

```json
{
  "status": "success",
  "message": "Discount created",
  "data": {
    "discount": { ... }
  }
}
```

New discounts are created in `draft` status.

---

### Update Discount

```
PATCH /api/owner/:restaurantId/discounts/:dId
```

Same body as create. Full replacement of all fields. A new `image` part replaces the
stored artwork (the previous Cloudinary asset is deleted); omitting it keeps the current
image.

**Response** `200`

---

### Delete Discount

```
DELETE /api/owner/:restaurantId/discounts/:dId
```

**Response** `200` — `data: null`

---

### Publish Discount

```
PATCH /api/owner/:restaurantId/discounts/:dId/publish
```

Transitions status: `draft` → `active`. Fails if discount is already active.

**Body** — none

**Response** `200`

```json
{
  "status": "success",
  "message": "Discount published",
  "data": {
    "discount": { "status": "active", ... }
  }
}
```

---

### Revert to Draft

```
PATCH /api/owner/:restaurantId/discounts/:dId/draft
```

Transitions status: `active` → `draft`. Fails if already draft.

**Body** — none

**Response** `200`

---

## Owner — Loyalty Program

Base path: `/api/owner/:restaurantId/loyalty`

### Get Loyalty Program

```
GET /api/owner/:restaurantId/loyalty
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Loyalty program",
  "data": {
    "program": {
      "_id": "664loy...",
      "restaurantId": "664abc...",
      "isActive": true,
      "pointsPerRupee": 1,
      "redemptionRate": 0.5,
      "minimumRedemption": 100
    }
  }
}
```

---

### Update Loyalty Program

```
PATCH /api/owner/:restaurantId/loyalty
```

Upserts — safe to call even if no program exists yet.

**Body**

```json
{
  "isActive": true,
  "pointsPerRupee": 2,
  "redemptionRate": 0.5,
  "minimumRedemption": 200
}
```

**Response** `200`

---

### List Milestones

```
GET /api/owner/:restaurantId/loyalty/milestones
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Milestones",
  "data": {
    "milestones": [
      {
        "_id": "664mil...",
        "programId": "664loy...",
        "offerName": "Bronze Member Deal",
        "rewardType": "percentage",
        "rewardValue": 5,
        "minimumOrderValue": 300,
        "description": "5% off for loyal customers"
      }
    ]
  }
}
```

---

### Create Milestone

```
POST /api/owner/:restaurantId/loyalty/milestones
```

**Body**

```json
{
  "offerName": "Silver Member Deal",
  "rewardType": "percentage",
  "rewardValue": 10,
  "minimumOrderValue": 500,
  "description": "10% off on every visit"
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `offerName` | string | Display name of the milestone offer |
| `rewardType` | `"free_item"` | `"flat_amount"` | `"percentage"` | `"tablewise"` |  |
| `rewardValue` | number | Amount/percent depending on type |
| `freeItemId` | ObjectId | Required when `rewardType` is `"free_item"` |
| `minimumOrderValue` | number | Minimum order total to unlock reward |
| `startDate` / `endDate` | ISO date | Optional validity window |
| `description` | string |  |

**Response** `201`

---

### Update Milestone

```
PATCH /api/owner/:restaurantId/loyalty/milestones/:mId
```

---

### Delete Milestone

```
DELETE /api/owner/:restaurantId/loyalty/milestones/:mId
```

---

## Owner — Dashboard

Base path: `/api/owner/:restaurantId/dashboard`

All responses are aggregations over the restaurant's data. Use query param `period` to control the date window.

| `period` value | Meaning |
| --- | --- |
| `today` | Calendar day |
| `week` | Last 7 days |
| `month` | Last 30 days |
| `year` | Last 365 days |

---

### KPIs

```
GET /api/owner/:restaurantId/dashboard?period=today
```

**Response** `200`

```json
{
  "status": "success",
  "message": "KPIs",
  "data": {
    "revenue": 12450.00,
    "orders": 87,
    "avgOrderValue": 143.10,
    "dineIn": 54,
    "delivery": 33,
    "cancelledOrders": 3,
    "newCustomers": 12,
    "period": "today"
  }
}
```

---

### Sales Chart

```
GET /api/owner/:restaurantId/dashboard/sales?period=week
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Sales chart",
  "data": {
    "labels": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    "revenue": [1200, 980, 1450, 1100, 1800, 2300, 1620],
    "orders": [10, 8, 12, 9, 15, 19, 14]
  }
}
```

---

### Top Items

```
GET /api/owner/:restaurantId/dashboard/top-items?period=month
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Top items",
  "data": {
    "items": [
      {
        "menuItemId": "664item...",
        "name": "Butter Chicken",
        "totalQuantity": 234,
        "totalRevenue": 46800
      }
    ]
  }
}
```

---

### Recent Orders

```
GET /api/owner/:restaurantId/dashboard/recent-orders
```

Returns last 10 orders.

**Response** `200`

```json
{
  "status": "success",
  "message": "Recent orders",
  "data": {
    "orders": [
      {
        "_id": "664ord...",
        "type": "dine_in",
        "status": "delivered",
        "subtotal": 650,
        "createdAt": "2026-06-17T12:30:00.000Z"
      }
    ]
  }
}
```

---

## Owner — Live Monitor

Base path: `/api/owner/:restaurantId/live-monitor`

Real-time visitor and operational stats backed by Redis.

### Get Stats

```
GET /api/owner/:restaurantId/live-monitor
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Live stats",
  "data": {
    "activeVisitors": 23,
    "openSessions": 7,
    "pendingOrders": 12,
    "todayGMV": 18450.50
  }
}
```

---

### Get Active Visitors

```
GET /api/owner/:restaurantId/live-monitor/visitors
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Active visitors",
  "data": {
    "visitors": [
      {
        "userId": "664u...",
        "name": "Rahul K",
        "lastSeen": 1718617800,
        "tableId": "664tbl..."
      }
    ]
  }
}
```

Visitors expire from Redis after 5 minutes of inactivity.

---

### Get Repeat Visitors

```
GET /api/owner/:restaurantId/live-monitor/repeat
```

Customers who have placed more than one order at this restaurant.

**Response** `200`

```json
{
  "status": "success",
  "message": "Repeat visitors",
  "data": {
    "visitors": [
      {
        "_id": "664u...",
        "name": "Priya S",
        "email": "priya@example.com",
        "orderCount": 8
      }
    ]
  }
}
```

---

### Create Targeted Offer

```
POST /api/owner/:restaurantId/live-monitor/offer
```

Creates a discount and broadcasts it in real time to all active visitors via Socket.IO.

**Body**

```json
{
  "offerName": "Flash 10% Off — Next 30 mins",
  "type": "percentage",
  "percentage": 10,
  "startDate": "2026-06-17T14:00:00.000Z",
  "endDate": "2026-06-17T14:30:00.000Z"
}
```

Same body schema as `POST /api/owner/:restaurantId/discounts`.

**Response** `201`

```json
{
  "status": "success",
  "message": "Targeted offer created and broadcast",
  "data": {
    "discount": { ... }
  }
}
```

The offer is emitted as a `targeted_offer` Socket.IO event to the `restaurant:<restaurantId>` room.

---

## Admin

All admin routes require `Authorization: Bearer <accessToken>` with role `admin`, and live under `/api/admin`. Any other role gets `403 FORBIDDEN`. Every state-changing action is recorded in an internal activity log (`adminId`, `action`, `targetType`, `targetId`, `metadata`) — not exposed via its own endpoint yet.

Every list endpoint below (`stores`, `customers`, `delivery-partners`, `tickets`) shares the same pagination shape — `?page=&limit=` in, `{ ..., total, page, pages }` out — so a single `usePaginatedQuery` hook can drive all four admin tables.

### Admin — Authentication

```
POST /api/admin/auth/login
```

**No auth required.** Admin accounts only — a `customer` or `restaurant_owner` email/password gets `401 INVALID_CREDENTIALS` here, not a role error.

**There is no public admin signup endpoint.** Admin accounts are provisioned via `scripts/seedSuperAdmin.js <email> <password>` (run against the target `MONGODB_URI`) or, once one admin exists, could be created by another admin through a future internal endpoint.

**Body**

```json
{
  "email": "admin@example.com",
  "password": "mypassword123"
}
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": {
      "_id": "664abc...",
      "name": "Super Admin",
      "email": "admin@example.com",
      "role": "admin"
    },
    "accessToken": "eyJ..."
  }
}
```

A `refreshToken` HttpOnly cookie is set.

```
POST /api/admin/auth/logout
```

**Requires**: `Authorization: Bearer <accessToken>` with role `admin`. Blacklists the access token and clears the `refreshToken` cookie.

---

### Quick Reference

| Method | Path | Body | Description |
| --- | --- | --- | --- |
| `POST` | `/api/admin/auth/login` | `{ email, password }` | [Admin login](#admin--authentication) |
| `GET` | `/api/admin/dashboard` | — | [Platform KPI totals](#platform-overview) |
| `GET` | `/api/admin/dashboard/revenue-overview?range=` | — | [Revenue chart points](#revenue-overview) |
| `GET` | `/api/admin/reports/top-stores?limit=` | — | [Top stores by revenue](#top-stores) |
| `GET` | `/api/admin/reports/top-delivery-partners?limit=` | — | [Top delivery partners by deliveries](#top-delivery-partners) |
| `GET` | `/api/admin/stores?status=&plan=&search=&page=&limit=` | — | [List stores + tab counts](#list-stores) |
| `GET` | `/api/admin/stores/:id` | — | [Get one store](#get-store) |
| `PATCH` | `/api/admin/stores/:id/approve` | none | [Approve → ](#approve-store)`active` |
| `PATCH` | `/api/admin/stores/:id/reject` | `{ reason }` | [Reject → ](#reject-store)`rejected` |
| `PATCH` | `/api/admin/stores/:id/suspend` | none | [Suspend → ](#suspend-store)`suspended`[ (from ](#suspend-store)`active`[ only)](#suspend-store) |
| `PATCH` | `/api/admin/stores/:id/reactivate` | none | [Reactivate → ](#reactivate-store)`active`[ (from ](#reactivate-store)`suspended`[ only)](#reactivate-store) |
| `PATCH` | `/api/admin/stores/:id` | whitelisted fields | [Update store profile](#update-store) |
| `POST` | `/api/admin/stores/:id/notes` | `{ note }` | [Add internal note](#add-admin-note) |
| `GET` | `/api/admin/stores/:id/documents/:docId/file` | — | [View a document](#view-document) |
| `PATCH` | `/api/admin/stores/:id/documents/:docId` | `{ status }` | [Verify/reject a document](#verify-document) |
| `DELETE` | `/api/admin/stores/:id` | — | [Soft-remove store](#remove-store) |
| `GET` | `/api/admin/bills?restaurantId=&status=&type=&tableNumber=&from=&to=&q=&page=&limit=` | — | [List bills platform-wide](#admin--bills) |
| `GET` | `/api/admin/bills/:billId` | — | [Get one bill](#admin--bills) |
| `GET` | `/api/admin/customers?search=&status=&page=&limit=` | — | [List customers](#list-customers) |
| `GET` | `/api/admin/customers/:id` | — | [Get one customer](#get-customer) |
| `PATCH` | `/api/admin/customers/:id/status` | `{ isActive }` | [Activate/deactivate customer](#set-customer-status) |
| `GET` | `/api/admin/delivery-partners?search=&status=&page=&limit=` | — | [List delivery partners](#list-delivery-partners) |
| `POST` | `/api/admin/delivery-partners` | `multipart/form-data` | [Onboard delivery partner + documents](#create-delivery-partner) |
| `GET` | `/api/admin/delivery-partners/:id` | — | [Get one delivery partner](#get-delivery-partner) |
| `PATCH` | `/api/admin/delivery-partners/:id` | whitelisted fields | [Update delivery partner](#update-delivery-partner) |
| `DELETE` | `/api/admin/delivery-partners/:id` | — | [Hard-remove delivery partner](#remove-delivery-partner) |
| `GET` | `/api/admin/tickets?status=&priority=&category=&page=&limit=` | — | [List support tickets](#list-tickets) |
| `GET` | `/api/admin/tickets/:id` | — | [Get one ticket](#get-ticket) |
| `PATCH` | `/api/admin/tickets/:id` | `{ status?, priority?, assignedTo? }` | [Update ticket](#update-ticket) |
| `POST` | `/api/admin/tickets/:id/messages` | `{ text }` | [Reply to ticket](#add-message) |

---

### Admin — Stores

Base path: `/api/admin/stores`

#### List Stores

```
GET /api/admin/stores
```

**Query parameters**

| Param | Type | Notes |
| --- | --- | --- |
| `status` | `"pending"` | `"active"` | `"suspended"` | `"rejected"` | `"expired"` | Filters by `approvalStatus` |
| `plan` | `"trial"` | `"basic"` | `"standard"` | `"premium"` |  |
| `search` | string | Case-insensitive match on `name` |
| `page` | number | Default 1 |
| `limit` | number | Default 20 |

**Response** `200`

```json
{
  "status": "success",
  "message": "Stores",
  "data": {
    "stores": [ { "_id": "664abc...", "name": "Spice Garden", "approvalStatus": "pending", "plan": "trial", "ownerId": { "_id": "664u...", "name": "Amir", "email": "amir@x.com", "phone": "+91..." } } ],
    "total": 42,
    "page": 1,
    "pages": 3,
    "statusCounts": { "pending": 5, "active": 30, "suspended": 2, "rejected": 3, "expired": 2 }
  }
}
```

`statusCounts` powers the All / Pending / Active / Suspended / Expired / Rejected tab counts and is computed over the full collection, independent of `status`/`plan`/`search` filters.

---

#### Get Store

```
GET /api/admin/stores/:id
```

Populates `ownerId` with `name email phone`. `404 NOT_FOUND` if the store doesn't exist.

**Response** `200` — `data: { store }`

---

#### Approve Store

```
PATCH /api/admin/stores/:id/approve
```

**Body** — none

Sets `approvalStatus: 'active'`, `reviewedAt: now`, `reviewedBy: <adminId>`. Logs `STORE_APPROVED`.

**Response** `200` — `data: { store }`

---

#### Reject Store

```
PATCH /api/admin/stores/:id/reject
```

**Body**

```json
{ "reason": "Uploaded FSSAI license has expired" }
```

| Field | Type | Required |
| --- | --- | --- |
| `reason` | string | Yes, min 1 char |

Sets `approvalStatus: 'rejected'`, `rejectionReason`, `reviewedAt`, `reviewedBy`. Logs `STORE_REJECTED` with `metadata: { reason }`.

**Response** `200` — `data: { store }`

---

#### Suspend Store

```
PATCH /api/admin/stores/:id/suspend
```

**Body** — none

Only allowed from `approvalStatus: 'active'` — otherwise `400 INVALID_STATE`. Logs `STORE_SUSPENDED`.

**Response** `200` — `data: { store }`

---

#### Reactivate Store

```
PATCH /api/admin/stores/:id/reactivate
```

**Body** — none

Only allowed from `approvalStatus: 'suspended'` — otherwise `400 INVALID_STATE`. Logs `STORE_REACTIVATED`.

**Response** `200` — `data: { store }`

---

#### Update Store

```
PATCH /api/admin/stores/:id
```

**Body** — any subset of a fixed whitelist; any other field is silently dropped

| Field | Notes |
| --- | --- |
| `name` |  |
| `description` |  |
| `cuisineTypes` |  |
| `address` |  |
| `delivery` |  |
| `settings` |  |
| `plan` |  |

**Response** `200` — `data: { store }`

---

#### Add Admin Note

```
POST /api/admin/stores/:id/notes
```

**Body**

```json
{ "note": "Owner confirmed correct GST number over phone" }
```

Pushes `{ note, addedBy: <adminId>, addedAt: now }` onto `adminNotes`. Logs `STORE_NOTE_ADDED`.

**Response** `200` — `data: { store }`

---

#### View Document

```
GET /api/admin/stores/:id/documents/:docId/file
```

Streams the document's bytes with its real `Content-Type` and `Content-Disposition:
inline`, for previewing it inside the admin portal. **Do not link to the `url` on the
document** — Cloudinary refuses to deliver PDFs on a default-configured account, and a
delivery URL is public to anyone holding it. See [Compliance
Documents](#compliance-documents) for the full reasoning.

**Response** `200` — the file itself (not a JSON envelope). `404` if the store or document
doesn't exist; `502 DOCUMENT_UNAVAILABLE` if storage can't produce the file.

---

#### Verify Document

```
PATCH /api/admin/stores/:id/documents/:docId
```

**Body**

```json
{ "status": "verified" }
```

| Field | Type | Notes |
| --- | --- | --- |
| `status` | `"verified"` | `"rejected"` |  |

Updates the matching entry inside the store's `documents` array in place. `404 NOT_FOUND` if the store or the document id doesn't match.

**Response** `200` — `data: null`

---

#### Remove Store

```
DELETE /api/admin/stores/:id
```

Soft-delete only — sets `isActive: false`; `approvalStatus` is left unchanged. Order/bill history referencing this `restaurantId` is preserved. Logs `STORE_REMOVED`.

**Response** `200` — `data: { store }`

---

### Admin — Bills

Base path: `/api/admin/bills`

Platform-wide bill oversight — the individual receipt behind the revenue figures the
finance and dashboard endpoints report in aggregate. Responses use the same bill payload
as the owner endpoints ([see above](#the-bill-payload)), so a bill escalated to the
platform reads exactly as the restaurant, the waiter and the paying guest saw it.

#### List Bills

```
GET /api/admin/bills
```

**Query parameters**

| Param | Type | Notes |
| --- | --- | --- |
| `restaurantId` | ObjectId | Scope to one store |
| `status` | `"open"` \| `"paid"` \| `"cancelled"` | Filter |
| `type` | `"dine_in"` \| `"delivery"` \| `"takeaway"` | Filter |
| `tableNumber` | string | Exact table identifier |
| `from` / `to` | ISO date | Filters on `createdAt` |
| `q` | string | Case-insensitive match on `billNumber`, `tableNumber` or the store name recorded on the bill |
| `page` / `limit` | number | |

Every row carries `restaurant` — from the bill's own snapshot, or resolved live for bills
raised before snapshots existed — so a cross-restaurant listing always names the store.

**Response** `200` — `data: { bills, total, page, pages }`

#### Get Bill

```
GET /api/admin/bills/:billId
```

**Response** `200` — `data: { bill }`

---

### Admin — Customers

Base path: `/api/admin/customers`

#### List Customers

```
GET /api/admin/customers
```

**Query parameters**

| Param | Type | Notes |
| --- | --- | --- |
| `search` | string | Matches `name`, `email`, or `phone` |
| `status` | `"active"` | `"inactive"` | Maps to `isActive` |
| `page` | number | Default 1 |
| `limit` | number | Default 20 |

**Response** `200`

```json
{
  "status": "success",
  "message": "Customers",
  "data": {
    "customers": [ { "_id": "664u...", "name": "Priya S", "email": "priya@x.com", "phone": "+91...", "isActive": true } ],
    "total": 500,
    "page": 1,
    "pages": 25
  }
}
```

`passwordHash` is explicitly excluded via `.select('-passwordHash')` (results are `.lean()`, which bypasses the schema's `toJSON` stripping).

---

#### Get Customer

```
GET /api/admin/customers/:id
```

`404 NOT_FOUND` if no customer (i.e. `role: 'customer'`) matches.

**Response** `200` — `data: { customer }`

---

#### Set Customer Status

```
PATCH /api/admin/customers/:id/status
```

**Body**

```json
{ "isActive": false }
```

Logs `CUSTOMER_ACTIVATED` or `CUSTOMER_DEACTIVATED` depending on the value.

**Response** `200` — `data: { customer }`

---

### Admin — Delivery Partners

Base path: `/api/admin/delivery-partners`

#### List Delivery Partners

```
GET /api/admin/delivery-partners
```

**Query parameters**

| Param | Type | Notes |
| --- | --- | --- |
| `search` | string | Matches `fullName`, `email`, or `phone` |
| `status` | `"active"` | `"busy"` | `"inactive"` | `"suspended"` |  |
| `documents` | `"pending"` \| `"rejected"` \| `"attention"` | Riders with a document still to check, rejected, or either. Anything else → `400` |
| `page` | number | Default 1 |
| `limit` | number | Default 20 |

**Response** `200` — `data: { partners, total, page, pages }`

---

#### Get Delivery Partner

```
GET /api/admin/delivery-partners/:id
```

**Response** `200` — `data: { partner }`

---

#### Create Delivery Partner

```
POST /api/admin/delivery-partners
```

**Content-Type:** `multipart/form-data`

| Field | Type | Notes |
| --- | --- | --- |
| `fullName`, `email`, `phone` | string |  |
| `dateOfBirth` | date string |  |
| `gender` | `"male"` | `"female"` | `"other"` |  |
| `emergencyPhone`, `aadharNumber`, `panNumber` | string |  |
| `vehicleModel`, `vehicleNumber`, `vehicleRcNumber`, `insuranceProvider`, `insuranceNumber` | string |  |
| `vehicleType` | `"2_wheeler"` | `"ev_2_wheeler"` | `"non_rto_2_wheeler"` |  |
| `insuranceValidTill` | date string |  |
| `bankName`, `accountHolderName`, `accountNumber`, `ifscCode`, `branchName`, `upiId` | string |  |
| `accountType` | `"savings"` | `"current"` |  |
| `aadharCard` | file | Optional, max 5 MB, JPEG/PNG/WebP/PDF |
| `drivingLicense` | file | Optional, same limits |
| `vehicleRc` | file | Optional, same limits |
| `insuranceDocument` | file | Optional, same limits |
| `profilePhoto` | file | Optional, same limits |

Each uploaded file is stored in Cloudinary under `yulostores/delivery-partners/<timestamp>` (PDFs use `resource_type: 'auto'`, images use `'image'`) and recorded in the partner's `documents` array with the matching type (`aadhar_card`, `driving_license`, `vehicle_rc`, `insurance_document`, `profile_photo`). If any upload fails partway through, the files already uploaded for this request are deleted from Cloudinary and the request fails with `500 UPLOAD_FAILED`. Logs `DELIVERY_PARTNER_ADDED`.

**Response** `201` — `data: { partner }`

---

#### Update Delivery Partner

```
PATCH /api/admin/delivery-partners/:id
```

**Body** — any subset of a fixed whitelist

| Field |
| --- |
| `fullName`, `phone`, `dateOfBirth`, `gender`, `emergencyPhone`, `aadharNumber`, `panNumber`, `vehicle`, `bankDetails`, `status` |

**Response** `200` — `data: { partner }`

---

#### Remove Delivery Partner

```
DELETE /api/admin/delivery-partners/:id
```

Hard delete — no other collection references `DeliveryPartner` yet. Logs `DELIVERY_PARTNER_REMOVED` before deleting.

**Response** `200` — `data: null`

---

#### Rider document review and food safety fee

Rules (client, 2026-12-10 + 2026-12-16; `server/config/partnerDocuments.config.js`): by default Aadhaar (`aadhar_card`) and selfie (`profile_photo`) are **required**; driving licence, vehicle RC and insurance are optional uploads. An admin can make any document required or optional **for one rider** (`DeliveryPartner.documentRequirements`, below). A rejected optional document never blocks or pauses the rider (message only). `GET /api/admin/delivery-partners/:id` also returns `data.documentRequirements: [{ type, label, required, source: "default" | "admin", defaultRequired }]`; the rider's `GET /api/partner/onboarding/status` returns `data.requiredDocuments: [type]`.

```
PATCH /api/admin/delivery-partners/:id/document-requirements
```

`{ requirements: { <docType>: true | false | null } }` — `true` required, `false` optional, `null` back to the default; only the types sent change (unknown type or empty object → `400`). A rejected document that becomes **optional** loses its `reuploadBy`, and a rider paused for it is `approved` again (`released: true`, inbox `document_unpaused`). A rejected document that becomes **required** for an `approved` rider gets the 3-working-day `reuploadBy` and an inbox + push message. Logs `DELIVERY_PARTNER_DOCUMENT_REQUIREMENTS_UPDATED`. **Response** `200` — `data: { documentRequirements, documents, verificationStatus, released }`

```
PATCH /api/admin/delivery-partners/:id/verify
```

`{ decision: "approve" | "reject" | "request_resubmission", notes? }` (`notes` required unless approving). **Approve** is refused with `409 DOCUMENTS_NOT_VERIFIED` unless every required document is `verified`; `details.blocking` lists them: `[{ type, label, status: "missing" | "pending" | "rejected" }]`. Any decision clears `pausedForDocuments`. The rider gets an inbox message + push for every decision.

```
PATCH /api/admin/delivery-partners/:id/documents/:docType/verify
```

`{ status: "verified" | "rejected", reason? }` — `reason` (max 300) is required to reject; it is saved on the document (`rejectionReason`, `reviewedAt`, `reviewedBy`) and sent to the rider (inbox + push, `type: "document_rejected"`). What a rejection does (`outcome`):

| `outcome` | When | Effect |
| --- | --- | --- |
| `deadline` | required document, rider `approved` | Rider keeps working; `documents[].reuploadBy` = end (23:59 IST) of the 3rd working day (Mon–Sat). Past it, the sweep below takes them offline |
| `resubmission` | required document, rider `under_review` | `verificationStatus: "resubmission_required"`, `verificationNotes: "<label>: <reason>"` |
| `none` | a document optional for this rider, or any other state | Message only |

Verifying clears the reason and deadline. Logs `DELIVERY_PARTNER_DOCUMENT_VERIFIED` / `_REJECTED`. **Response** `200` — `data: { documents, verificationStatus, status, outcome, reuploadBy }`

**Overdue sweep** (`jobs/partnerDocumentScheduler.js`, every 10 min, conditional updates so safe on several instances): an `approved` rider with a required document still `rejected` past `reuploadBy` → `resubmission_required`, `pausedForDocuments: true`, `active` → `inactive` (a `busy` rider finishes the delivery), inbox + push `document_overdue`. The same sweep gives approval back to a `pausedForDocuments` rider with no rejected *required* document left (e.g. paused for a licence under the old rules).

Rider uploads (`POST /api/partner/onboarding/documents`) reset that document to `pending` and set `documentsChangedAt`. An approved rider stays approved. Once no required document is still rejected: a `pausedForDocuments` rider is `approved` again straight away (`restored: true`, keeps working while it is checked); a `resubmission_required` application returns to `under_review` (`backToReview: true`). Changing insurance number/date no longer sends an approved rider back to review.

```
GET /api/admin/delivery-partners/document-review
GET /api/admin/delivery-partners/document-review/summary
```

Queue: `data: { toCheck: [rider + pendingDocuments: [{ type, label, uploadedAt }]], waiting: [rider + rejectedDocuments: [{ type, label, reason, reuploadBy }], reuploadBy, overdue] }`. Summary: `data: { toCheck, rejected, attention, waitingReupload }` (rider counts; the admin sidebar badge shows `toCheck`).

**Food safety fee** (₹1,000, `services/riderFee.service.js`). While `RIDER_SECURITY_FEE_REQUIRED` is not `false` (default on), a rider whose `securityFee.status` isn't `paid` or `waived` gets `403 SECURITY_FEE_UNPAID` from `POST /partner/duty/toggle {online:true}` and no orders from the dispatcher.

| Endpoint | Who | Notes |
| --- | --- | --- |
| `GET /api/partner/security-fee` | rider | `{ required, amountPaise, status, paidAt, method }`. If unpaid with a checkout open, asks Razorpay for that order's payments and settles a captured one |
| `POST /api/partner/security-fee/checkout` | rider | Opens a Razorpay order (`notes.kind: "rider_security_fee"`) → `{ url, orderId, amountPaise }`; the app opens `url` (`/rider-fee.html`) in the browser. `409 ALREADY_PAID` |
| `POST /api/rider-fee/verify` | public (the page) | `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }`, HMAC-checked, amount and capture confirmed with Razorpay. Second payment → `409` and a `rider_fee_duplicate_payment` stray payment to refund; wrong amount → `400` + `rider_fee_payment_refused` |
| `POST /api/admin/delivery-partners/:id/security-fee` | admin | Paid outside the app: `{ method: "cash" \| "upi" \| "bank_transfer", reference?, note? }`. `409` if already paid. Logs `DELIVERY_PARTNER_SECURITY_FEE_RECORDED` |
| `POST /api/admin/delivery-partners/:id/security-fee/waiver` | admin | Lets a trusted rider work without paying: `status: "waived"`, `waivedBy`, `waivedAt`. Not counted as income. The rider's `GET /partner/security-fee` then says `required: false`, and checkout answers `409 FEE_WAIVED`. `409 ALREADY_PAID` / `ALREADY_WAIVED`. Inbox + push `security_fee_waived`. Logs `DELIVERY_PARTNER_SECURITY_FEE_WAIVED` |
| `DELETE /api/admin/delivery-partners/:id/security-fee/waiver` | admin | Undoes it: `unpaid` again, and an `active` rider goes `inactive` (a `busy` one finishes the delivery). `409 NOT_WAIVED`. Inbox + push `security_fee_due`. Logs `DELIVERY_PARTNER_SECURITY_FEE_WAIVER_UNDONE` |

The Razorpay webhook settles fee orders too (`payment.captured` / `order.paid`). Paid → inbox + push `security_fee_paid`.

---

### Admin — Support Tickets

Base path: `/api/admin/tickets`

#### List Tickets

```
GET /api/admin/tickets
```

**Query parameters**

| Param | Type |
| --- | --- |
| `status` | `"open"` | `"in_progress"` | `"resolved"` | `"closed"` |
| `priority` | `"low"` | `"medium"` | `"high"` |
| `category` | `"billing"` | `"technical"` | `"account"` | `"delivery"` | `"other"` |
| `page` / `limit` | number |

Populates `assignedTo` with `name email`.

**Response** `200` — `data: { tickets, total, page, pages }`

---

#### Get Ticket

```
GET /api/admin/tickets/:id
```

**Response** `200` — `data: { ticket }`

---

#### Update Ticket

```
PATCH /api/admin/tickets/:id
```

**Body** — any subset

```json
{
  "status": "resolved",
  "priority": "high",
  "assignedTo": "664admin..."
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `status` | `"open"` | `"in_progress"` | `"resolved"` | `"closed"` | No |
| `priority` | `"low"` | `"medium"` | `"high"` | No |
| `assignedTo` | ObjectId string | No |

When `status` is set to `"resolved"` or `"closed"`, `resolvedAt` is set automatically.

**Response** `200` — `data: { ticket }`

---

#### Add Message

```
POST /api/admin/tickets/:id/messages
```

**Body**

```json
{ "text": "We've forwarded this to billing, you'll hear back within 24h." }
```

Pushes `{ senderType: 'admin', sender: <adminId>, text, sentAt: now }` onto `messages`. If the ticket's `status` is `"open"`, it automatically flips to `"in_progress"`.

**Response** `200` — `data: { ticket }`

---

### Admin — Dashboard

Base path: `/api/admin/dashboard`

#### Platform Overview

```
GET /api/admin/dashboard
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Platform overview",
  "data": {
    "stores": { "pending": 5, "active": 30, "suspended": 2, "rejected": 3, "expired": 2 },
    "customers": 500,
    "tickets": { "open": 12, "in_progress": 4, "resolved": 40, "closed": 55 },
    "revenue": { "total": 184500.5, "orders": 620 }
  }
}
```

`revenue` is computed over all `Bill` documents with `status: 'paid'`.

---

#### Revenue Overview

```
GET /api/admin/dashboard/revenue-overview
```

**Query parameters**

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `range` | `"day"` | `"week"` | `"month"` | `"year"` | `"month"` | Bucket granularity + lookback window |

| `range` | Bucketed by | Lookback |
| --- | --- | --- |
| `day` | hour | last 24 hours |
| `week` | day | last 7 days |
| `month` | day | last 30 days |
| `year` | month | last 12 months |

**Response** `200`

```json
{
  "status": "success",
  "message": "Revenue overview",
  "data": {
    "range": "month",
    "points": [
      { "date": "2026-06-10T00:00:00.000Z", "revenue": 4200, "orders": 18 },
      { "date": "2026-06-11T00:00:00.000Z", "revenue": 3900, "orders": 15 }
    ]
  }
}
```

---

### Admin — Reports

Base path: `/api/admin/reports`

#### Top Stores

```
GET /api/admin/reports/top-stores
```

**Query parameters**

| Param | Type | Default |
| --- | --- | --- |
| `limit` | number | 10 |

Aggregates paid `Bill`s grouped by `restaurantId`, sorted by revenue descending, joined against `restaurants` for `name`/`avgRating`.

**Response** `200`

```json
{
  "status": "success",
  "message": "Top stores",
  "data": {
    "stores": [
      { "restaurantId": "664abc...", "revenue": 92000, "orders": 340, "name": "Spice Garden", "avgRating": 4.3 }
    ]
  }
}
```

---

#### Top Delivery Partners

```
GET /api/admin/reports/top-delivery-partners
```

**Query parameters**

| Param | Type | Default |
| --- | --- | --- |
| `limit` | number | 10 |

Sorted by `totalDeliveries` descending.

**Response** `200` — `data: { partners }`

---

## Staff — Authentication

Staff (waiters and chefs) sign in with **their own phone number and a one-time code** sent to
it. The owner registers each member's phone in the owner portal
([Create Staff Member](#create-staff-member)); there is no staff signup, no seeded account,
and no PIN any more (the old `POST /api/staff/auth/login` is gone).

The same number may be staff at several restaurants, so the login screen settles the
restaurant first, via the typeahead below, and every login is for **one restaurant**. Codes
are kept apart per restaurant and from the customer/partner logins: a code requested for one
can never complete another.

A session lasts exactly **24 hours** from sign-in and is never refreshed. It also ends early
when the member logs out, is deactivated, or has their phone changed by the owner.

### Restaurant Typeahead (staff login picker)

```
GET /api/staff/auth/restaurants
```

**No auth required** — a staff member holds no token until they have chosen their restaurant.

**Query parameters**

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `q` | string | Yes | Name fragment; 1 character is enough. Empty `q` returns an empty list, never the whole table. |
| `lat` | number | No | Device latitude. Must be sent together with `lng`. |
| `lng` | number | No | Device longitude. |

With `lat`/`lng` the name match runs inside a `$geoNear` stage, so results come back
**nearest-first** and each row carries `distanceKm`. Without them (permission denied,
desktop, malformed values) it falls back to name ranking — prefix matches first, then
alphabetical — and `distanceKm` is `null`. There is no distance cut-off on purpose: an
imprecise fix must not be able to hide the restaurant the staff member actually works at.

Only restaurants a customer could already see are listed (`isActive: true` **and**
`approvalStatus: "active"`), and the projection is deliberately narrow — no contact
details, delivery config, settings, documents or admin notes.

**Response** `200`

```json
{
  "status": "success",
  "message": "Restaurant suggestions",
  "data": {
    "restaurants": [
      {
        "_id": "664abc...",
        "name": "Test Kitchen",
        "logo": null,
        "coverImage": null,
        "cuisineTypes": ["Indian"],
        "address": { "street": null, "city": "Delhi", "state": null },
        "distanceKm": 0
      }
    ],
    "nearby": true
  }
}
```

`nearby` reports whether the list was distance-ranked, so the client can label it honestly.
At most 8 rows are returned. Rate limit: **60 requests / minute per IP** — the typeahead
fires per keystroke, so it does not share the login budget.

---

### Send Staff Login Code

```
POST /api/staff/auth/otp/send
```

**No auth required.**

**Body**

```json
{ "restaurantId": "664abc...", "phone": "9876543210" }
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `restaurantId` | string | Yes | ObjectId (24 hex chars) |
| `phone` | string | Yes | Indian mobile; `+91`/leading `0`/spaces/dashes are accepted |

**Response** `200` — the same answer whether or not the number is an active staff member at
this restaurant (so it can't be used to find out who works where). A code is only actually
sent — an SMS spent — when it is.

```json
{
  "status": "success",
  "message": "If this number is registered for this restaurant, a code has been sent",
  "data": { "phone": "9876543210" }
}
```

`data.otpBypass: true` while the server runs with `SMS_PROVIDER=bypass` (no SMS is sent; any
6-digit code verifies a registered number). `data.devOtp` carries the code in development
with `SMS_PROVIDER=mock`.

The code is 6 digits, valid 5 minutes, at most 3 sends per number per 10 minutes (counted for
every number, registered or not, so the limit reveals nothing), 5 wrong tries before it is
discarded — counted atomically, so parallel guesses can't exceed it — and single-use.

**Errors** — `400 VALIDATION_ERROR`, `404 NOT_FOUND` (no such restaurant), `403
RESTAURANT_UNAVAILABLE` (restaurant not active), `429 RATE_LIMITED`.

---

### Verify Staff Login Code

```
POST /api/staff/auth/otp/verify
```

**No auth required.**

**Body**

```json
{ "restaurantId": "664abc...", "phone": "9876543210", "code": "123456" }
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "staffToken": "eyJ...",
    "expiresAt": "2026-09-28T09:30:00.000Z",
    "expiresInSeconds": 86400,
    "staff": {
      "_id": "664staff...",
      "name": "Ravi Kumar",
      "role": "waiter",
      "staffCode": "W01",
      "phone": "9876543210",
      "restaurantId": "664abc...",
      "restaurantName": "Test Kitchen",
      "restaurantLogo": null
    }
  }
}
```

**Errors**

| Status | Code | When |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Malformed `restaurantId`, `phone` or `code` |
| `400` | `OTP_EXPIRED` | No code pending for this number here — expired, never requested, or the number isn't staff here |
| `400` | `INVALID_OTP` | Wrong code; `details.attemptsLeft` says how many tries remain |
| `400` | `OTP_LOCKED` | Too many wrong tries — request a new code |
| `401` | `INVALID_CREDENTIALS` | The member was deactivated, or their number changed, after the code was sent |
| `404` | `NOT_FOUND` | No restaurant with that id |
| `403` | `RESTAURANT_UNAVAILABLE` | Restaurant suspended, rejected, expired, or still pending approval |

---

### Staff Session

```
GET /api/staff/auth/me
```

**Auth: Staff Bearer token**

Returns the same `staff` object as login, plus `expiresAt` — when this session ends (24 h
after sign-in) — and `expiresInSeconds`, the same moment counted from now on the server's
clock (clients should count down from this: a device clock may be wrong). The token is stored in `localStorage` so a shift survives a phone locking
itself, which means it can outlive the facts it was minted from; the portal calls this on
boot and trusts the answer rather than the cached profile.

**Response** `200` — `data: { staff, expiresAt, expiresInSeconds }`

**Errors** — `401 INVALID_TOKEN` (expired, revoked, the member no longer exists / is
inactive, or their sessions were ended by a phone change), `403 RESTAURANT_UNAVAILABLE`
(restaurant no longer active). Every staff route answers `403 RESTAURANT_UNAVAILABLE` the same
way once the restaurant is suspended, so a suspension takes effect at once rather than when the
day's token expires.

Kitchen and floor sockets (`join_kitchen`, `join_waiter`) apply the same checks when they
join and are disconnected when the token expires or the owner ends the member's sessions.

---

### Staff Logout

```
POST /api/staff/auth/logout
```

**Auth: Staff Bearer token**

**Body** — none

**Response** `200` — `data: null`

The staff token is blacklisted in Redis.

---

## Waiter — Tables & Orders

All waiter routes require `Authorization: Bearer <staffToken>` with role `waiter`.

Base path: `/api/staff/:restaurantId/waiter`

### Scan Table QR

```
POST /api/staff/:restaurantId/waiter/tables/scan
```

Called when a waiter scans a physical table QR code. Opens a new session if none is active.

The QR URL has the form: `https://yourdomain.com/menu?restaurantId=<id>&tableId=<id>`. Extract the `tableId` query param and pass it as `qrToken`.

**Body**

```json
{
  "qrToken": "664tbl..."
}
```

`qrToken` is the table's `_id` (extracted from the `tableId` query param in the QR URL).

**Response** `200`

```json
{
  "status": "success",
  "message": "Table scanned",
  "data": {
    "table": {
      "_id": "664tbl...",
      "identifier": "T3",
      "capacity": 4
    },
    "session": {
      "_id": "664sess...",
      "status": "open",
      "batchCount": 1,
      "orders": []
    }
  }
}
```

---

### Get All Tables

```
GET /api/staff/:restaurantId/waiter/tables
```

Returns all active tables with their current session (if any) — `open`, or `bill_requested` while a guest is paying online (the waiter can still release that payment or settle at the counter). A table never has two live sessions.

**Response** `200`

```json
{
  "status": "success",
  "message": "Tables fetched",
  "data": {
    "tables": [
      {
        "_id": "664tbl...",
        "identifier": "T1",
        "capacity": 4,
        "isActive": true,
        "session": {
          "_id": "664sess...",
          "status": "open",
          "batchCount": 2
        }
      },
      {
        "_id": "664tbl2...",
        "identifier": "T2",
        "capacity": 2,
        "isActive": true,
        "session": null
      }
    ]
  }
}
```

---

### Get Menu

```
GET /api/staff/:restaurantId/waiter/menu
```

Same response as `GET /api/restaurants/:id/menu` — served from 5-minute Redis cache.

---

### Create Dine-In Order

```
POST /api/staff/:restaurantId/waiter/orders
```

**Headers**

| Header | Required | Notes |
| --- | --- | --- |
| `Authorization` | Yes | Staff Bearer token |
| `Idempotency-Key` | Recommended | UUID v4 |

**Body**

```json
{
  "tableSessionId": "664sess...",
  "items": [
    { "menuItemId": "664item...", "quantity": 2 },
    { "menuItemId": "664item2...", "quantity": 1 }
  ],
  "specialInstructions": "No onions please"
}
```

| Field | Type | Required |
| --- | --- | --- |
| `tableSessionId` | string | Yes |
| `items` | array | Yes, min 1 |
| `items[].menuItemId` | string | Yes |
| `items[].quantity` | number | Yes, min 1 |
| `specialInstructions` | string | No |

**Response** `201` (or `200` if idempotency key matched)

```json
{
  "status": "success",
  "message": "Order placed",
  "data": {
    "order": {
      "_id": "664ord...",
      "restaurantId": "664abc...",
      "tableSessionId": "664sess...",
      "staffId": "664staff...",
      "type": "dine_in",
      "status": "placed",
      "batchNumber": 2,
      "items": [
        {
          "menuItemId": "664item...",
          "name": "Butter Chicken",
          "price": 350,
          "quantity": 2,
          "subtotal": 700
        }
      ],
      "subtotal": 820,
      "specialInstructions": "No onions please",
      "createdAt": "2026-06-17T13:15:00.000Z"
    }
  }
}
```

Order creation uses sequential operations to increment `batchCount` on the session and create the order (no MongoDB transactions — standalone MongoDB is supported). A `new_order` Socket.IO event is emitted to kitchen and restaurant rooms.

The created order records `tableId`/`tableNumber` (from the session's table), `staffId`
(the waiter placing it) and `placedBy: "waiter"`, so every downstream view can say which
table it is for and who took it.

---

### Update Order Status (Waiter)

```
PATCH /api/staff/:restaurantId/waiter/orders/:orderId/status
```

The floor's half of the order lifecycle. The kitchen can say a dish is `ready`; only the
person who carried it knows it reached the table, which is what `served` records.

**Body**

```json
{ "newStatus": "served" }
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `newStatus` | string | Yes | `confirmed` \| `preparing` \| `ready` \| `served` |

`served` is dine-in only — `400 INVALID_TRANSITION` for delivery/takeaway. The other three
are accepted so a restaurant that doesn't run the chef KDS can still walk a ticket forward
from the floor; the same transition table as the KDS applies either way, so a step can
never be skipped backwards. The transition is recorded on the order's `statusHistory`
against the waiter's name, and emits `order_status_updated` to the restaurant, kitchen and
waiter rooms.

**Response** `200` — `{ "data": { "order": { ...enriched order... } } }`

**Errors**

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_TRANSITION` | Not a legal next status, or `served` on a non-dine-in order |
| 404 | `NOT_FOUND` | Order isn't this restaurant's |
| 409 | `CONCURRENT_UPDATE` | Someone else moved it first — refetch and retry |

---

### Get Active Sessions

```
GET /api/staff/:restaurantId/waiter/sessions
```

Returns all open table sessions — including `bill_requested` ones whose guest is paying online — with their orders and a running total. The session carries
its resolved `tableNumber`, and each order is enriched (see *Owner — List Orders*) and
numbered with its `round`, oldest first. `runningTotal` excludes cancelled orders.

**Query**

| Param | Values | Default | Notes |
|---|---|---|---|
| `scope` | `open`, `completed` | `open` | `completed` returns the sittings settled since midnight (`status: 'paid'`), newest first, each with a `payment` object (`{ total, method, paidAt }`) resolved from its bill. `payment` is `null` on the `open` scope. |

**Response** `200`

```json
{
  "status": "success",
  "message": "Active sessions",
  "data": {
    "sessions": [
      {
        "_id": "664sess...",
        "tableId": "664tbl...",
        "tableNumber": "T4",
        "table": { "_id": "664tbl...", "identifier": "T4", "capacity": 4 },
        "status": "open",
        "guestCount": 3,
        "batchCount": 3,
        "orders": [
          { "_id": "664ord...", "round": 1, "status": "served", "staff": { "name": "Ravi", "role": "waiter" } }
        ],
        "runningTotal": 1450
      }
    ]
  }
}
```

---

### Get Bill for Session

```
GET /api/staff/:restaurantId/waiter/sessions/:sessionId/bill
```

Assembles (or fetches the cached) bill for the session. Idempotent — safe to call
repeatedly, which the waiter's bill panel does on every open.

**Every round must have been served first.** Generating the bill is the last step of a
sitting, not a mid-meal peek: while the kitchen still holds a round it can be voided or
re-fired, so the total is not final. Any round that is not `served`/`delivered` and not
`cancelled` blocks the call:

```
409 ORDERS_PENDING
{
  "status": "error",
  "code": "ORDERS_PENDING",
  "message": "2 rounds have not been served yet — the bill can be generated once they reach the table.",
  "details": {
    "pendingCount": 2,
    "pendingOrders": [{ "orderId": "…", "batchNumber": 2, "status": "preparing" }]
  }
}
```

The waiter app reads the same rule off the session's own order statuses and keeps its
"Generate bill" button inert until it is satisfied, so this answer should only be seen on
a race (a round fired from another device). The guest's own read of the bill
(`GET /api/restaurants/:id/tables/:tableId/bill`) is **not** gated — that is a running
tab, not the final receipt.

Once the bill is settled (`status: "paid"` or `"cancelled"`) it is **frozen**: further
calls return it unchanged rather than re-pricing a paid receipt against a since-changed
menu, table name or cancelled round.

A round that was cancelled stays on the bill's `batches` (so the floor can see it was
voided) but is excluded from `charges.subtotal` — it is never charged for.

**Response** `200` — `data: { bill }`, using the shared bill payload
([see Owner — Bills](#the-bill-payload)): table number, the restaurant's snapshotted
tax/licence details, the round-by-round order history, and the full charge breakdown.

A `bill_updated` Socket.IO event is emitted to the table room when the bill is assembled.

---

### Mark Bill as Paid

```
POST /api/staff/:restaurantId/waiter/sessions/:sessionId/bill/mark-paid
```

Closes the bill, closes the table session, and marks the table as available.

Gated by the same rule as the GET above — `409 ORDERS_PENDING` while any round is still
unserved. A table cannot be closed out and freed while the kitchen still owes it food.

**Body**

```json
{
  "method": "cash"
}
```

| `method` | Values |
| --- | --- |
| Accepted values | `"cash"`, `"upi"`, `"card"` — money paid to the restaurant at the table. (`paymentMethod` is still read for older clients.) `"online"` is **rejected (400)**: online payments are the guest's own, via the QR menu. |

The bill is recorded as `paymentChannel: "counter"`; the restaurant's ledger takes the
platform-fee debit for it (₹12 + 3.5 % = ₹12.42 at default settings).
`409 PAID_ONLINE` while the guest's online payment for it is authorized/captured;
`409 BILL_ALREADY_PAID` once it is settled.

**Response** `200` — `data: { bill }`, the same payload, now with
`status: "paid"`, `payment.method`, `payment.paidAt` and `closedAt` set.

A `table_status_changed` Socket.IO event is emitted to the restaurant room.

---

## Kitchen — KDS

All kitchen routes require `Authorization: Bearer <staffToken>` with role `chef`.

Queue, board, order detail and status-update responses carry the same restaurant view of
`deliveryAssignment` as the owner's orders — incl. **`pickupOtp`** while a rider is assigned and
hasn't picked up (see Owner — Orders → Get Order).

Base path: `/api/staff/:restaurantId/kitchen`

### Get Order Queue

```
GET /api/staff/:restaurantId/kitchen/queue
```

Returns active orders (status: `placed` or `confirmed`) sorted by creation time ascending.

**Response** `200`

```json
{
  "status": "success",
  "message": "Kitchen queue",
  "data": {
    "orders": [
      {
        "_id": "664ord...",
        "type": "dine_in",
        "status": "placed",
        "batchNumber": 1,
        "tableSessionId": "664sess...",
        "items": [
          {
            "menuItemId": "664item...",
            "name": "Paneer Tikka",
            "quantity": 2,
            "price": 280
          }
        ],
        "subtotal": 560,
        "specialInstructions": "Extra chutney",
        "createdAt": "2026-06-17T13:10:00.000Z"
      }
    ]
  }
}
```

---

### Get Prep Board

```
GET /api/staff/:restaurantId/kitchen/board
```

Returns orders grouped by status for the Kanban board view.

**Response** `200`

```json
{
  "status": "success",
  "message": "Kitchen board",
  "data": {
    "placed": [ { ... } ],
    "confirmed": [ { ... } ],
    "preparing": [ { ... } ],
    "ready": [ { ... } ]
  }
}
```

---

### Update Order Status

```
PATCH /api/staff/:restaurantId/kitchen/orders/:orderId/status
```

Uses optimistic concurrency control — you must send the status you currently see to prevent conflicts.

**Body**

```json
{
  "currentStatus": "placed",
  "newStatus": "confirmed"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `currentStatus` | string | Yes | The status the client currently sees |
| `newStatus` | string | Yes | The desired next status |

**Allowed transitions**

| From | To (allowed values) |
| --- | --- |
| `placed` | `confirmed`, `preparing`, `cancelled` |
| `confirmed` | `preparing`, `cancelled` |
| `preparing` | `ready`, `served`, `cancelled` |
| `ready` | `served`, `out_for_delivery`, `delivered`, `cancelled` |
| `served` | `delivered`, `cancelled` |
| `out_for_delivery` | `delivered`, `cancelled` |

`served` means the food reached the table and is **dine-in only** — sending it for a
delivery or takeaway order returns `400 INVALID_TRANSITION`. It is normally set from the
waiter portal (see *Update Order Status (Waiter)*); the KDS accepts it too, for the
kitchen's own hand-off to the floor.

Every accepted transition appends an entry to the order's `statusHistory` recording the
status, the time, and the staff member who made it.

**Response** `200`

```json
{
  "status": "success",
  "message": "Order status updated",
  "data": {
    "order": {
      "_id": "664ord...",
      "status": "confirmed",
      "updatedAt": "2026-06-17T13:12:00.000Z"
    }
  }
}
```

**Response** `409` — if `currentStatus` no longer matches (another client updated it first)

```json
{
  "status": "error",
  "code": "CONCURRENT_UPDATE",
  "message": "Order status was modified by another request. Refresh and retry."
}
```

An `order_status_updated` Socket.IO event is emitted to kitchen, waiter, restaurant, and order rooms on success.

---

### Get Order Detail

```
GET /api/staff/:restaurantId/kitchen/orders/:orderId
```

**Response** `200`

```json
{
  "status": "success",
  "message": "Order detail",
  "data": {
    "order": {
      "_id": "664ord...",
      "type": "dine_in",
      "status": "preparing",
      "items": [ ... ],
      "subtotal": 560,
      "specialInstructions": "Extra chutney",
      "createdAt": "..."
    }
  }
}
```

---

## Partner — Authentication

Delivery partner phone/OTP login. This section covers only the OTP endpoints — the rest of the delivery-partner backend (onboarding, duty, orders, earnings, etc.) is not yet documented here.

### Request OTP

```
POST /partner/auth/request-otp
```

**No auth required.**

**Body**

```json
{
  "phone": "9876543210"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `phone` | string | Yes | 10-digit phone number |

**Response** `200`

```json
{
  "status": "success",
  "message": "OTP sent",
  "data": {
    "phone": "9876543210"
  }
}
```

Outside production, `data` also includes a `devOtp` field (no real SMS in that mode) — same convention as `POST /api/auth/customer/otp/send`.

---

### Verify OTP

```
POST /partner/auth/verify-otp
```

**No auth required.**

**Body**

```json
{
  "phone": "9876543210",
  "otp": "123456"
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `phone` | string | Yes | 10-digit phone number |
| `otp` | string | Yes | 6-digit OTP |

**Response** `200`

```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "partner": {
      "_id": "664abc...",
      "phone": "9876543210",
      "verificationStatus": "pending_documents",
      "status": "inactive"
    },
    "accessToken": "eyJ...",
    "refreshToken": "eyJ..."
  }
}
```

A brand-new phone number auto-creates a partner record (`verificationStatus: "pending_documents"`, `status: "inactive"`) — full onboarding (name, vehicle, bank, documents) happens in later, separate steps. `401 ACCOUNT_SUSPENDED` if the partner's `status` is `"suspended"`.

---

## WebSocket Events

Connect using Socket.IO client:

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000', {
  auth: { token: 'eyJ...' }   // access token or staff token
});
```

### Rooms

After connecting, the client must emit `join` events to receive targeted updates.

---

### Client → Server Events

#### join_restaurant

Subscribe to all events for a restaurant (owner dashboard, live monitor).

```js
socket.emit('join_restaurant', { restaurantId: '664abc...' });
```

| Field | Type |
| --- | --- |
| `restaurantId` | string |

---

#### join_kitchen

Subscribe to kitchen display events for a restaurant.

```js
socket.emit('join_kitchen', { restaurantId: '664abc...' });
```

---

#### join_waiter

Subscribe to events for a specific waiter at a restaurant.

```js
socket.emit('join_waiter', {
  restaurantId: '664abc...',
  staffId: '664staff...'
});
```

---

#### join_order

Subscribe to real-time updates for a specific order (useful for customer tracking).

```js
socket.emit('join_order', { orderId: '664ord...' });
```

---

#### join_table

Subscribe to table-level events (bill updates, status changes).

```js
socket.emit('join_table', { tableId: '664tbl...' });
```

---

#### track_visitor

Register the current user as an active visitor for a restaurant (used by customer app for live monitor).

```js
socket.emit('track_visitor', {
  restaurantId: '664abc...',
  userId: '664u...',
  tableId: '664tbl...'    // optional
});
```

---

#### join_order

Subscribe to live tracking events for a delivery order (customer app).
The server verifies that the token belongs to the order's owner before
adding the socket to the `order:<orderId>` room.

```js
socket.emit('join_order', { orderId: '664ord...', token: '<customerAccessToken>' });
```

Events received after joining:
- `order_status_updated` — status changes, ETA
- `partner_location_updated` — partner GPS coordinates (while `out_for_delivery`)

---

### Server → Client Events

#### new_order

Emitted to: `restaurant:<restaurantId>`, `kitchen:<restaurantId>`

Triggered when a new order is placed.

```json
{
  "order": {
    "_id": "664ord...",
    "type": "dine_in",
    "status": "placed",
    "items": [ ... ],
    "subtotal": 560,
    "createdAt": "2026-06-17T13:15:00.000Z"
  }
}
```

---

#### order_status_updated

Emitted to: `restaurant:<restaurantId>`, `kitchen:<restaurantId>`, `waiter:<restaurantId>:<staffId>`, `order:<orderId>`

Triggered on every kitchen/delivery status change.
The `etaMinutes` field is only non-null when `status === 'out_for_delivery'` and the partner has a fresh location ping.

```json
{
  "orderId": "664ord...",
  "status": "out_for_delivery",
  "etaMinutes": 12,
  "updatedAt": "2026-06-17T13:17:00.000Z",
  "changedBy": { "staffId": null, "name": null, "role": "system" }
}
```

---

#### partner_location_updated

Emitted to: `order:<orderId>`

Triggered whenever the delivery partner's app sends a location ping
(`POST /api/partner/location`) and the partner has an active `picked_up` assignment.
Only emitted while the order is `out_for_delivery`.

```json
{
  "orderId": "664ord...",
  "lat": 12.9716,
  "lng": 77.5946
}
```

The customer tracking screen uses this to animate the bike icon on the map.
Coordinates are `[lat, lng]` (decimal degrees, WGS 84).

---

#### bill_updated

Emitted to: `table:<tableId>`

Triggered when a bill is assembled or updated.

```json
{
  "bill": {
    "_id": "664bill...",
    "subtotal": 1200,
    "taxAmount": 216,
    "discountAmount": 0,
    "grandTotal": 1416,
    "status": "open"
  }
}
```

---

#### table_status_changed

Emitted to: `restaurant:<restaurantId>`

Triggered when a table session opens or closes (payment received).

```json
{
  "tableId": "664tbl...",
  "identifier": "T3",
  "status": "available"
}
```

---

#### live_stats

Emitted to: `restaurant:<restaurantId>` every 30 seconds automatically.

```json
{
  "activeVisitors": 23,
  "openSessions": 7,
  "pendingOrders": 12,
  "todayGMV": 18450.50
}
```

---

#### targeted_offer

Emitted to: `restaurant:<restaurantId>`

Triggered when the owner creates a targeted offer via live monitor.

```json
{
  "discount": {
    "_id": "664disc...",
    "offerName": "Flash 10% Off — Next 30 mins",
    "type": "percentage",
    "percentage": 10,
    "endDate": "2026-06-17T14:30:00.000Z"
  }
}
```

---

## Common Patterns

### Axios setup (customer/owner app)

```js
import axios from 'axios';

const api = axios.create({ baseURL: 'http://localhost:3000/api', withCredentials: true });

let accessToken = null;

api.interceptors.request.use((config) => {
  if (accessToken) config.headers.Authorization = `Bearer ${accessToken}`;
  return config;
});

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    if (err.response?.status === 401 && err.response?.data?.code === 'TOKEN_EXPIRED') {
      const { data } = await api.post('/auth/refresh');
      accessToken = data.data.accessToken;
      err.config.headers.Authorization = `Bearer ${accessToken}`;
      return api.request(err.config);
    }
    return Promise.reject(err);
  }
);

export function setToken(token) { accessToken = token; }
export default api;
```

### Idempotency key for orders

```js
import { v4 as uuid } from 'uuid';

await api.post('/orders', body, {
  headers: { 'Idempotency-Key': uuid() }
});
```

### Kitchen OCC retry

```js
async function updateOrderStatus(orderId, currentStatus, newStatus) {
  try {
    await staffApi.patch(
      `/staff/${restaurantId}/kitchen/orders/${orderId}/status`,
      { currentStatus, newStatus }
    );
  } catch (err) {
    if (err.response?.data?.code === 'CONCURRENT_UPDATE') {
      // Refresh order, get the new currentStatus, retry once
      const { data } = await staffApi.get(
        `/staff/${restaurantId}/kitchen/orders/${orderId}`
      );
      await staffApi.patch(
        `/staff/${restaurantId}/kitchen/orders/${orderId}/status`,
        { currentStatus: data.data.order.status, newStatus }
      );
    } else throw err;
  }
}
```
---

## Payments & Pricing (2026-10)

### Money conventions

- **Legacy fields stay in rupees** (`subtotal`, `deliveryFee`, `platformFee`, `tax`, `tip`,
  `grandTotal`, bill `charges.*`). Every **new** money field is integer **paise** and says so
  (`…Paise`, `charges`, `chargeBreakdown`, ledger `amountPaise`, settlement `totals`).
- All rates come from **Finance Settings** (admin-editable, versioned — see
  [Admin — Finance](#admin--finance-settings-money-views-refunds-settlements-payouts)).
  Defaults: food GST 5 % (GST-registered restaurants only), services GST 18 %, platform fee
  ₹12 incl. GST, delivery ₹8/km + GST (distance rounded up to 0.1 km), settlement charge
  3.5 % incl. GST, COD off.
- The payable total is rounded to the rupee; the difference is a `round_off` line.

### The `charges` breakdown

Returned on the cart preview (`bill.charges`), the checkout summary (`bill.charges`), every
order placed since Oct 2026 (`order.charges`, frozen) and every bill (`bill.chargeBreakdown` in
bill payloads, frozen once paid). Paise throughout.

```json
{
  "orderType": "delivery",
  "food":        { "subtotal": 30000, "discount": 0, "base": 30000, "gstPercent": 5, "gst": 1500, "total": 31500 },
  "delivery":    { "pending": false, "distanceKm": 1, "base": 2542, "gst": 458, "total": 3000, "paidBy": "customer", "customerPays": 3000 },
  "serviceCharge": 0,
  "platformFee": { "count": 1, "base": 1017, "gst": 183, "total": 1200 },
  "tip": 0,
  "subtotalBeforeRoundOff": 35700,
  "roundOff": 0,
  "grandTotal": 35700,
  "settingsVersionId": "6ac9…",
  "settingsVersion": 3,
  "lines": [
    { "key": "item_total",   "label": "Item total",   "amountPaise": 30000, "sublabel": null },
    { "key": "food_gst",     "label": "GST on food",  "amountPaise": 1500,  "sublabel": "5% of ₹300.00" },
    { "key": "delivery_fee", "label": "Delivery fee", "amountPaise": 3000,  "sublabel": "1 km · incl. ₹4.58 GST" },
    { "key": "platform_fee", "label": "Platform fee", "amountPaise": 1200,  "sublabel": "incl. ₹1.83 GST" },
    { "key": "grand_total",  "label": "To pay",       "amountPaise": 35700, "sublabel": null }
  ]
}
```

- **Render `lines` in order** — never recompute totals on the device. Possible keys:
  `item_total`, `discount` (negative), `food_gst`, `delivery_fee`, `service_charge`,
  `platform_fee`, `tip`, `round_off`, `grand_total`.
- `delivery.paidBy: "restaurant"` → free delivery for the customer (`customerPays: 0`,
  sublabel `"Free delivery"`); the restaurant bears `delivery.total`.
- `delivery.pending: true` (cart preview only) → the address can't be measured yet; the line's
  `amountPaise` is `null`, sublabel `"Calculated at checkout"`, and it is not in the total.
- `delivery` is `null` for dine-in and takeaway.

### Cart & checkout summary

```
GET /api/cart                    → data: { cart, bill }
GET /api/checkout/summary[?addressId=<saved address id>&tip=<rupees>]
                                 → data: { address, cart, bill, deliveryIssue, deliveryIssueMessage, mealSections, vegFleetEligible, tipPresets }
```

`bill` keeps its rupee fields (`itemTotal`, `deliveryFee`, `platformFee`, `tax`,
`discountAmount`, `grandTotal` — **without tip**) and adds `charges` and `deliveryIssue`.
The cart is priced against the customer's default address; the summary against `addressId` when
given (else the default) — the same address `POST /api/orders/checkout` must then send, so the
total shown is the total charged. With `tip`, the summary's `charges` include it (and the
round-off after it): show `charges.grandTotal`, don't add the tip on the client. Tip cap ₹500
(`400 TIP_TOO_HIGH`); unknown `addressId` → `404 ADDRESS_NOT_FOUND`. `deliveryIssue`: `null | "ADDRESS_NOT_LOCATED" | "OUT_OF_DELIVERY_RANGE" | "OUT_OF_SERVICE_AREA" | "RESTAURANT_NOT_LOCATED"`
— placing the order will be refused with the same code, so warn before payment.

### Placing an order

```
POST /api/orders/checkout
Headers: Idempotency-Key: <stable per attempt — reuse it when retrying the same checkout>
Body:    { addressId?, deliveryInstructions?, cookingRequests?, extraCutlery?, tip?, vegFleetOptIn?, paymentMethod: "online" | "cod" }
```

**201** `data: { orderId, restaurantName, status, vegFleetOptIn, order, clientSecret, razorpayOrder, paymentSimulated?, paymentError? }`

| Outcome | What the app does |
| --- | --- |
| `razorpayOrder: { id, amount, currency, keyId }` | open Razorpay Checkout with it |
| `paymentSimulated: true` | dev only: `POST /api/orders/:id/payment/simulate` |
| `paymentError` set (order exists, unpaid) | offer **Retry payment** (below) |
| `200 "Duplicate — existing order returned"` `{ order: { orderId } }` | same `Idempotency-Key` already placed it |
| `400 COD_UNAVAILABLE` / `ADDRESS_NOT_LOCATED` / `OUT_OF_DELIVERY_RANGE` | nothing was created |
| `503 PAYMENT_GATEWAY_UNAVAILABLE` | nothing was created; online payment is down |
| `409 IDEMPOTENCY_IN_PROGRESS` | the first request with this key is still running — wait and poll |

The order is frozen with `charges` and the rupee fields derived from it; `tip` (whole rupees
recommended) is part of `grandTotal`. `POST /api/orders` (raw items) is priced the same way and
needs `deliveryAddress.coordinates` for delivery.

### Paying, retrying, polling (customer)

```
POST /api/orders/:id/payment/verify   { razorpay_payment_id, razorpay_order_id, razorpay_signature }
POST /api/orders/:id/payment/retry
GET  /api/orders/:id/payment
POST /api/orders/:id/payment/simulate     (dev only — 404 unless simulation is on)
```

- **verify** checks the signature **and** fetches the payment from Razorpay: it must be for this
  order's Razorpay order (current or an earlier one from a retry), in INR, for exactly the frozen
  amount, and captured (an `authorized` one is captured here). `200 { order }` (now
  `paymentStatus: "paid"`, `paymentChannel: "online"`). Mismatch → `400 PAYMENT_VERIFICATION_FAILED`
  (the money, if taken, is flagged for return). `502 PAYMENT_GATEWAY_ERROR` → **don't treat as
  failed**: poll the status endpoint; the webhook usually settles it.
- **retry** → same shape as checkout's payment fields: `{ orderId, clientSecret, razorpayOrder, reused }`
  (or `paymentSimulated: true`). Reuses the Razorpay order while it can still be paid at the same
  amount. `409 ALREADY_PAID`, `409 ORDER_CANCELLED`, `409 PAYMENT_ALREADY_RECEIVED` (a payment is
  settling — poll instead), `400 NOT_ONLINE_PAYMENT`.
- **status** → `{ orderId, paymentMethod, paymentStatus, paid, confirmedVia: "verify"|"webhook"|"simulation"|null, failureReason, amount, canRetry, refund }`.

### Hosted checkout page

`GET /checkout.html?key=&order_id=&amount=&currency=INR&name=&redirect=yulostores://…` — the
Razorpay bridge page for the mobile app's in-app browser. Its script is `/checkout.js` (strict
CSP). Redirects back with `status=success|cancelled|failed` and the three Razorpay fields.

### Dine-in bills

Bills are priced by the same engine: food GST per the platform rate (GST-registered restaurants
only), the restaurant's own service charge as before, and the platform fee **once per bill**
(Finance Settings `dineInPlatformFeeUnit` can make it once per round; none on an empty bill).
Bill payloads keep `charges.*` (rupees, now with `roundOff`) and add `chargeBreakdown` (paise).
Guest payment: see "Pay the Table's Bill (guest)" above. Counter payment:
`POST /api/staff/:rid/waiter/sessions/:sessionId/bill/mark-paid { method }` (waiter) or
`POST /api/owner/:rid/bills/:billId/mark-paid { method }` (owner) — `method: "cash"|"upi"|"card"`.

### Fields every client may now see

| On | Field | Meaning |
| --- | --- | --- |
| Order, Bill | `paymentChannel` | `online` (paid to Yulo via Razorpay) · `counter` (paid to the restaurant at the table) · `cod` (cash to the rider) |
| Order, Bill | `paymentConfirmedVia` | `verify` · `webhook` · `simulation` |
| Order, Bill | `paymentIntentHistory` | every Razorpay order id it has had |
| Order, Bill | `paymentFailureReason` | why a payment was refused / failed |
| Order | `charges` | frozen breakdown (above) |

**Never returned to customers, owners, riders or the public:** `financials`, `razorpayFee`,
`razorpayTax` (platform-internal; admin breakdown endpoints only).

---

## Refunds & Cancellations

### Customer cancel

```
POST /api/orders/:id/cancel      { confirmNoRefund?: boolean }
```

| Order status | Result |
| --- | --- |
| `placed`, `confirmed` | cancelled; an online payment is **refunded in full** automatically |
| `preparing`, `ready` | `400 CONFIRMATION_REQUIRED` (`details: { refundPercent: 0 }`) unless `confirmNoRefund: true` — then cancelled with **no refund**; the restaurant is paid |
| `out_for_delivery` / picked up / finished | `409 ORDER_NOT_CANCELLABLE` |

**200** `data: { order }` with `order.refund` = the customer view below (or `null`).

### Automatic refunds

| Who cancels | Refund | Razorpay fee borne by (Finance Settings `refundFeeBorneBy`) |
| --- | --- | --- |
| Restaurant rejects | full | `restaurant_reject` → restaurant (default) |
| Nobody answered in time | full | `approval_timeout` → restaurant |
| Customer before cooking | full | `customer_cancel_before_accept` → restaurant |
| Kitchen / floor / admin after accepting | full | `restaurant_cancel_after_accept` → restaurant |
| A payment lands on an already-cancelled order | full | per the original cancel's cause |

Refunds go through Razorpay (`speed: "normal"`), one per order (idempotent). When the restaurant
bears the fee, a `refund_gateway_fee` debit (Razorpay's fee incl. its GST) lands on its ledger.
Only orders actually paid online are refunded.

### `order.refund` (customer view)

```json
{ "status": "processing", "amount": 357, "amountPaise": 35700, "initiatedAt": "…", "processedAt": null,
  "timeline": "Refund of ₹357.00 started — it usually reaches your original payment method in 5–7 business days." }
```

`status`: `pending | processing | processed | failed` (failed: "Your refund is delayed — our team
has been alerted…"). Also on `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/tracking`
(`refund`) and the payment-status endpoint. Order `paymentStatus` becomes `refunded` once processed;
`refundStatus` (legacy) mirrors it.

---

## Owner — Bank Account, Ledger & Settlements

All under `/api/owner/:restaurantId/…` with the owner's token (`403 NOT_OWNER` for another
restaurant). Amounts in **paise**.

### Bank account (where settlements are paid) — available before approval

```
GET /api/owner/:restaurantId/payout-account   → data: { account }
PUT /api/owner/:restaurantId/payout-account   { accountHolderName, accountNumber, confirmAccountNumber, ifsc, bankName?, branch?, accountType: "savings"|"current" }
                                              → data: { account, changed }
```

`account`: `{ status: "not_added"|"pending_verification"|"verified"|"rejected", accountHolderName,
accountNumberLast4, accountNumberMasked: "XXXXXX9012", ifsc, bankName, branch, accountType,
rejectionReason, submittedAt, verifiedAt, proofDocument: { _id, status, uploadedAt } | null }`.
The full number is never returned. Validation: IFSC `^[A-Z]{4}0[A-Z0-9]{6}$` (upper-cased),
9–18 digits, confirmation must match. Before verification a change replaces the account (→ `pending_verification`;
identical re-save is a no-op). Once **verified**, a change becomes a *change request* (`pendingChange`, see
*Bank account change requests*) and the verified account stays live. Proof: upload a cancelled cheque / statement
as document type `bank_statement` (`POST /api/owner/:restaurantId/documents`, field `document`); for a change
request upload the new account's proof as type **`bank_statement_change`** (only while a request is open —
else `409 NO_OPEN_REQUEST`); it becomes the verified `bank_statement` when the admin verifies the change.
`503 ENCRYPTION_NOT_CONFIGURED` if the server has no encryption key.

### Ledger

```
GET /api/owner/:restaurantId/ledger?page&limit(≤100)&type&week=<any date in the week>&from&to
→ data: { entries, total, page, limit, totals: { creditsPaise, debitsPaise, netPaise }, range }
```

`entry`: `{ _id, type, direction: "credit"|"debit", amountPaise, orderId?, billId?, eligibleAt,
settlementId, note, breakdown }`. Types: `order_earning`, `dine_in_earning`,
`counter_platform_fee`, `refund_gateway_fee`, `adjustment`, `carry_forward`.
`breakdown` (owner view): `{ paymentChannel, customerPaid, yuloMoney: { platformFee, deliveryCharge },
settlementCharge: { base, gst, total, percent }, restaurantBorneDelivery, planCharge, adCharge,
penalty, restaurantNet, tip, settingsVersionId }` — Razorpay's fee, Yulo's margin and rider pay
are removed.

### Settlements

```
GET /api/owner/:restaurantId/settlements?status&page&limit
GET /api/owner/:restaurantId/settlements/:settlementId          → data: { settlement, entries }
GET /api/owner/:restaurantId/settlements/:settlementId/export   → text/csv (the per-order statement)
```

`settlement`: `{ _id, restaurantId, periodStart, periodEnd, status, totals, entryCount, payout,
holdReason, holdNote, approvedAt }`. `status`: `draft | approved | processing | paid | failed |
on_hold | carried_forward`. `holdReason`: `NEGATIVE_BALANCE_CARRIED_FORWARD | NEGATIVE_BALANCE |
PAYOUT_ACCOUNT_NOT_VERIFIED | MANUAL`. `totals` (paise): `grossCustomerPaid, yuloMoneyPlatformFee,
yuloMoneyDelivery, restaurantBorneDelivery, settlementCharge { base, gst, total },
counterPlatformFees, refundGatewayFees, adjustments, penalties, carryForwardIn, carryForwardOut,
planCharges, adCharges, failedPayoutsCarriedIn, tips, netPayable` (`tips` are passed to riders — listed so the statement adds up; not in the restaurant's net) (`failedPayoutsCarriedIn` ≥ 0 — a
failed payout carried into this week, separate from negative-balance `carryForwardIn`). `payout`: `{ provider, reference, utr, initiatedAt, paidAt,
failureReason }`. Weeks run Monday 00:00 → Sunday 23:59 IST.

---

## Admin — Finance (settings, money views, refunds, settlements, payouts)

All under `/api/admin/finance/…` (and `/api/admin/stores/:id/payout-account…`), admin token.
Every mutation is written to the admin activity log.

### Finance Settings (versioned)

```
GET  /api/admin/finance/settings   → data: { active, upcoming, history, units }
POST /api/admin/finance/settings   { settings: { <any subset> }, effectiveFrom?: ISO datetime, note? }
                                   → 201 data: { version, changes: [{ field, from, to }],
                                                 reappliedTo: [{ scheduledVersion, effectiveFrom, version|null, fields, skippedFields }] }
```

Fields (money in paise, percents as numbers): `foodGstPercent`, `serviceGstPercent`,
`customerPlatformFee`, `dineInPlatformFeeUnit` (`bill|order`), `deliveryPerKmRate`,
`deliveryMinCharge`, `deliveryDistanceRounding`, `settlementChargePercent`,
`settlementChargeBase` (`customer_total|restaurant_share`), `codEnabled`, `riderBasePay`,
`riderBaseKm`, `riderPerKmRate`, `riderIncentivePerKmRate` (extra per km over the same km, 0 = off), `settlementCycle { weekStartsOn, timezone }`, `payoutDayOfWeek`,
`carryForwardNegative`, `payoutProvider` (`manual|bank_file|razorpayx|route`),
`payoutBankFileFormat`, `refundFeeBorneBy { restaurant_reject, approval_timeout,
customer_cancel_before_accept, restaurant_cancel_after_accept }` (`restaurant|platform`),
`customerCancelAfterPreparationRefundPercent` (must be 0 for now).
A save creates a new version (never edits one); `effectiveFrom` may be future, never past. The
change is merged onto the version in force at `effectiveFrom`, and copied onto any version already
scheduled after it (`reappliedTo`) so a later scheduled change can't silently undo it.
`400 VALIDATION_ERROR`, `400 NO_CHANGES`.

### Store GST flag & bank account

`PATCH /api/admin/stores/:id { gstRegistered: boolean }` (a GST-registered store needs a valid GSTIN).

```
GET   /api/admin/stores/:id/payout-account           → data: { account }   (masked, as the owner sees it)
POST  /api/admin/stores/:id/payout-account/reveal    → data: { accountNumber, account }   (audit-logged; Cache-Control: no-store)
PATCH /api/admin/stores/:id/payout-account/verify    { submittedAt }                 → data: { account }
PATCH /api/admin/stores/:id/payout-account/reject    { reason (3–300), submittedAt } → data: { account }
```

`submittedAt` (required) is the `account.submittedAt` the admin checked. If the owner has changed
the account since, the decision is refused with `409 ACCOUNT_CHANGED` — reload and check again.

### Per-order / per-bill money view

```
GET /api/admin/finance/orders/:orderId/breakdown
GET /api/admin/finance/bills/:billId/breakdown
→ data: { order|bill: {…summary}, charges, financials, projected, riderEarnings?, ledgerEntries }
```

`financials` (frozen when it became settlement-eligible): the owner fields plus
`gateway { fee, tax, total }` (Razorpay's actual cut), `yuloSettlementMargin`, `riderPay`.
`projected` is a preview from today's settings while `financials` is still `null`.

### Refunds

```
GET  /api/admin/finance/refunds?status=pending|processing|processed|failed&source=order|bill|stray_payment&page&limit
POST /api/admin/finance/refunds/:id/retry      → data: { source, refund, refundStatus }
PATCH /api/admin/orders/:id/cancel             { reason (3–300) } → data: { order }   (full refund, rider released, audit-logged)
```

Rows come from orders, bills and stray payments; each has `source: "order"|"bill"|"stray_payment"`
(filter accepts `stray` as a short form), `restaurantName`, and
`:id` is that document's id. A stray payment is captured money Yulo holds that can't count
towards its order/bill (`kind`: `duplicate_payment`, `bill_already_settled`, `bill_total_changed`,
`refused_payment`, `dine_in_round_cancelled`). `pending` with no `razorpayRefundId` = owed back,
not yet sent; a `dine_in_round_cancelled` row has `amountPaise: null` (admin decides — retry
answers `409 REFUND_AMOUNT_UNKNOWN`). A refund stuck in `processing` without a Razorpay refund id
is retryable.

### Settlements

```
GET   /api/admin/finance/settlements?restaurantId&status&weekStart&page&limit
POST  /api/admin/finance/settlements/generate            { weekStart }   → data: { periodStart, periodEnd, count, settlements }
GET   /api/admin/finance/settlements/:id                  → data: { settlement, entries, platformTotals: { gatewayFees, yuloSettlementMargin, riderPay } }
PATCH /api/admin/finance/settlements/:id/approve
PATCH /api/admin/finance/settlements/:id/hold             { note }
PATCH /api/admin/finance/settlements/:id/unhold
PATCH /api/admin/finance/settlements/:id/mark-paid        { utr }        (paid outside the system)
PATCH /api/admin/finance/settlements/:id/retry-payout     (failed → approved, next batch)
PATCH /api/admin/finance/settlements/:id/carry-forward    (failed → closed; amount credited to next week)
POST  /api/admin/finance/settlements/adjustments          { restaurantId, amountPaise, direction: "credit"|"debit", kind: "correction"|"penalty", note }
GET   /api/admin/finance/settlements/export?weekStart     → text/csv, one row per restaurant
GET   /api/admin/finance/settlements/:id/export           → text/csv, the settlement's rows (admin columns)
```

Generation is idempotent and runs automatically on Mondays 03:00 IST (needs Redis). A week that
hasn't started can't be generated (`409 WEEK_NOT_STARTED`); a running week can be generated as a
preview but not approved until it is over (`409 WEEK_NOT_ENDED`). Concurrent generations are
serialised per settlement (`409 SETTLEMENT_BUSY` for actions during one). A negative week is
carried forward once; if later credits make it positive again, the carry is reversed and it
returns to `draft`. Approve needs a draft with `netPayable > 0` and a verified bank account. A penalty must be a
debit (no GST).

### Payout batches (bank bulk upload)

```
GET  /api/admin/finance/payout-batches?status&page&limit
POST /api/admin/finance/payout-batches          { settlementIds?, note? }   → 201 data: { batch, skipped }
GET  /api/admin/finance/payout-batches/:id      → data: { batch, settlements }
GET  /api/admin/finance/payout-batches/:id/file → the bank's bulk-payment file (full account numbers; audit-logged; no-store)
POST /api/admin/finance/payout-batches/:id/reconcile   { rows: [{ reference, status: "paid"|"failed"|"returned", utr?, reason? }] }  or  { csv: "<bank response file>" }
                                                        → data: { batch, summary: { paid, failed, returned, unchanged, conflicts, unmatched } }
POST /api/admin/finance/payout-batches/:id/cancel      { confirmNotUploaded: true }
```

`batch.status`: `created | downloaded | partially_reconciled | reconciled | cancelled`.
Creating claims approved settlements (`→ processing`) and snapshots each beneficiary bank account;
the file is refused (`409 BENEFICIARY_CHANGED`) if any account changed since — even if re-verified.
Payment references are `YULO-<full settlement id>-<attempt>`. A `returned` result never reopens a
settlement an admin marked paid by hand. CSV cells that a spreadsheet would run as a formula are
prefixed with `'`; account-holder names are limited to letters, digits, spaces and `. , & ' ( ) / -`.
One batch per settlement, ever. File
layout: Finance Settings `payoutBankFileFormat` (`generic_csv` until the bank's preset is added).

### Rider payouts (changed)

`GET /api/admin/delivery-partners/:id/payouts?period=weekly|monthly` rows now carry `basePay`,
`distancePay`, `distanceIncentive`, `tips`, `grossEarnings` (incentive included), `netPayable` (= gross + tips + incentives − deductions)
and `payable`. `POST /api/admin/delivery-partners/payouts/mark-paid { payoutIds }` →
`{ modifiedCount, skipped: [{ payoutId, reason }] }` — only **weekly** payouts whose week has
**ended** are paid; paid payouts are frozen (`409 PAYOUT_FROZEN` on adjust); monthly rows are
statements.

### Finance overview — Yulo money (F6)

`GET /api/admin/finance/overview?from&to` adds `yulo` (rupees, from the ledger's settled lines,
by settlement-eligible date): `{ yuloRevenue (= platformFees + deliveryCharges + settlementMargin),
platformFees, deliveryCharges (customer-paid + restaurant-borne free delivery), settlementCharges,
settlementMargin, gatewayFees, gatewayGst, gst { foodRestaurantLiability, yuloLiability,
yuloOnPlatformFees, yuloOnDelivery, yuloOnSettlementCharges }, ledgerRows }`. The older fields
(`grossRevenue`, `commissionRevenue` = settlement charge on GMV, …) are unchanged.

### Restaurant payouts — lifecycle (B12, manual release)

Two status axes on every payout (settlement): **eligibility** `pending` (still clearing) ·
`eligible` · `on_hold`, and **transfer** `not_scheduled` · `scheduled` · `processing`
(progress step "Released") · `paid` · `failed`. Views return `eligibility`, `transfer
{ status, label, scheduledFor, paidAt, bankReference, lastFailure }`, `nextAction` and
`ownerView { status, message }` (the sentence the restaurant sees). Nothing turns Paid on its
own — a person records it with the bank reference.

```
GET   /api/admin/finance/payouts/weekly?weekStart          (default: last ended week)
GET   /api/admin/finance/payouts/clearance?restaurantId&page&limit
GET   /api/admin/finance/payouts/history?restaurantId&transferStatus&from&to&page&limit
GET   /api/admin/finance/payouts/history/export?…          → text/csv (the filtered set)
GET   /api/admin/finance/payouts/options                    → { holdReasons, failureReasons, payoutDayOfWeek, defaultReleaseDate }
GET   /api/admin/finance/payouts/:id                        → payout detail
PATCH /api/admin/finance/payouts/:id/schedule        { scheduledFor? }        not scheduled → scheduled
PATCH /api/admin/finance/payouts/:id/schedule-date   { scheduledFor }         change date (re-confirms the destination)
PATCH /api/admin/finance/payouts/:id/release         { expectedNetPaise? }    scheduled → processing (attempt ref YULO-ATT-<yyyymmdd>-<seq>)
PATCH /api/admin/finance/payouts/:id/mark-paid       { bankReference (4–40), creditedAt? }   processing → paid
PATCH /api/admin/finance/payouts/:id/mark-failed     { reason, note? }        processing → failed (stays eligible, same statement)
PATCH /api/admin/finance/payouts/:id/reschedule      { scheduledFor? }        failed → scheduled (keeps lastFailure)
PATCH /api/admin/finance/payouts/:id/hold            { reason, note? }        from not scheduled / scheduled / failed; clears the date
PATCH /api/admin/finance/payouts/:id/hold-reason     { reason, note? }
PATCH /api/admin/finance/payouts/:id/release-hold                              → eligible, not scheduled
                                                     every PATCH → { settlement }
```

- **Weekly batch** → `{ periodStart, periodEnd, kpis { batchTotal { amountPaise, restaurants, orders },
  readyToRelease, onHold { …, reasons }, awaitingClearance { amountPaise, orders } }, rows [{ settlementId,
  restaurant { name, gstRegistered }, foodInclGstPaise, deductionsPaise, netPayablePaise, eligibility,
  transfer, holdLabel, nextAction, counts }], tabCounts { clearanceQueue, bankRequests, paymentIssues } }`.
- **Clearance queue** — one row per order/bill not yet cleared: `kind, id, displayNo, restaurant, placedAt,
  customerPaidPaise, expectedPayoutPaise, clearsAt, stage: awaiting_delivery|clearing`; `totals`.
- **History** — `kpis { paid, scheduled { …, nextDate }, notYetScheduled }`; rows with `transferDate`
  (paid date when paid, else scheduled date) and `bankReference`.
- **Detail** — `settlement` (incl. `hold.internalNote`, admin only), `restaurant`, `destination { last4,
  verified, changeRequested }`, `calculation { lines, netPayoutPaise }` — lines Food incl. GST ("Food"
  when not GST-registered), Free delivery, Settlement fees, Dine-in dues, Refund adjustment, Adjustments /
  Carried forward (when non-zero) — `counts`, `records`, `progress`, `linkedTickets`, `ownerView`.
- Reasons — hold: `dispute_review | bank_details_review | compliance_review | other`; failure:
  `bank_rejected_credit | account_closed_or_frozen | name_mismatch | invalid_ifsc | other` (`other`
  needs a note). The hold note is staff-only (never in an owner response).
- Errors: `409 NOT_SCHEDULED`, `NOT_PROCESSING`, `AMOUNT_CHANGED`, `BENEFICIARY_CHANGED`,
  `WEEK_NOT_ENDED`, `NOT_APPROVABLE`, `PAYOUT_ACCOUNT_NOT_VERIFIED`, `CONCURRENT_UPDATE`.
- **Clearing:** online money is eligible at max(delivered / bill paid, payment + 2 working days IST,
  Sat/Sun skipped) — it joins the statement of the week it clears in. Counter rows are eligible at once.
- **Older endpoints:** `settlements/:id/approve` = schedule (default date: next `payoutDayOfWeek`);
  `retry-payout` = reschedule to the next payout day; `mark-paid { utr }` still works; payout-batch
  reconcile accepts `preview: true` (dry run) and records `creditedAt` / `lastFailure`.

### Bank account change requests (B12)

Once an account is **verified**, an owner's `PUT …/payout-account` creates a change request; the
verified account stays live (payouts keep going to it) until an admin verifies the new one. A
not-added / pending / rejected account is still replaced directly. `account` gains
`pendingChange { status: in_review|awaiting_restaurant|rejected, accountHolderName, accountNumberLast4,
accountNumberMasked, ifsc, bankName, branch, accountType, requestedAt, infoRequest { message, at },
rejectionReason, proofDocument } | null` and `hasPendingChange`. PUT → `{ account, changed,
changeRequested }`.

```
GET   /api/admin/bank-requests?status=open|in_review|awaiting_restaurant|rejected|all&page&limit
      → { requests [{ restaurantId, restaurantName, receivedAt, currentAccountLast4, requestedAccountLast4,
          requestStatus, affects { settlementId, periodStart, periodEnd, netPayablePaise, eligibility,
          transferStatus, scheduledFor }, request }], total, counts { open, awaitingRestaurant } }
PATCH /api/admin/stores/:id/payout-account/change/verify        { requestedAt }
PATCH /api/admin/stores/:id/payout-account/change/reject        { reason (3–300), requestedAt }
PATCH /api/admin/stores/:id/payout-account/change/request-info  { message (3–500), requestedAt }
POST  /api/admin/stores/:id/payout-account/reveal               { which?: "current"|"requested" } → { accountNumber, which, account }
```

`409 ACCOUNT_CHANGED` (stale `requestedAt`), `409 NO_OPEN_REQUEST`. All audit-logged, `no-store`.

### Owner — Payments & Payouts (B12)

All `GET` under `/api/owner/:restaurantId/payments`, approved restaurants, `no-store`. Never
Razorpay's fee, Yulo's margin, rider pay, the staff hold note or admin ids.

```
/overview?statementId|weekStart&status&page&limit
   → { isEmpty, period, selectedStatementId, nextPayout { statementId, period, netPaise, eligibility,
       transferStatus, scheduledFor, holdLabel, ownerView } | null, nextPayoutReason,
       stillClearing { amountPaise, orderCount }, yuloMoney { amountPaise, periodStart, periodEnd },
       payoutDestination { last4, status, holderName, frequency: "weekly", hasPendingChange },
       statements [{ statementId, period, transferStatus, netPaise }],
       recentOrders { rows [{ kind: order|bill, id, displayNo, date,
         paymentType: online|dine_in_online|dine_in_counter|counter|cod, counterMethod,
         customerPaidPaise|null, youReceivePaise (signed), status: pending|eligible|on_hold|settled|refunded,
         statementId }], total, page, limit } }
/history?transferStatus&from&to&page&limit
   → { kpis { totalPaidPaise, upcomingEligible { statementId, netPaise, scheduledFor } | null,
       availableStatements }, rows [{ statementId, period, transferDate, netPayoutPaise, transferStatus,
       eligibility, ownerView }], total, page, limit }
/statements/:statementId
   → { statement { statementId, period, eligibility, transfer, holdLabel, destinationLast4, bankReference,
       transferDate, netPayoutPaise, clearedAt, entryCount }, ownerView, timeline [prepared, eligible,
       on_hold?, scheduled, released, failed { reasonLabel }?, paid], yuloMoneyPaise,
       calculation { lines, netPayoutPaise }, otherFeeCategories, orders [ …row ], hasEntries }
/orders/:orderId     /bills/:billId
   → { kind, id, displayNo, tableNumber, orderType, date, paymentType, status,
       customerBill { paidAtTable, counterMethod?, lines, paidAmountPaise },
       restaurantSettlement { projected, lines, receivedPaise }, otherFeeCategories,
       clearance { stage: awaiting_delivery|clearing|eligible|in_statement|settled|refunded|counter,
         paidAt, clearsAt, eligibleAt, scheduledFor },
       linkedStatement { statementId, period, netPayoutPaise, contributionPaise } | null,
       yuloMoneyPaise, refund | null, ownerView }
/settings
   → { account { status, accountHolderName, accountNumberLast4, accountNumberMasked, rejectionReason,
       verifiedAt, proofDocument, pendingChange { status, accountNumberLast4, requestedAt, infoRequest,
       rejectionReason } | null, hasPendingChange }, frequency: "weekly",
       nextScheduledPayout { statementId, period, netPaise, scheduledFor, destinationLast4 } | null }
```

`yuloMoney` = customer-paid platform fee + delivery on online money only (a counter dine-in
platform fee is a restaurant debit). `nextPayout` is the money actually on its way: weeks owing nothing (carried forward /
net ≤ 0) are skipped, then the furthest along wins — processing, then scheduled (soonest date), then failed,
then not scheduled / held — oldest week first. A status-filtered recent-orders list searches the latest
500 orders and 500 bills. CSV statement export: `GET /api/owner/:rid/settlements/:id/export`.

### PDF downloads (decided 2026-10-20)

Server-generated PDFs, built from the same views as the screens (never re-computed). A4,
Noto Sans (has ₹), "Generated … IST" + page numbers. All: `Content-Type: application/pdf`,
`Content-Disposition: attachment; filename="…"`, `Cache-Control: no-store`, same auth and scoping
as the JSON endpoints.

```
Owner
GET /api/owner/:restaurantId/settlements/:settlementId/pdf        weekly statement (yulo-statement-<restaurant>-<yyyy-mm-dd>.pdf)
GET /api/owner/:restaurantId/payments/orders/:orderId/pdf          order payment statement (yulo-order-<no>-<date>.pdf)
GET /api/owner/:restaurantId/payments/bills/:billId/pdf            bill payment statement (yulo-bill-<no>-<date>.pdf)
Admin (audit-logged: payout.statement_pdf / payout.receipt_pdf)
GET /api/admin/finance/payouts/:id/pdf                             statement + platform figures (Razorpay fees, Yulo margin, rider pay, hold internal note)
GET /api/admin/finance/payouts/:id/receipt.pdf                     payout receipt — paid payouts only (409 NOT_PAID before)
```

Owner PDFs never contain Razorpay's fee, Yulo's margin, rider pay or the staff hold note. A
foreign statement/order/bill id answers `404`; another owner's restaurant `403`.

### Payment issues (B12 — on SupportTicket)

Ticket number `YP-YYYYMMDD-NNN`; `kind: payment`; `issueType: payout_not_received | wrong_deduction |
missing_order`; statuses `open · in_review · awaiting_restaurant · resolved` (old `in_progress` /
`closed` accepted on input; customer and rider apps still receive the old values). A ticket never
changes a payout. Account/card numbers and OTPs in text are masked before storing (`redacted: true`).
Attachments: PDF / JPG / PNG ≤ 5 MB per message, streamed through the API (no storage URL).

```
Owner  /api/owner/:restaurantId/payment-issues
  POST /                         { issueType, description (10–4000), contactEmail, contactPhone?, settlementId?|orderId?|billId? } (+ multipart attachment) → 201 { ticket }
  GET  /?status&page&limit       → { tickets, total, page, pages, counts }
  GET  /:ticketId                → { ticket }   (progress, awaitingInformation, linkedRecord, messages[{ from: support|restaurant, … }])
  POST /:ticketId/messages       { text } (+ attachment)
  GET  /:ticketId/attachments/:attachmentId
Admin  /api/admin/tickets
  GET  /?kind=payment|general&issueType&restaurantId&status   (+ counts)
  GET  /counts?kind=
  POST /:id/request-information  { text }      → awaiting_restaurant (400 MESSAGE_REQUIRED without text)
  PATCH /:id                     { status, resolutionNote? }   (awaiting_restaurant only via request-information)
  POST /:id/messages             { text } (+ attachment)
  GET  /:id/attachments/:attachmentId
```

`linkedRecord`: payout `{ kind: payout, settlementId, period, amountPaise, transferStatus, eligibility,
scheduledFor, paidAt, last4, bankReference }` or order/bill `{ kind, displayNo, date, amountPaise,
transferStatus, statement }`.

---

## Service areas (hexagons)

Where Yulo delivers: a set of [H3](https://h3geo.org) cells at resolution 9 (about 400 m across). Super admin only:

```
GET    /api/admin/service-areas             → data: { resolution: 9, areas: [{ _id, name, status, cells, createdAt, updatedAt }] }
POST   /api/admin/service-areas             { name, status?, cells? }   → 201 data: { area }
PATCH  /api/admin/service-areas/:areaId     { name?, status?, cells? }  (`cells` replaces the whole list)
DELETE /api/admin/service-areas/:areaId
```

`status`: `draft` (default, no effect) | `coming_soon` | `live`. Up to 20,000 cells per area.
`400 INVALID_CELLS` (not an H3 cell at resolution 9), `400 AREA_EMPTY` (publishing with no cells).

**While no area is `live`, nothing is restricted** and only the 25 km radius applies. Once one is, it
applies everywhere: a pin outside every live area gets `deliversToPin: false`, `deliveryIssue:
"OUT_OF_SERVICE_AREA"`, and `400 OUT_OF_SERVICE_AREA` when ordering. Restaurants are still listed.

`GET /api/geo/serviceability?at=lng,lat` also returns `comingSoonArea`: the name of the `coming_soon`
area the pin is in, or `null`.

---

## Training videos (YouTube)

Admin (page: Delivery Partners):

```
GET    /api/admin/delivery-partners/training-videos              → data: { videos: [{ _id, title, description, youtubeId, url, isActive, createdAt }] }
POST   /api/admin/delivery-partners/training-videos              { url, title?, description? }   → 201 data: { video }
PATCH  /api/admin/delivery-partners/training-videos/:videoId     { url?, title?, description?, isActive? }
DELETE /api/admin/delivery-partners/training-videos/:videoId
PUT    /api/admin/delivery-partners/training-videos/order        { ids: [every video, in order] }
```

`url` is any YouTube video link (watch, youtu.be, Shorts, live, embed). Without a `title` YouTube's own
is used. `400 INVALID_YOUTUBE_LINK | VIDEO_NOT_FOUND | VIDEO_NOT_PLAYABLE | TITLE_REQUIRED`,
`409 VIDEO_ALREADY_ADDED`, `409 LIST_CHANGED` (reorder). Changing a video's link, or removing it, clears who watched it.

Rider app (never required to go online):

```
GET  /api/partner/training/videos                      → data: { videos: [{ id, title, description, youtubeId, watched }] }
POST /api/partner/training/videos/:videoId/watched     → the same list
```

---

## Partner — Earnings & Config

```
GET /api/partner/config                          → data: { config: { codEnabled } }
GET /api/partner/earnings?period=today|weekly|monthly
GET /api/partner/earnings?month=YYYY-MM          any month
GET /api/partner/earnings?date=YYYY-MM-DD        any day
```

Send only one of `period`, `month`, `date` (`400 VALIDATION_ERROR` otherwise, or for a date that doesn't exist).
All three return the same shape. `days[]`: `{ date, orders, total }` for every day with a delivery, oldest
first, never cut short. `period=monthly` also returns `firstDeliveryAt` (or null): how far back there is anything to show.

Earnings now adds `period { start, end }` (IST), real `tips`, and `deliveries[]`:
`{ orderId, restaurantName, deliveredAt, distanceKm, basePay, distancePay, distanceIncentive, surgePay, tip, penalty, total }`
(rupees, newest first, up to 100; `date=` lists the whole day). Rider pay is fixed when the rider accepts the order: base
₹20 for the first 2 km, ₹5/km plus any distance incentive beyond (Finance Settings), plus the
customer's tip — the offer's `fare` shows the same figure, and its `distanceIncentive` how much of it is
the incentive. The period's `incentiveBonus` is the sum of the lines' `distanceIncentive`. COD offers carry `codAmount` = the order's `grandTotal`.

`GET /api/partner/orders/:orderId/summary` → `{ totalKm, payout: { basePay, distancePay, distanceIncentive, surge, tip, penalty, total } }`
(rupees; frozen at acceptance; missing parts of a legacy breakdown are 0; `total` = base + distance + distance incentive + surge + tip − penalty,
the same sum as the earnings lines). Rider socket event **`order_cancelled { orderId }`** — the order was cancelled;
accept / verify-pickup / deliver on it answer `409 ORDER_CANCELLED` (`ORDER_UNAVAILABLE` if reassigned).

---

## Razorpay Webhooks

```
POST /api/webhooks/razorpay        (raw JSON body; X-Razorpay-Signature, X-Razorpay-Event-Id)
```

Each event id is processed once (stored in `webhookevents`). `400 INVALID_SIGNATURE` for a bad
signature; `502/500` for a transient failure (Razorpay retries); `200` otherwise (including
unknown orders and permanently failed events, which are recorded).

| Event | Effect |
| --- | --- |
| `payment.captured`, `order.paid` | Settles the order or bill whose Razorpay order (current or earlier) it is for — after the same amount/currency checks as verify |
| `payment.failed` | Marks a not-yet-paid order `failed` (never downgrades a paid one) |
| `refund.processed` | Refund → `processed`; order `paymentStatus: refunded` |
| `refund.failed` | Refund → `failed` (logged as an alert; admin retry) |
| `refund.created` | Acknowledged |

Enable exactly these in the Razorpay dashboard → Settings → Webhooks, pointing at
`https://<api-host>/api/webhooks/razorpay` with the `RAZORPAY_WEBHOOK_SECRET`.
