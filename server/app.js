import express from 'express';
import { fileURLToPath } from 'node:url';
import * as Sentry from '@sentry/node';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { env } from './config/env.js';
import logger from './utils/logger.js';
import { apiLimiter } from './middleware/rateLimiter.js';
import { errorHandler } from './middleware/errorHandler.js';
import authRoutes from './routes/auth.routes.js';
import userRoutes from './routes/user.routes.js';
import appRoutes from './routes/app.routes.js';
import restaurantRoutes from './routes/restaurant.routes.js';
import cuisineRoutes from './routes/cuisine.routes.js';
import itemRoutes from './routes/item.routes.js';
import searchRoutes from './routes/search.routes.js';
import homeRoutes from './routes/home.routes.js';
import cartRoutes from './routes/cart.routes.js';
import offerRoutes from './routes/offer.routes.js';
import checkoutRoutes from './routes/checkout.routes.js';
import orderRoutes from './routes/order.routes.js';
import geoRoutes from './routes/geo.routes.js';
import webhookRoutes from './routes/webhook.routes.js';
import reviewRoutes from './routes/review.routes.js';
import supportRoutes from './routes/support.routes.js';
import ownerRouter from './routes/owner/index.js';
import staffRouter from './routes/staff/index.js';
import adminRouter from './routes/admin/index.js';
import partnerRouter from './routes/partner/index.js';
import sellerRouter from './routes/seller/index.js';
import careersRoutes from './routes/careers.routes.js';
import riderFeeRoutes from './routes/riderFee.routes.js';

const app = express();

app.set('trust proxy', 1);

app.use(helmet());
// helmet's default CSP (script-src 'self', etc.) would silently block
// public/checkout.html from loading Razorpay's hosted checkout.js and talking to
// Razorpay's own domains — this page is the one place in the app that needs to load a
// third-party script, so those headers are rewritten here, scoped to just this path.
// A second helmet({ contentSecurityPolicy: false }) instance does NOT work for this —
// `false` just skips that middleware's own header write, it doesn't clear the value the
// blanket helmet() above already set — so this sets res headers directly instead,
// overwriting/removing them for requests matching this exact route only.
// Applied to checkout.js too, so the script the page loads is served under the same policy.
app.use(['/checkout.html', '/checkout.js', '/rider-fee.html', '/rider-fee.js'], (req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://checkout.razorpay.com",
      "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://lumberjackv2.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "img-src 'self' data: https://*.razorpay.com",
      "style-src 'self' 'unsafe-inline'",
    ].join('; ')
  );
  res.removeHeader('Cross-Origin-Opener-Policy');
  res.removeHeader('Cross-Origin-Resource-Policy');
  next();
});
// ALLOWED_ORIGINS=* was previously passed straight through as `origin: ['*']` — the `cors`
// package does exact string matching against the array, so a real browser's Origin header
// (always a real URL, never the literal string "*") could never match; combined with
// `credentials: true`, a literal '*' isn't even spec-legal (browsers reject
// Access-Control-Allow-Origin: * alongside Access-Control-Allow-Credentials: true). This silently
// blocked every real browser client — never caught before because every prior test against this
// backend was curl or a raw socket.io-client script, neither of which enforces CORS at all.
// `origin: true` makes the `cors` package dynamically reflect whatever Origin the request
// actually sent (the correct way to say "any origin" while still allowing credentials); a real
// comma-separated allowlist (the production case) is unaffected, still exact-matched as before.
const allowedOrigins = env.ALLOWED_ORIGINS.split(',').map((o) => o.trim());
// Content-Disposition is exposed so a portal on another domain can read a download's file name
// (bills Excel, statement and payment PDFs) — without it the browser hides the header.
app.use(
  cors({
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
    credentials: true,
    exposedHeaders: ['Content-Disposition'],
  })
);

// Mounted BEFORE express.json(): Razorpay signs the exact raw request bytes, which
// express.json() below would already have parsed (and could re-serialize differently)
// by the time any route further down the stack saw them. express.raw() here — applied
// only to this one path, not globally — is what lets controllers/webhook.controller.js
// verify against the untouched body. As a side effect this also runs before
// cookieParser/pinoHttp/apiLimiter below; none of those matter for a signature-
// authenticated, cookie-less server-to-server call, and apiLimiter's per-IP customer
// assumption doesn't fit Razorpay's delivery pattern anyway.
app.use('/api/webhooks', express.raw({ type: 'application/json' }), webhookRoutes);

// Coupon settings carry the partner agreement — up to 100,000 characters, and Hindi takes 3 bytes
// a character in UTF-8 — so this one admin route parses a larger body (it is admin-only behind
// authentication). Parsed here first, the global 10 kb parser below skips it; every other route
// keeps the 10 kb cap.
app.use('/api/admin/coupon-settings', express.json({ limit: '400kb' }));
app.use('/api/admin/service-areas', express.json({ limit: '400kb' }));
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use(pinoHttp({ logger }));
// Session refresh is deliberately outside this budget — it carries its own,
// higher one (routes/auth.routes.js). Sharing the global one meant a burst of
// screen requests could 429 the refresh call, which the clients could not tell
// apart from an expired session, so they signed the user out on every reload.
// The seller portal's refresh (/seller/auth/refresh) is exempt for the same reason.
const OWN_BUDGET_PATHS = new Set(['/auth/refresh', '/seller/auth/refresh']);
app.use('/api', (req, res, next) =>
  OWN_BUDGET_PATHS.has(req.path) ? next() : apiLimiter(req, res, next)
);

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/app', appRoutes);
app.use('/api/restaurants', restaurantRoutes);
app.use('/api/cuisines', cuisineRoutes);
app.use('/api/items', itemRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/home', homeRoutes);
app.use('/api/cart', cartRoutes);
// A customer's personal offers (live customer activity; 404 while the feature is off).
app.use('/api/offers', offerRoutes);
app.use('/api/checkout', checkoutRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/geo', geoRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/owner', ownerRouter);
app.use('/api/admin', adminRouter);
app.use('/api/staff', staffRouter);
app.use('/api/partner', partnerRouter);
// Seller (coupon partner) portal — COUPON_IMPLEMENTATION_PROMPTS.md.
app.use('/api/seller', sellerRouter);
// Public careers portal (yulo_careers): job applications with a ₹100 form fee.
app.use('/api/careers', careersRoutes);
// The rider food safety fee checkout page's confirmation (public, signature-checked).
app.use('/api/rider-fee', riderFeeRoutes);

app.get('/health', (_, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Absolute, not 'public': a relative path resolves against the process's working directory,
// so starting the server from anywhere but server/ silently 404'd /checkout.html.
app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));

app.use((req, res) => res.status(404).json({
  status: 'error',
  code: 'NOT_FOUND',
  message: `Route ${req.method} ${req.originalUrl} not found`,
}));

// After every route, before our own handler: forwards uncaught / 5xx errors to Sentry,
// then falls through to errorHandler, which still shapes the client response. Only wired
// when SENTRY_DSN is set — see instrument.js — so the default path is byte-for-byte
// unchanged.
if (env.SENTRY_DSN) Sentry.setupExpressErrorHandler(app);

app.use(errorHandler);

export { app };
