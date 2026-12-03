import User from '../models/User.js';
import AdminRole from '../models/AdminRole.js';
import { isDownloadPath, sectionsAllow } from '../config/adminSections.js';
import { ApiError } from '../utils/ApiError.js';

// Behind authenticate on /api/admin/*. The super admin ('admin') passes everywhere. A team
// account ('admin_member') passes only for the pages its role grants (config/adminSections.js);
// `/me` (who am I, what may I see) is open to it. Read on every request, so a role edit or a
// deactivation takes effect at once. Sets req.adminSections (null for the super admin = all).

const OPEN_TO_MEMBERS = new Set(['/me']);

export const loadMemberSections = async (userId) => {
  const member = await User.findById(userId).select('adminRoleId').lean();
  const role = member?.adminRoleId ? await AdminRole.findById(member.adminRoleId).select('sections').lean() : null;
  return role?.sections ?? [];
};

export const adminSectionGuard = async (req, _res, next) => {
  try {
    if (req.user?.role === 'admin') {
      req.adminSections = null;
      return next();
    }
    if (req.user?.role !== 'admin_member') throw new ApiError(403, 'FORBIDDEN', 'Insufficient role');
    // Downloads (exports, reports, PDFs) are for the super admin only, whatever the role grants.
    if (isDownloadPath(req.path)) {
      throw new ApiError(403, 'NO_DOWNLOAD', 'Only the super admin can download data.');
    }
    req.adminSections = await loadMemberSections(req.user._id);
    if (OPEN_TO_MEMBERS.has(req.path) || sectionsAllow(req.adminSections, req.method, req.path)) return next();
    throw new ApiError(403, 'NO_ACCESS', "Your role doesn't include this page. Ask the super admin for access.");
  } catch (err) {
    next(err);
  }
};
