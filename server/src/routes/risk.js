import { Router } from "express";
import { z } from "zod";
import { Batch } from "../models/Batch.js";
import { requireAuth, requireMembership, requirePermission } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { calculateRisk, riskQueryCutoff } from "../services/risk.js";

const router = Router();
const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, "Invalid ID");
const bucketSchema = z.enum(["expired", "0-30", "31-60", "61-90"]);

function assertShopId(req, _res, next) {
  try {
    objectIdSchema.parse(req.params.shopId);
    next();
  } catch (error) {
    next(error);
  }
}

const reportAccess = [
  requireAuth,
  assertShopId,
  requireMembership,
  requirePermission("canViewReports")
];

async function loadRisk(shopId, now, warningDays) {
  const batches = await Batch.find({
    shopId,
    quantity: { $gt: 0 },
    expiryDate: { $lt: riskQueryCutoff(now) }
  })
    .populate("medicineId", "name strength unit isArchived")
    .lean();

  return calculateRisk(batches, now, warningDays);
}

router.get(
  "/shops/:shopId/dashboard/risk",
  ...reportAccess,
  asyncHandler(async (req, res) => {
    const now = new Date();
    const warningDays = req.shop.settings?.expiryWarningDays ?? 60;
    const { dashboard } = await loadRisk(req.shop.id, now, warningDays);
    return res.json(dashboard);
  })
);

router.get(
  "/shops/:shopId/alerts",
  ...reportAccess,
  asyncHandler(async (req, res) => {
    const querySchema = z.object({
      bucket: bucketSchema.optional(),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).strict();
    const query = querySchema.parse(req.query);
    const now = new Date();
    const warningDays = req.shop.settings?.expiryWarningDays ?? 60;
    const { alerts } = await loadRisk(req.shop.id, now, warningDays);
    const filteredAlerts = query.bucket
      ? alerts.filter((alert) => alert.bucket === query.bucket)
      : alerts;
    const start = (query.page - 1) * query.limit;
    const pageAlerts = filteredAlerts.slice(start, start + query.limit);

    return res.json({
      alerts: pageAlerts,
      pagination: {
        page: query.page,
        limit: query.limit,
        total: filteredAlerts.length,
        pages: Math.ceil(filteredAlerts.length / query.limit)
      }
    });
  })
);

export default router;
