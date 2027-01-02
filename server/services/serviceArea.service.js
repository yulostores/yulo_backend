import mongoose from 'mongoose';
import { getResolution, isValidCell, latLngToCell } from 'h3-js';
import ServiceArea from '../models/ServiceArea.js';
import { ApiError } from '../utils/ApiError.js';
import { resolveDeliveryDistance } from './charges.service.js';

// Hexagons about 400 m across. Saved areas only match pins at this resolution, so changing it
// means converting every saved area.
export const SERVICE_AREA_RESOLUTION = 9;

/**
 * Is this [lng, lat] pin somewhere Yulo delivers? `comingSoonArea` is the name of the announced
 * area the pin falls in, if it isn't served yet.
 *
 * Until an admin puts the first area live, every pin is served and only the delivery radius
 * (config/delivery.config.js) applies — otherwise deploying this would stop all orders.
 */
export const checkServiceArea = async ([lng, lat]) => {
  const cell = latLngToCell(lat, lng, SERVICE_AREA_RESOLUTION);
  const [areas, anyLive] = await Promise.all([
    ServiceArea.find({ cells: cell, status: { $in: ['live', 'coming_soon'] } }).select('name status').lean(),
    ServiceArea.exists({ status: 'live' }),
  ]);
  if (!anyLive || areas.some((a) => a.status === 'live')) return { served: true, comingSoonArea: null };
  return { served: false, comingSoonArea: areas[0]?.name ?? null };
};

/** resolveDeliveryDistance plus the service area: what a cart or an order must pass. */
export const resolveDelivery = async (restaurant, dropCoordinates) => {
  const resolved = resolveDeliveryDistance(restaurant, dropCoordinates);
  if (resolved.issue || (await checkServiceArea(dropCoordinates)).served) return resolved;
  return { ...resolved, issue: 'OUT_OF_SERVICE_AREA' };
};

const adminView = ({ _id, name, status, cells, createdAt, updatedAt }) => ({ _id, name, status, cells, createdAt, updatedAt });

const notFound = () => new ApiError(404, 'NOT_FOUND', 'Service area not found');

const assertId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid service area id');
};

const cleanCells = (cells) => {
  if (!cells.every((c) => isValidCell(c) && getResolution(c) === SERVICE_AREA_RESOLUTION)) {
    throw new ApiError(400, 'INVALID_CELLS', `Every cell must be an H3 cell at resolution ${SERVICE_AREA_RESOLUTION}`);
  }
  return [...new Set(cells)];
};

// An empty live area would turn the rule on while covering nobody, refusing every order.
const assertPublishable = ({ status, cells }) => {
  if (status !== 'draft' && !cells.length) {
    throw new ApiError(400, 'AREA_EMPTY', 'Select at least one hexagon before publishing this area');
  }
};

export const listAreas = async () => (await ServiceArea.find().sort({ createdAt: 1 }).lean()).map(adminView);

export const addArea = async ({ name, status = 'draft', cells = [], adminId }) => {
  const area = { name, status, cells: cleanCells(cells) };
  assertPublishable(area);
  return adminView(await ServiceArea.create({ ...area, createdBy: adminId }));
};

export const updateArea = async (id, changes) => {
  assertId(id);
  const area = await ServiceArea.findById(id);
  if (!area) throw notFound();
  area.set(changes.cells ? { ...changes, cells: cleanCells(changes.cells) } : changes);
  assertPublishable(area);
  await area.save();
  return adminView(area);
};

export const removeArea = async (id) => {
  assertId(id);
  const area = await ServiceArea.findByIdAndDelete(id).lean();
  if (!area) throw notFound();
  return adminView(area);
};
