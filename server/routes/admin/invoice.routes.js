import { Router } from 'express';
import * as c from '../../controllers/admin/invoice.controller.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';

// Mounted at /api/admin/invoices (routes/admin/index.js authenticates first).
const router = Router();
router.get('/', c.list);
router.post('/', c.create);
router.get('/meta', c.meta);
router.get('/buyers', c.buyers);
router.get('/buyers/:kind/:id', c.buyer);
// Yulo's GSTIN, the number prefix and the item tax rates: the super admin alone, never a team
// account (even one given the Invoices section).
router.put('/settings', authorizeRole('admin'), c.updateSettings);
router.post('/settings/apply-to-all', authorizeRole('admin'), c.applySupplierToAll);
router.get('/tax-report.xlsx', c.taxReport);
router.get('/:id', c.detail);
router.patch('/:id', c.update);
router.post('/:id/cancel', c.cancel);
router.get('/:id/pdf', c.pdf);
export default router;
