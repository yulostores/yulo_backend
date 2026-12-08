import { Router } from 'express';
import {
  clearPushToken,
  registerPushToken,
  updateNotificationPreferences,
} from '../../controllers/partner/profile.controller.js';
import { getInbox, getUnreadCount, postMarkRead } from '../../controllers/partner/inbox.controller.js';
import { authenticatePartner } from '../../middleware/authenticatePartner.js';

const router = Router();

router.use(authenticatePartner);

// The inbox (models/PartnerNotification.js).
router.get('/', getInbox);
router.get('/unread-count', getUnreadCount);
router.post('/read', postMarkRead);
// Push preferences (Notification settings screen).
router.patch('/', updateNotificationPreferences);
router.put('/push-token', registerPushToken);
router.delete('/push-token', clearPushToken);

export default router;
