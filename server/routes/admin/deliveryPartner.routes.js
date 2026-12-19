import { Router } from 'express';
import { uploadDocuments } from '../../middleware/uploadDocuments.js';
import {
  list,
  getOne,
  create,
  update,
  remove,
  getOrders,
  getPayouts,
  adjustPayout,
  markPayoutsPaid,
  payoutSummary,
  verify,
  verifyDocument,
  listFleetChangeRequests,
  resolveFleetChangeRequest,
  sendRiderMessage,
  getRiderInbox,
  getCrewLeaderboard,
  documentReviewQueue,
  documentReviewSummary,
  recordSecurityFee,
  waiveSecurityFee,
  undoSecurityFeeWaiver,
  setDocumentRequirements,
} from '../../controllers/admin/deliveryPartner.controller.js';
import * as trainingVideos from '../../controllers/admin/trainingVideo.controller.js';

const router = Router();

const partnerDocumentFields = [
  { name: 'aadharCard', maxCount: 1 },
  { name: 'drivingLicense', maxCount: 1 },
  { name: 'vehicleRc', maxCount: 1 },
  { name: 'insuranceDocument', maxCount: 1 },
  { name: 'profilePhoto', maxCount: 1 },
];

router.get('/', list);
router.post('/', uploadDocuments(partnerDocumentFields), create);
router.get('/payouts/summary', payoutSummary);
// The rider app's training videos (YouTube links). Literal paths, so before '/:id' below.
router.get('/training-videos', trainingVideos.list);
router.post('/training-videos', trainingVideos.create);
router.put('/training-videos/order', trainingVideos.reorder);
router.patch('/training-videos/:videoId', trainingVideos.update);
router.delete('/training-videos/:videoId', trainingVideos.remove);
router.post('/payouts/mark-paid', markPayoutsPaid);
// Literal segments registered before '/:id' below — otherwise Express's param route would
// greedily match 'fleet-change-requests' as an :id first, same reasoning as payouts/summary above.
router.get('/fleet-change-requests', listFleetChangeRequests);
router.patch('/fleet-change-requests/:requestId', resolveFleetChangeRequest);
router.post('/notifications', sendRiderMessage);
router.get('/crew/leaderboard', getCrewLeaderboard);
router.get('/document-review', documentReviewQueue);
router.get('/document-review/summary', documentReviewSummary);
router.get('/:id', getOne);
router.patch('/:id', update);
router.delete('/:id', remove);
router.patch('/:id/verify', verify);
router.patch('/:id/documents/:docType/verify', verifyDocument);
router.patch('/:id/document-requirements', setDocumentRequirements);
router.post('/:id/security-fee', recordSecurityFee);
router.post('/:id/security-fee/waiver', waiveSecurityFee);
router.delete('/:id/security-fee/waiver', undoSecurityFeeWaiver);
router.get('/:id/orders', getOrders);
router.get('/:id/payouts', getPayouts);
router.get('/:id/notifications', getRiderInbox);
router.patch('/:id/payouts/:payoutId', adjustPayout);

export default router;
