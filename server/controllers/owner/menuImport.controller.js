import multer from 'multer';
import Category from '../../models/Category.js';
import { buildTemplate, importMenu, previewMenu } from '../../services/menuImport.service.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

// The filled-in template: an .xlsx file, at most 2 MB (500 dishes of text is far smaller).
// .xlsx is a ZIP archive, so its first bytes are "PK\x03\x04" whatever the browser says.
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const sheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const okName = /\.xlsx$/i.test(file.originalname ?? '');
    if (okName || file.mimetype === XLSX_MIME) return cb(null, true);
    return cb(new ApiError(400, 'INVALID_FILE_TYPE', 'Upload the menu as an Excel .xlsx file'));
  },
}).single('file');

export const uploadSheet = (req, res, next) =>
  sheetUpload(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return next(new ApiError(400, 'FILE_TOO_LARGE', 'The file is larger than 2 MB'));
    if (err) return next(err);
    if (!req.file) return next(new ApiError(400, 'NO_FILE', 'Choose the filled-in Excel file to upload'));
    if (req.file.buffer.subarray(0, 4).toString('latin1') !== 'PK\x03\x04') {
      return next(new ApiError(400, 'INVALID_FILE_TYPE', "That file isn't an Excel .xlsx file. In Excel, use Save As → Excel Workbook (.xlsx)."));
    }
    return next();
  });

export const template = asyncHandler(async (req, res) => {
  const categories = await Category.find({ restaurantId: req.restaurant._id }).sort({ displayOrder: 1, name: 1 }).select('name').lean();
  const buffer = await buildTemplate({ categories: categories.map((c) => c.name), isPureVeg: Boolean(req.restaurant.isPureVeg) });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="yulo-menu-template.xlsx"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
});

// ?dryRun=true checks the sheet and returns the preview without saving anything.
export const importSheet = asyncHandler(async (req, res) => {
  if (req.query.dryRun === 'true' || req.query.dryRun === '1') {
    return sendSuccess(res, 200, 'Menu sheet checked', { report: await previewMenu(req.restaurant, req.file.buffer) });
  }
  const result = await importMenu(req.restaurant, req.file.buffer);
  return sendSuccess(res, 201, `${result.added} dish(es) added`, result);
});
