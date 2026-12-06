import { Router } from 'express';
import * as partners from '../../controllers/admin/partnerApplication.controller.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';

// Super admin — "Choose your business" applications (services/partnerApplication.service.js).
const router = Router();

router.get('/', partners.list);
router.get('/export.csv', partners.exportCsv);
router.get('/:id', partners.getOne);
router.patch('/:id/status', partners.setStatus);
router.post('/:id/notes', partners.addNote);
router.post('/:id/call', partners.markCalled);
router.patch('/:id/interest', partners.setInterest);
// Who referred the business — the super admin only (a team member must not credit themselves).
router.patch('/:id/reference', authorizeRole('admin'), partners.setReference);
router.delete('/:id', partners.remove);

export default router;
