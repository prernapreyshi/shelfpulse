import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { Batch } from "../models/Batch.js";
import { Medicine } from "../models/Medicine.js";
import { StockMovement } from "../models/StockMovement.js";
import { Supplier } from "../models/Supplier.js";
import { requireAuth, requireMembership, requireOwner, requirePermission } from "../middleware/auth.js";
import { AppError } from "../utils/errors.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const router = Router();
const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, "Invalid ID");
const shopAccess = [requireAuth, assertShopId, requireMembership];
const ownerAccess = [...shopAccess, requireOwner];
const returnPolicySchema = z.enum(["DAYS_BEFORE_EXPIRY", "DAYS_AFTER_RECEIPT"]);
const supplierFields = {
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(40),
  returnPolicyType: returnPolicySchema,
  returnPolicyDays: z.number().int().nonnegative()
};
const supplierCreateSchema = z.object(supplierFields).strict();
const supplierUpdateSchema = z.object({
  name: supplierFields.name.optional(),
  phone: supplierFields.phone.optional(),
  returnPolicyType: returnPolicySchema.optional(),
  returnPolicyDays: supplierFields.returnPolicyDays.optional()
}).strict().refine((value) => Object.keys(value).length > 0, "Provide at least one field");

const medicineFields = {
  name: z.string().trim().min(1).max(120),
  strength: z.string().trim().min(1).max(80),
  unit: z.string().trim().min(1).max(40),
  reorderLevel: z.number().int().nonnegative(),
  defaultSupplierId: objectIdSchema.nullable().optional()
};
const medicineCreateSchema = z.object(medicineFields).strict();
const medicineUpdateSchema = z.object({
  name: medicineFields.name.optional(),
  strength: medicineFields.strength.optional(),
  unit: medicineFields.unit.optional(),
  reorderLevel: z.number().int().nonnegative().optional(),
  defaultSupplierId: objectIdSchema.nullable().optional()
}).strict().refine((value) => Object.keys(value).length > 0, "Provide at least one field");

const dateSchema = z.union([
  z.string().date(),
  z.string().datetime({ offset: true })
])
  .transform((value) => new Date(value));

const purchaseSchema = z.object({
  medicineId: objectIdSchema,
  supplierId: objectIdSchema,
  batchNo: z.string().trim().min(1).max(80),
  expiryDate: dateSchema,
  receivedDate: dateSchema,
  quantity: z.number().int().positive(),
  purchasePrice: z.number().finite().nonnegative(),
  mrp: z.number().finite().nonnegative()
}).strict();

const movementTypeSchema = z.enum(["PURCHASE"]);

function assertShopId(req, _res, next) {
  try {
    objectIdSchema.parse(req.params.shopId);
    next();
  } catch (error) {
    next(error);
  }
}

function assertRouteId(value) {
  objectIdSchema.parse(value);
}

function addCalendarDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function calculateReturnDeadline(supplier, expiryDate, receivedDate) {
  // Store the deadline now, so a later supplier policy edit cannot change receipt history.
  if (supplier.returnPolicyType === "DAYS_BEFORE_EXPIRY") {
    return addCalendarDays(expiryDate, -supplier.returnPolicyDays);
  }
  return addCalendarDays(receivedDate, supplier.returnPolicyDays);
}

async function ensureDefaultSupplier(shopId, supplierId) {
  if (supplierId == null) {
    return null;
  }

  const supplier = await Supplier.findOne({
    _id: supplierId,
    shopId,
    isArchived: false
  });
  if (!supplier) {
    throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found in this shop");
  }
  return supplier;
}

async function currentStockByMedicine(shopId) {
  const totals = await Batch.aggregate([
    { $match: { shopId: new mongoose.Types.ObjectId(shopId) } },
    { $group: { _id: "$medicineId", quantity: { $sum: "$quantity" } } }
  ]);
  return new Map(totals.map((entry) => [entry._id.toString(), entry.quantity]));
}

function medicineResponse(medicine, currentStock) {
  return {
    id: medicine.id,
    shopId: medicine.shopId,
    name: medicine.name,
    strength: medicine.strength,
    unit: medicine.unit,
    reorderLevel: medicine.reorderLevel,
    defaultSupplierId: medicine.defaultSupplierId,
    isArchived: medicine.isArchived,
    currentStock
  };
}

router.post("/shops/:shopId/suppliers", ...ownerAccess, asyncHandler(async (req, res) => {
  const input = supplierCreateSchema.parse(req.body);
  const supplier = await Supplier.create({ ...input, shopId: req.shop.id });
  return res.status(201).json({ supplier });
}));

router.get("/shops/:shopId/suppliers", ...shopAccess, asyncHandler(async (req, res) => {
  const suppliers = await Supplier.find({ shopId: req.shop.id, isArchived: false }).sort({ name: 1 });
  return res.json({ suppliers });
}));

router.get("/shops/:shopId/suppliers/:supplierId", ...shopAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.supplierId);
  const supplier = await Supplier.findOne({
    _id: req.params.supplierId,
    shopId: req.shop.id,
    isArchived: false
  });
  if (!supplier) {
    throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found");
  }
  return res.json({ supplier });
}));

router.patch("/shops/:shopId/suppliers/:supplierId", ...ownerAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.supplierId);
  const input = supplierUpdateSchema.parse(req.body);
  const supplier = await Supplier.findOneAndUpdate(
    { _id: req.params.supplierId, shopId: req.shop.id, isArchived: false },
    { $set: input },
    { new: true, runValidators: true }
  );
  if (!supplier) {
    throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found");
  }
  return res.json({ supplier });
}));

router.delete("/shops/:shopId/suppliers/:supplierId", ...ownerAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.supplierId);
  const supplier = await Supplier.findOne({
    _id: req.params.supplierId,
    shopId: req.shop.id,
    isArchived: false
  });
  if (!supplier) {
    throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found");
  }

  const [batchReference, medicineReference] = await Promise.all([
    Batch.exists({ shopId: req.shop.id, supplierId: supplier.id }),
    Medicine.exists({ shopId: req.shop.id, defaultSupplierId: supplier.id })
  ]);
  if (batchReference || medicineReference) {
    supplier.isArchived = true;
    await supplier.save();
    return res.json({ message: "Supplier archived", archived: true });
  }

  await supplier.deleteOne();
  return res.json({ message: "Supplier deleted", archived: false });
}));

router.post("/shops/:shopId/medicines", ...ownerAccess, asyncHandler(async (req, res) => {
  const input = medicineCreateSchema.parse(req.body);
  await ensureDefaultSupplier(req.shop.id, input.defaultSupplierId);
  const medicine = await Medicine.create({ ...input, shopId: req.shop.id });
  return res.status(201).json({ medicine: medicineResponse(medicine, 0) });
}));

router.get("/shops/:shopId/medicines", ...shopAccess, asyncHandler(async (req, res) => {
  const [medicines, stockTotals] = await Promise.all([
    Medicine.find({ shopId: req.shop.id, isArchived: false }).sort({ name: 1 }),
    currentStockByMedicine(req.shop.id)
  ]);
  return res.json({
    medicines: medicines.map((medicine) =>
      medicineResponse(medicine, stockTotals.get(medicine.id) ?? 0)
    )
  });
}));

router.get("/shops/:shopId/medicines/:medicineId", ...shopAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.medicineId);
  const medicine = await Medicine.findOne({
    _id: req.params.medicineId,
    shopId: req.shop.id,
    isArchived: false
  });
  if (!medicine) {
    throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found");
  }
  const totals = await currentStockByMedicine(req.shop.id);
  return res.json({ medicine: medicineResponse(medicine, totals.get(medicine.id) ?? 0) });
}));

router.patch("/shops/:shopId/medicines/:medicineId", ...ownerAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.medicineId);
  const input = medicineUpdateSchema.parse(req.body);
  if (Object.hasOwn(input, "defaultSupplierId")) {
    await ensureDefaultSupplier(req.shop.id, input.defaultSupplierId);
  }

  const medicine = await Medicine.findOneAndUpdate(
    { _id: req.params.medicineId, shopId: req.shop.id, isArchived: false },
    { $set: input },
    { new: true, runValidators: true }
  );
  if (!medicine) {
    throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found");
  }
  const totals = await currentStockByMedicine(req.shop.id);
  return res.json({ medicine: medicineResponse(medicine, totals.get(medicine.id) ?? 0) });
}));

router.delete("/shops/:shopId/medicines/:medicineId", ...ownerAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.medicineId);
  const medicine = await Medicine.findOne({
    _id: req.params.medicineId,
    shopId: req.shop.id,
    isArchived: false
  });
  if (!medicine) {
    throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found");
  }

  const [batchReference, movementReference] = await Promise.all([
    Batch.exists({ shopId: req.shop.id, medicineId: medicine.id }),
    StockMovement.exists({ shopId: req.shop.id, medicineId: medicine.id })
  ]);
  if (batchReference || movementReference) {
    medicine.isArchived = true;
    await medicine.save();
    return res.json({ message: "Medicine archived", archived: true });
  }

  await medicine.deleteOne();
  return res.json({ message: "Medicine deleted", archived: false });
}));

router.post(
  "/shops/:shopId/purchases",
  ...shopAccess,
  requirePermission("canReceiveStock"),
  asyncHandler(async (req, res) => {
    const input = purchaseSchema.parse(req.body);
    if (input.expiryDate <= input.receivedDate) {
      throw new AppError(400, "INVALID_EXPIRY_DATE", "Expiry date must be after the received date");
    }

    const [medicine, supplier] = await Promise.all([
      Medicine.findOne({
        _id: input.medicineId,
        shopId: req.shop.id,
        isArchived: false
      }),
      Supplier.findOne({
        _id: input.supplierId,
        shopId: req.shop.id,
        isArchived: false
      })
    ]);
    if (!medicine) {
      throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found in this shop");
    }
    if (!supplier) {
      throw new AppError(404, "SUPPLIER_NOT_FOUND", "Supplier not found in this shop");
    }

    const batch = {
      shopId: req.shop.id,
      medicineId: medicine.id,
      batchNo: input.batchNo,
      expiryDate: input.expiryDate,
      receivedDate: input.receivedDate,
      quantity: input.quantity,
      purchasePrice: input.purchasePrice,
      mrp: input.mrp,
      supplierId: supplier.id,
      returnDeadline: calculateReturnDeadline(supplier, input.expiryDate, input.receivedDate)
    };

    const session = await mongoose.startSession();
    let createdBatch;
    let createdMovement;
    try {
      // Both records share one transaction: a purchase can never leave stock without its ledger row.
      await session.withTransaction(async () => {
        [createdBatch] = await Batch.create([batch], { session });
        [createdMovement] = await StockMovement.create([{
          shopId: req.shop.id,
          medicineId: medicine.id,
          batchId: createdBatch.id,
          type: "PURCHASE",
          quantity: input.quantity,
          userId: req.authUserId,
          reason: `Received batch ${input.batchNo}`
        }], { session });
      });
    } finally {
      await session.endSession();
    }

    return res.status(201).json({ batch: createdBatch, movement: createdMovement });
  })
);

router.get("/shops/:shopId/batches", ...shopAccess, asyncHandler(async (req, res) => {
  const querySchema = z.object({
    medicineId: objectIdSchema.optional()
  }).strict();
  const query = querySchema.parse(req.query);
  const filter = { shopId: req.shop.id };
  if (query.medicineId) {
    const medicine = await Medicine.exists({
      _id: query.medicineId,
      shopId: req.shop.id
    });
    if (!medicine) {
      throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found in this shop");
    }
    filter.medicineId = query.medicineId;
  }
  const batches = await Batch.find(filter).sort({ receivedDate: -1, _id: -1 });
  return res.json({ batches });
}));

router.get("/shops/:shopId/batches/:batchId", ...shopAccess, asyncHandler(async (req, res) => {
  assertRouteId(req.params.batchId);
  const batch = await Batch.findOne({ _id: req.params.batchId, shopId: req.shop.id });
  if (!batch) {
    throw new AppError(404, "BATCH_NOT_FOUND", "Batch not found");
  }
  return res.json({ batch });
}));

router.get("/shops/:shopId/movements", ...shopAccess, requirePermission("canViewReports"), asyncHandler(async (req, res) => {
  const querySchema = z.object({
    medicineId: objectIdSchema.optional(),
    type: movementTypeSchema.optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50)
  }).strict();
  const query = querySchema.parse(req.query);
  const filter = { shopId: req.shop.id };

  if (query.medicineId) {
    const medicine = await Medicine.exists({ _id: query.medicineId, shopId: req.shop.id });
    if (!medicine) {
      throw new AppError(404, "MEDICINE_NOT_FOUND", "Medicine not found in this shop");
    }
    filter.medicineId = query.medicineId;
  }
  if (query.type) {
    filter.type = query.type;
  }

  const [movements, total] = await Promise.all([
    StockMovement.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    StockMovement.countDocuments(filter)
  ]);
  return res.json({
    movements,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.ceil(total / query.limit)
    }
  });
}));

export default router;
