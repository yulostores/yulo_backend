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

export default router;
