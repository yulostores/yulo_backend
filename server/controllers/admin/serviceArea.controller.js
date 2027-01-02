import { z } from 'zod';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { logActivity } from '../../services/activityLog.service.js';
import * as serviceAreas from '../../services/serviceArea.service.js';

const fields = z
  .object({
    name: z.string().trim().min(1).max(80),
    status: z.enum(['draft', 'coming_soon', 'live']),
    // Enough for a 25 km circle; app.js raises the body limit for this route to fit it.
    cells: z.array(z.string().max(16)).max(20_000),
  })
  .strict();
const createSchema = fields.partial({ status: true, cells: true });
const updateSchema = fields.partial().refine((b) => Object.keys(b).length > 0, 'Nothing to change');

const parse = (schema, body) => {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid service area', result.error.flatten());
  return result.data;
};

const log = (req, action, area) =>
  logActivity({
    adminId: req.user._id,
    action,
    targetType: 'service_area',
    targetId: area._id,
    metadata: { name: area.name, status: area.status, cellCount: area.cells.length },
  });

export const list = asyncHandler(async (_req, res) => {
  sendSuccess(res, 200, 'Service areas', {
    resolution: serviceAreas.SERVICE_AREA_RESOLUTION,
    areas: await serviceAreas.listAreas(),
  });
});

export const create = asyncHandler(async (req, res) => {
  const area = await serviceAreas.addArea({ ...parse(createSchema, req.body), adminId: req.user._id });
  await log(req, 'SERVICE_AREA_ADDED', area);
  sendSuccess(res, 201, 'Service area added', { area });
});

export const update = asyncHandler(async (req, res) => {
  const area = await serviceAreas.updateArea(req.params.areaId, parse(updateSchema, req.body));
  await log(req, 'SERVICE_AREA_UPDATED', area);
  sendSuccess(res, 200, 'Service area updated', { area });
});

export const remove = asyncHandler(async (req, res) => {
  const area = await serviceAreas.removeArea(req.params.areaId);
  await log(req, 'SERVICE_AREA_REMOVED', area);
  sendSuccess(res, 200, 'Service area removed', { area });
});
