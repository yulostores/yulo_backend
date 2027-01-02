import { Router } from 'express';
import { create, list, remove, update } from '../../controllers/admin/serviceArea.controller.js';

const router = Router();

router.get('/', list);
router.post('/', create);
router.patch('/:areaId', update);
router.delete('/:areaId', remove);

export default router;
