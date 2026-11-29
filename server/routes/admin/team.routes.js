import { Router } from 'express';
import * as team from '../../controllers/admin/team.controller.js';
import { authorizeRole } from '../../middleware/authorizeRole.js';

// Super admin only — team roles and accounts (services/adminTeam.service.js).
const router = Router();
router.use(authorizeRole('admin'));

router.get('/sections', team.sectionsList);
router.get('/roles', team.listRoles);
router.post('/roles', team.createRole);
router.patch('/roles/:id', team.updateRole);
router.delete('/roles/:id', team.deleteRole);
router.get('/members', team.listMembers);
router.post('/members', team.createMember);
router.patch('/members/:id', team.updateMember);
router.delete('/members/:id', team.deleteMember);

export default router;
