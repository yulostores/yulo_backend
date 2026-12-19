import { Router } from 'express';
import { getStatus, getVideos, patchProgress, postComplete, postVideoWatched } from '../../controllers/partner/training.controller.js';
import { authenticatePartner } from '../../middleware/authenticatePartner.js';

const router = Router();

router.use(authenticatePartner);

router.get('/videos', getVideos);
router.post('/videos/:videoId/watched', postVideoWatched);

// The old fixed curriculum, for app versions from before the videos.
router.get('/status', getStatus);
router.patch('/progress', patchProgress);
router.post('/:moduleId/complete', postComplete);

export default router;
