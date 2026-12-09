import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { Batch } from "../models/Batch.js";
import { Medicine } from "../models/Medicine.js";
import { StockMovement } from "../models/StockMovement.js";
import { requireAuth, requireMembership, requirePermission } from "../middleware/auth.js";
import { AppError } from "../utils/errors.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { planFefoSale } from "../services/fefo.js";

const router = Router();
const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, "Invalid ID");
const saleSchema = z.object({
  medicineId: objectIdSchema,
  quantity: z.number().int().positive(),
  note: z.string().trim().max(300).optional()
}).strict();
const maxTransactionAttempts = 3;
const saleQueues = new Map();

class ConditionalStockUpdateError extends Error {
  constructor() {
    super("A batch changed while the sale was being processed");
  }
}

function assertShopId(req, _res, next) {
  try {
    objectIdSchema.parse(req.params.shopId);
    next();
  } catch (error) {
    next(error);
  }
}

function isRetryableTransactionError(error) {
  return error instanceof ConditionalStockUpdateError
    || error.hasErrorLabel?.("TransientTransactionError")
    || error.code === 112
    || error.code === 251
    || error.message?.includes("WriteConflict");
}

function pauseBeforeRetry(attempt) {
  return new Promise((resolve) => setTimeout(resolve, attempt * 5));
}

async function serializeMedicineSale(key, saleOperation) {
  // Serialize same-process sales per medicine; database conditions still protect across processes.
  const previous = saleQueues.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  saleQueues.set(key, current);

  await previous;
  try {
    return await saleOperation();
  } finally {
    release();
    if (saleQueues.get(key) === current) {
      saleQueues.delete(key);
    }
  }
}

async function performSale({ shopId, userId, input, saleId }) {
  for (let attempt = 1; attempt <= maxTransactionAttempts; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      const medicine = await Medicine.findOne({
        _id: input.medicineId,
        shopId,
        isArchived: false
      }).session(session);
      if (!medicine) {
        throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found in this shop");
      }

      const batches = await Batch.find({
        shopId,
        medicineId: medicine.id,
        quantity: { $gt: 0 }
      }).session(session).lean();
      const allocations = planFefoSale(batches, input.quantity);
      if (!allocations) {
        throw new AppError(409, "INSUFFICIENT_STOCK", "Not enough unexpired stock for this sale");
      }

      for (const allocation of allocations) {
        // The quantity condition prevents two transactions from overselling the same batch.
        const updatedBatch = await Batch.findOneAndUpdate(
          {
            _id: allocation.batch._id,
            shopId,
            medicineId: medicine.id,
            quantity: { $gte: allocation.quantity }
          },
          { $inc: { quantity: -allocation.quantity } },
          { new: true, session }
        );
        if (!updatedBatch) {
          throw new ConditionalStockUpdateError();
        }
      }

      const reason = input.note ? `Sale ${saleId}: ${input.note}` : `Sale ${saleId}`;
      await StockMovement.create(
        allocations.map(({ batch, quantity }) => ({
          shopId,
          medicineId: medicine.id,
          batchId: batch._id,
          type: "SALE",
          quantity,
          userId,
          reason,
          saleId
        })),
        { session, ordered: true }
      );

      await session.commitTransaction();
      return allocations.map(({ batch, quantity }) => ({
        batchId: batch._id,
        batchNo: batch.batchNo,
        expiryDate: batch.expiryDate,
        quantity
      }));
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }
      if (isRetryableTransactionError(error) && attempt < maxTransactionAttempts) {
        // Retry only a few times; re-reading the batches creates a fresh transaction snapshot.
        await pauseBeforeRetry(attempt);
        continue;
      }
      if (isRetryableTransactionError(error)) {
        throw new AppError(409, "SALE_CONFLICT", "Stock changed during the sale; please retry");
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  throw new AppError(409, "SALE_CONFLICT", "Stock changed during the sale; please retry");
}

async function readCurrentStock(shopId, medicineId) {
  const result = await Batch.aggregate([
    { $match: { shopId: new mongoose.Types.ObjectId(shopId), medicineId: new mongoose.Types.ObjectId(medicineId) } },
    { $group: { _id: null, quantity: { $sum: "$quantity" } } }
  ]);
  return result[0]?.quantity ?? 0;
}

router.post(
  "/shops/:shopId/sales",
  requireAuth,
  assertShopId,
  requireMembership,
  requirePermission("canSell"),
  asyncHandler(async (req, res) => {
    const input = saleSchema.parse(req.body);
    const saleId = new mongoose.Types.ObjectId();
    const saleKey = `${req.shop.id}:${new mongoose.Types.ObjectId(input.medicineId).toString()}`;
    const batches = await serializeMedicineSale(saleKey, () =>
      performSale({
        shopId: req.shop.id,
        userId: req.authUserId,
        input,
        saleId
      })
    );
    const currentStock = await readCurrentStock(req.shop.id, input.medicineId);

    return res.status(201).json({
      saleId,
      quantitySold: input.quantity,
      batches,
      currentStock
    });
  })
);

export default router;
