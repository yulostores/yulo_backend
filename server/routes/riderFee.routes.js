import { Router } from 'express';
import { verifyFromPage } from '../controllers/partner/securityFee.controller.js';

// Public: public/rider-fee.html (opened in the rider's phone browser, no login) confirms the
// payment it just took. The Razorpay signature is what proves it — see services/riderFee.service.js.
const router = Router();

router.post('/verify', verifyFromPage);

export default router;
