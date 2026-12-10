import { Router } from 'express';
import { getSecurityFee, startCheckout } from '../../controllers/partner/securityFee.controller.js';
import { authenticatePartner } from '../../middleware/authenticatePartner.js';

const router = Router();

router.use(authenticatePartner);

router.get('/', getSecurityFee);
router.post('/checkout', startCheckout);

export default router;
