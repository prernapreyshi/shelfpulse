import { Router } from "express";
import { z } from "zod";
import { Batch } from "../models/Batch.js";
import { Medicine } from "../models/Medicine.js";
import { ReturnItem } from "../models/ReturnItem.js";
import { StockMovement } from "../models/StockMovement.js";
import { Supplier } from "../models/Supplier.js";
import { requireAuth, requireMembership, requirePermission } from "../middleware/auth.js";
import { AppError } from "../utils/errors.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { kolkataCalendarDate } from "../services/fefo.js";
import { canTransitionReturn } from "../services/returnTransitions.js";
import { RetryableTransactionError, withTransactionRetry } from "../services/transactionRetry.js";

const router = Router();
const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, "Invalid ID");
const statusSchema = z.enum([
  "FLAGGED",
  "RETURN_REQUESTED",
  "RETURNED",
  "CREDIT_RECEIVED",
  "CANCELLED"
]);
const noteSchema = z.string().trim().max(300).optional();
const createSchema = z.object({
  batchId: objectIdSchema,
  quantity: z.number().int().positive(),
  note: noteSchema
}).strict();
const creditAmountSchema = z.number().finite().nonnegative()
  .refine((value) => Number.isInteger(value * 100), "Credit amount must have at most 2 decimal places");
const statusUpdateSchema = z.object({
  status: statusSchema,
  creditAmount: creditAmountSchema.optional(),
  note: noteSchema
}).strict();
const openStatuses = ["FLAGGED", "RETURN_REQUESTED"];

function assertShopId(req, _res, next) {
  try {
    objectIdSchema.parse(req.params.shopId);
    next();
  } catch (error) {
    next(error);
  }
}

function assertReturnId(value) {
  objectIdSchema.parse(value);
}

function daysBetweenDates(fromDate, toDate) {
  const [fromYear, fromMonth, fromDay] = fromDate.split("-").map(Number);
  const [toYear, toMonth, toDay] = toDate.split("-").map(Number);
  return (Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay))
    / 86_400_000;
}

function daysLeftToDeadline(deadline, today) {
  return daysBetweenDates(today, kolkataCalendarDate(deadline));
}

function readAccess(req, res, next) {
  return requirePermission("canViewReports")(req, res, next);
}

function writeAccess(req, res, next) {
  return requirePermission("canReceiveStock")(req, res, next);
}

const shopAccess = [requireAuth, assertShopId, requireMembership];

async function formatReturnItems(items, today) {
  if (items.length === 0) {
    return [];
  }
  const ids = (values) => [...new Set(values.filter(Boolean).map((value) => value.toString()))];
  const [batches, medicines, suppliers] = await Promise.all([
    Batch.find({ _id: { $in: ids(items.map((item) => item.batchId)) }, shopId: items[0]?.shopId }).lean(),
    Medicine.find({ _id: { $in: ids(items.map((item) => item.medicineId)) }, shopId: items[0]?.shopId })
      .select("name strength").lean(),
    Supplier.find({ _id: { $in: ids(items.map((item) => item.supplierId)) }, shopId: items[0]?.shopId })
      .select("name").lean()
  ]);
  const batchById = new Map(batches.map((batch) => [batch._id.toString(), batch]));
  const medicineById = new Map(medicines.map((medicine) => [medicine._id.toString(), medicine]));
  const supplierById = new Map(suppliers.map((supplier) => [supplier._id.toString(), supplier]));

  return items.map((item) => ({
    ...item,
    batch: batchById.get(item.batchId.toString())
      ? {
          id: item.batchId.toString(),
          batchNo: batchById.get(item.batchId.toString()).batchNo,
          expiryDate: batchById.get(item.batchId.toString()).expiryDate
        }
      : null,
    medicine: medicineById.get(item.medicineId.toString())
      ? {
          id: item.medicineId.toString(),
          name: medicineById.get(item.medicineId.toString()).name,
          strength: medicineById.get(item.medicineId.toString()).strength
        }
      : null,
    supplier: supplierById.get(item.supplierId.toString())
      ? {
          id: item.supplierId.toString(),
          name: supplierById.get(item.supplierId.toString()).name
        }
      : null,
    daysLeftToDeadline: item.deadline ? daysLeftToDeadline(item.deadline, today) : null
  }));
}

async function applyReturnTransition({ shopId, returnId, userId, input }) {
  const item = await ReturnItem.findOne({ _id: returnId, shopId });
  if (!item) {
    throw new AppError(404, "RETURN_NOT_FOUND", "Return item not found");
  }
  if (!canTransitionReturn(item.status, input.status)) {
    throw new AppError(409, "INVALID_TRANSITION", `Cannot move a return from ${item.status} to ${input.status}`);
  }
  if (input.status === "CREDIT_RECEIVED" && input.creditAmount === undefined) {
    throw new AppError(400, "VALIDATION_ERROR", "Credit amount is required when receiving credit");
  }
  if (input.status !== "CREDIT_RECEIVED" && input.creditAmount !== undefined) {
    throw new AppError(400, "VALIDATION_ERROR", "Credit amount is only allowed when receiving credit");
  }

  if (input.status === "RETURNED") {
    // Stock, ledger, status, and history commit or abort together.
    return withTransactionRetry(async (session) => {
      const current = await ReturnItem.findOne({ _id: returnId, shopId }).session(session);
      if (!current) {
        throw new AppError(404, "RETURN_NOT_FOUND", "Return item not found");
      }
      if (!canTransitionReturn(current.status, input.status)) {
        throw new AppError(409, "INVALID_TRANSITION", `Cannot move a return from ${current.status} to ${input.status}`);
      }

      const updatedBatch = await Batch.findOneAndUpdate(
        {
          _id: current.batchId,
          shopId,
          quantity: { $gte: current.quantity }
        },
        { $inc: { quantity: -current.quantity } },
        { new: true, session }
      );
      if (!updatedBatch) {
        throw new AppError(409, "INSUFFICIENT_STOCK", "The batch no longer has enough stock to return");
      }

      const historyEntry = {
        from: current.status,
        to: input.status,
        userId,
        at: new Date(),
        note: input.note ?? ""
      };
      await StockMovement.create([{
        shopId,
        medicineId: current.medicineId,
        batchId: current.batchId,
        type: "RETURN",
        quantity: current.quantity,
        userId,
        reason: `Return ${current.id} sent to supplier`,
        returnItemId: current.id
      }], { session, ordered: true });

      // Matching the observed status lets only one concurrent transition win.
      const updatedItem = await ReturnItem.findOneAndUpdate(
        { _id: current.id, shopId, status: current.status },
        { $set: { status: input.status }, $push: { history: historyEntry } },
        { new: true, runValidators: true, session }
      );
      if (!updatedItem) {
        throw new RetryableTransactionError("Return status changed during the transition");
      }
      return updatedItem;
    }, () => new AppError(409, "RETURN_CONFLICT", "Return changed during the update; please retry"));
  }

  const historyEntry = {
    from: item.status,
    to: input.status,
    userId,
    at: new Date(),
    note: input.note ?? ""
  };
  const update = {
    $set: { status: input.status },
    $push: { history: historyEntry }
  };
  if (input.status === "CREDIT_RECEIVED") {
    update.$set.creditAmount = input.creditAmount;
  }
  const updatedItem = await ReturnItem.findOneAndUpdate(
    { _id: item.id, shopId, status: item.status },
    update,
    { new: true, runValidators: true }
  );
  if (!updatedItem) {
    throw new AppError(409, "RETURN_CONFLICT", "Return status changed during the update; please retry");
  }
  return updatedItem;
}

async function createReturnRecord({ shopId, userId, input }) {
  return withTransactionRetry(async (session) => {
    const batch = await Batch.findOne({ _id: input.batchId, shopId }).session(session);
    if (!batch) {
      throw new AppError(404, "BATCH_NOT_FOUND", "Batch not found in this shop");
    }
    if (!batch.returnDeadline) {
      throw new AppError(409, "NO_RETURN_DEADLINE", "This batch has no supplier return deadline");
    }
    const today = kolkataCalendarDate(new Date());
    if (kolkataCalendarDate(batch.returnDeadline) < today) {
      throw new AppError(409, "RETURN_WINDOW_CLOSED", "The supplier return deadline has passed");
    }

    const [medicine, supplier, openReturns] = await Promise.all([
      Medicine.exists({ _id: batch.medicineId, shopId }).session(session),
      Supplier.exists({ _id: batch.supplierId, shopId }).session(session),
      ReturnItem.find({
        shopId,
        batchId: batch.id,
        status: { $in: openStatuses }
      }).select("quantity").session(session).lean()
    ]);
    if (!medicine) {
      throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found in this shop");
    }
    if (!supplier) {
      throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found in this shop");
    }

    const reservedQuantity = openReturns.reduce((total, item) => total + item.quantity, 0);
    if (input.quantity > Math.max(0, batch.quantity - reservedQuantity)) {
      throw new AppError(409, "RETURN_QUANTITY_EXCEEDED", "Quantity exceeds the batch stock not already in an open return");
    }

    // The version-key write serializes reservations made concurrently for the same batch.
    const lockedBatch = await Batch.findOneAndUpdate(
      {
        _id: batch.id,
        shopId,
        quantity: { $gte: input.quantity + reservedQuantity }
      },
      { $inc: { __v: 1 } },
      { new: true, session }
    );
    if (!lockedBatch) {
      throw new RetryableTransactionError("Batch stock changed while the return was being created");
    }

    const [item] = await ReturnItem.create([{
      shopId,
      batchId: batch.id,
      medicineId: batch.medicineId,
      supplierId: batch.supplierId,
      quantity: input.quantity,
      status: "FLAGGED",
      deadline: batch.returnDeadline,
      unitCost: batch.purchasePrice,
      note: input.note ?? "",
      createdBy: userId
    }], { session });
    return item;
  }, () => new AppError(409, "RETURN_CONFLICT", "Batch stock changed during the return; please retry"));
}

router.post(
  "/shops/:shopId/returns",
  ...shopAccess,
  writeAccess,
  asyncHandler(async (req, res) => {
    const input = createSchema.parse(req.body);
    const item = await createReturnRecord({
      shopId: req.shop.id,
      userId: req.authUserId,
      input
    });
    return res.status(201).json({ returnItem: item });
  })
);

router.get(
  "/shops/:shopId/returns",
  ...shopAccess,
  readAccess,
  asyncHandler(async (req, res) => {
    const querySchema = z.object({
      status: statusSchema.optional(),
      supplierId: objectIdSchema.optional(),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).strict();
    const query = querySchema.parse(req.query);
    const filter = { shopId: req.shop.id };
    if (query.status) {
      filter.status = query.status;
    }
    if (query.supplierId) {
      const supplier = await Supplier.exists({ _id: query.supplierId, shopId: req.shop.id });
      if (!supplier) {
        throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found in this shop");
      }
      filter.supplierId = query.supplierId;
    }
    const [items, total] = await Promise.all([
      ReturnItem.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .lean(),
      ReturnItem.countDocuments(filter)
    ]);
    const today = kolkataCalendarDate(new Date());
    const returns = await formatReturnItems(items, today);
    return res.json({
      returns,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        pages: Math.ceil(total / query.limit)
      }
    });
  })
);

router.get(
  "/shops/:shopId/returns/:returnId",
  ...shopAccess,
  readAccess,
  asyncHandler(async (req, res) => {
    assertReturnId(req.params.returnId);
    const item = await ReturnItem.findOne({ _id: req.params.returnId, shopId: req.shop.id }).lean();
    if (!item) {
      throw new AppError(404, "RETURN_NOT_FOUND", "Return item not found");
    }
    const [formatted] = await formatReturnItems([item], kolkataCalendarDate(new Date()));
    return res.json({ returnItem: formatted });
  })
);

router.patch(
  "/shops/:shopId/returns/:returnId/status",
  ...shopAccess,
  writeAccess,
  asyncHandler(async (req, res) => {
    assertReturnId(req.params.returnId);
    const input = statusUpdateSchema.parse(req.body);
    const returnItem = await applyReturnTransition({
      shopId: req.shop.id,
      returnId: req.params.returnId,
      userId: req.authUserId,
      input
    });
    return res.json({ returnItem });
  })
);

export default router;
