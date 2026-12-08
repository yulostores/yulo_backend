import { Router } from 'express';
import {
  deleteFriend,
  deleteRequest,
  getCrew,
  getLeaderboard,
  patchSettings,
  postAccept,
  postCheer,
  postRequest,
  searchRider,
} from '../../controllers/partner/crew.controller.js';
import { authenticatePartner } from '../../middleware/authenticatePartner.js';

const router = Router();

router.use(authenticatePartner);

router.get('/', getCrew);
router.get('/search', searchRider);
router.get('/leaderboard', getLeaderboard);
router.patch('/settings', patchSettings);
router.post('/requests', postRequest);
router.post('/requests/:requestId/accept', postAccept);
router.delete('/requests/:requestId', deleteRequest);
router.delete('/friends/:partnerId', deleteFriend);
router.post('/friends/:partnerId/cheer', postCheer);

export default router;
