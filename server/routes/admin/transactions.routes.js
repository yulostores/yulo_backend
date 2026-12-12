import { Router } from 'express';
import {
  list,
  summary,
  exportXlsx,
  overview,
  syncSettlements,
  entries,
  createEntry,
  voidEntry,
  unmatchedPayments,
  describeUnmatched,
  listBankAccounts,
  addBankAccount,
  editBankAccount,
  makePrimaryBankAccount,
} from '../../controllers/admin/transactions.controller.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';

const router = Router();

router.get('/', list);
router.get('/summary', summary);
router.get('/export.xlsx', exportXlsx);
// Inward / Outward / Cash in hand.
router.get('/overview', overview);
router.get('/entries', entries);
// Only the super admin types in money entries or pulls settlements (client, 11 Dec 2026).
router.post('/entries', authorizeRole('admin'), createEntry);
router.post('/entries/:id/void', authorizeRole('admin'), voidEntry);
router.post('/razorpay-settlements/sync', authorizeRole('admin'), syncSettlements);
// Razorpay payments that match no Yulo record (trial payments) — the super admin describes them.
router.get('/razorpay-payments', unmatchedPayments);
router.patch('/razorpay-payments/:paymentId', authorizeRole('admin'), describeUnmatched);
// Yulo's bank accounts; one is primary.
router.get('/bank-accounts', listBankAccounts);
router.post('/bank-accounts', authorizeRole('admin'), addBankAccount);
router.patch('/bank-accounts/:id', authorizeRole('admin'), editBankAccount);
router.post('/bank-accounts/:id/primary', authorizeRole('admin'), makePrimaryBankAccount);

export default router;
