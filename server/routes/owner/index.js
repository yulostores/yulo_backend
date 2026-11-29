import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';
import { authorizeRestaurant } from '../../middleware/authorizeRestaurant.js';
import { requireRestaurantApproved } from '../../middleware/requireRestaurantApproved.js';
import { createRestaurant, listMyRestaurants } from '../../controllers/owner/restaurant.controller.js';
import { getSettingsRequirements } from '../../controllers/owner/settings.controller.js';
import { geocode } from '../../controllers/owner/geocode.controller.js';
import rateLimit from 'express-rate-limit';
import ownerAuthRoutes from './auth.routes.js';
import dashboardRoutes from './dashboard.routes.js';
import restaurantRoutes from './restaurant.routes.js';
import settingsRoutes from './settings.routes.js';
import { getLedger } from '../../controllers/owner/ledger.controller.js';
import { getPayoutAccount, savePayoutAccount } from '../../controllers/owner/payoutAccount.controller.js';
import * as ownerSettlements from '../../controllers/owner/settlement.controller.js';
import * as ownerPdfs from '../../controllers/owner/pdf.controller.js';
import * as ownerInvoices from '../../controllers/owner/invoice.controller.js';
import documentRoutes from './document.routes.js';
import categoryRoutes from './category.routes.js';
import menuItemRoutes from './menuItem.routes.js';
import tableRoutes from './table.routes.js';
import orderRoutes from './order.routes.js';
import billRoutes from './bill.routes.js';
import discountRoutes from './discount.routes.js';
import loyaltyRoutes from './loyalty.routes.js';
import liveMonitorRoutes from './liveMonitor.routes.js';
import liveRoutes from './live.routes.js';
import staffRoutes from './staff.routes.js';
import requestRoutes from './request.routes.js';
import paymentIssueRoutes from './paymentIssue.routes.js';
import paymentsRoutes from './payments.routes.js';

const ownerRouter = Router();

// Owner signup/login — no auth required, kept separate from /api/auth/* so the owner
// portal has its own entry point (mirrors /api/staff/auth and /api/partner/auth).
ownerRouter.use('/auth', ownerAuthRoutes);

ownerRouter.use(authenticate, authorizeRole('restaurant_owner'));

// Top-level restaurant management (must come before /:restaurantId to avoid route conflict)
// Unrestricted by approval status — creating a restaurant IS the application that admin
// then reviews (see Restaurant.approvalStatus / PATCH /api/admin/stores/:id/approve).
ownerRouter.get('/restaurants', listMyRestaurants);
ownerRouter.post('/restaurants', createRestaurant);

// The store-settings field contract — which details are mandatory, what each has to look
// like, what the dropdowns offer. Not restaurant-scoped: the portal needs it to render the
// "Add Your Restaurant" step, which is what runs when the owner has no restaurant yet.
ownerRouter.get('/settings-requirements', getSettingsRequirements);

// Address → map point for the registration map. The free geocoder behind it allows about one
// lookup a second, so each owner gets a small budget.
const geocodeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  // Mounted after authenticate, so every caller is a signed-in owner.
  keyGenerator: (req) => String(req.user._id),
  message: { status: 'error', code: 'RATE_LIMITED', message: 'Too many address lookups — wait a minute' },
  standardHeaders: true,
  legacyHeaders: false,
});
ownerRouter.get('/geocode', geocodeLimiter, geocode);

// Scoped per-restaurant sub-router — mergeParams exposes :restaurantId to children
const restaurantScopedRouter = Router({ mergeParams: true });
restaurantScopedRouter.use(authorizeRestaurant);
// Running the restaurant is locked until an admin approves it. Only the two things an
// owner needs in order to *get* approved stay open: their store profile and its settings,
// which are how an application is submitted and how a rejected one is corrected.
//
// Everything below used to be locked in the client alone (ApprovalGate, see the restaurant
// portal's lib/approval.js) while the API answered 200 to the same calls — so the lock held
// for anyone using the app and not at all for anyone holding the owner's token directly.
restaurantScopedRouter.use('/restaurant', restaurantRoutes);
restaurantScopedRouter.use('/settings', settingsRoutes);
// Compliance documents belong to the same open set: uploading them is how a pending
// restaurant gets approved, and how a rejected one answers what admin asked for.
restaurantScopedRouter.use('/documents', documentRoutes);
// Where settlements are paid. Open before approval, like documents: adding it is part of
// getting a restaurant ready to be paid.
restaurantScopedRouter.get('/payout-account', getPayoutAccount);
restaurantScopedRouter.put('/payout-account', savePayoutAccount);
// Tax invoices for what the restaurant bought from Yulo — open before approval too (a QR stand
// can be bought while the restaurant is being reviewed).
restaurantScopedRouter.get('/invoices', ownerInvoices.list);
restaurantScopedRouter.get('/invoices/:invoiceId', ownerInvoices.detail);
restaurantScopedRouter.get('/invoices/:invoiceId/pdf', ownerInvoices.pdf);

restaurantScopedRouter.use(requireRestaurantApproved);

restaurantScopedRouter.use('/dashboard', dashboardRoutes);
restaurantScopedRouter.use('/categories', categoryRoutes);
restaurantScopedRouter.use('/menu-items', menuItemRoutes);
restaurantScopedRouter.use('/tables', tableRoutes);
restaurantScopedRouter.use('/orders', orderRoutes);
restaurantScopedRouter.use('/bills', billRoutes);
restaurantScopedRouter.use('/discounts', discountRoutes);
restaurantScopedRouter.use('/loyalty', loyaltyRoutes);
restaurantScopedRouter.use('/live-monitor', liveMonitorRoutes);
// Live customer activity + personal offers (404 unless the feature is on for this restaurant).
restaurantScopedRouter.use('/live', liveRoutes);
restaurantScopedRouter.use('/staff', staffRoutes);
restaurantScopedRouter.use('/requests', requestRoutes);
// The restaurant's account with Yulo (credits/debits that settle weekly) — read-only.
// The restaurant's money (ledger, settlements, statements) is never cached by a browser or proxy.
const noStore = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
restaurantScopedRouter.get('/ledger', noStore, getLedger);
// Its weekly settlements (what it was paid, row by row) — read-only.
restaurantScopedRouter.get('/settlements', noStore, ownerSettlements.list);
restaurantScopedRouter.get('/settlements/:settlementId', noStore, ownerSettlements.detail);
restaurantScopedRouter.get('/settlements/:settlementId/export', noStore, ownerSettlements.exportOne);
restaurantScopedRouter.get('/settlements/:settlementId/pdf', noStore, ownerPdfs.statementPdf);
// Payment issues the restaurant reports about a payout, an order or a bill (B12 task 5).
restaurantScopedRouter.use('/payment-issues', paymentIssueRoutes);
// The Payments & Payouts screens: overview, payout history, statements, order payment detail (B12 task 6).
restaurantScopedRouter.use('/payments', paymentsRoutes);

ownerRouter.use('/:restaurantId', restaurantScopedRouter);

export default ownerRouter;
