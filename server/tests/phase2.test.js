import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { app } from "../src/app.js";
import { Batch } from "../src/models/Batch.js";
import { Membership } from "../src/models/Membership.js";
import { StockMovement } from "../src/models/StockMovement.js";
import { Supplier } from "../src/models/Supplier.js";

let replSet;
let ownerAgent;
let shopId;

async function register(agent, name, email) {
  await agent.post("/api/auth/register")
    .send({ name, email, password: "passphrase123" })
    .expect(201);
}

async function createShop(agent, name) {
  const response = await agent.post("/api/shops").send({ name }).expect(201);
  return response.body.shop;
}

async function createSupplier(agent = ownerAgent, shop = shopId, values = {}) {
  const response = await agent.post(`/api/shops/${shop}/suppliers`).send({
    name: "Fictional Medical Supply",
    phone: "9000000000",
    returnPolicyType: "DAYS_BEFORE_EXPIRY",
    returnPolicyDays: 20,
    ...values
  }).expect(201);
  return response.body.supplier;
}

async function createMedicine(agent = ownerAgent, shop = shopId, values = {}) {
  const response = await agent.post(`/api/shops/${shop}/medicines`).send({
    name: "Example Paracetamol",
    strength: "500 mg",
    unit: "strip",
    reorderLevel: 3,
    ...values
  }).expect(201);
  return response.body.medicine;
}

function receivePurchase({
  agent = ownerAgent,
  shop = shopId,
  medicineId,
  supplierId,
  batchNo = "BATCH-001",
  expiryDate = "2027-01-30",
  receivedDate = "2027-01-01",
  quantity = 4,
  purchasePrice = 12.5,
  mrp = 18
}) {
  return agent.post(`/api/shops/${shop}/purchases`).send({
    medicineId,
    supplierId,
    batchNo,
    expiryDate,
    receivedDate,
    quantity,
    purchasePrice,
    mrp
  });
}

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  ownerAgent = request.agent(app);
  await register(ownerAgent, "Owner", "phase2-owner@example.test");
  const shop = await createShop(ownerAgent, "Phase 2 Test Pharmacy");
  shopId = shop._id;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

describe("Phase 2 suppliers, medicines, batches, and movements", () => {
  it("validates supplier policies, positive purchase quantity, and expiry dates", async () => {
    await ownerAgent.post(`/api/shops/${shopId}/suppliers`)
      .send({
        name: "Invalid Supplier",
        phone: "9000000000",
        returnPolicyType: "SOMETHING_ELSE",
        returnPolicyDays: 2
      })
      .expect(400);

    const supplier = await createSupplier();
    const medicine = await createMedicine();
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      quantity: -1
    }).expect(400);
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      expiryDate: "2027-01-01",
      receivedDate: "2027-01-01"
    }).expect(400);
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      expiryDate: "2026-12-31",
      receivedDate: "2027-01-01"
    }).expect(400);
  });

  it("rejects foreign shop records for suppliers, medicines, batches, and movement filters", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine(ownerAgent, shopId, {
      defaultSupplierId: supplier._id
    });
    const purchase = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id
    }).expect(201);

    const secondOwner = request.agent(app);
    await register(secondOwner, "Second Owner", "phase2-other-owner@example.test");
    const secondShop = await createShop(secondOwner, "Other Test Pharmacy");
    const secondSupplier = await createSupplier(secondOwner, secondShop._id);
    const secondMedicine = await createMedicine(secondOwner, secondShop._id, {
      defaultSupplierId: secondSupplier._id
    });

    await secondOwner.get(`/api/shops/${secondShop._id}/suppliers/${supplier._id}`).expect(404);
    await secondOwner.get(`/api/shops/${secondShop._id}/medicines/${medicine.id}`).expect(404);
    await secondOwner.get(`/api/shops/${secondShop._id}/batches/${purchase.body.batch._id}`).expect(404);
    await secondOwner.patch(`/api/shops/${secondShop._id}/suppliers/${supplier._id}`)
      .send({ name: "Tampered Supplier" })
      .expect(404);
    await secondOwner.patch(`/api/shops/${secondShop._id}/medicines/${medicine.id}`)
      .send({ name: "Tampered Medicine" })
      .expect(404);
    await secondOwner.post(`/api/shops/${secondShop._id}/medicines`).send({
      name: "Invalid Cross-Shop Default",
      strength: "500 mg",
      unit: "strip",
      reorderLevel: 0,
      defaultSupplierId: supplier._id
    }).expect(404);
    await receivePurchase({
      agent: secondOwner,
      shop: secondShop._id,
      medicineId: secondMedicine.id,
      supplierId: supplier._id
    }).expect(404);
    await receivePurchase({
      agent: secondOwner,
      shop: secondShop._id,
      medicineId: medicine.id,
      supplierId: secondSupplier._id
    }).expect(404);
    await secondOwner.get(`/api/shops/${secondShop._id}/movements`)
      .query({ medicineId: medicine.id })
      .expect(404);
    const otherShopBatches = await secondOwner.get(`/api/shops/${secondShop._id}/batches`).expect(200);
    expect(otherShopBatches.body.batches).toEqual([]);
  });

  it("requires staff receiving and reports permissions while allowing catalogue reads", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine();
    const staffAgent = request.agent(app);
    await register(staffAgent, "Staff", "phase2-staff@example.test");

    const invite = await ownerAgent.post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "phase2-staff@example.test" })
      .expect(201);
    await staffAgent.post("/api/staff/accept").send({ token: invite.body.token }).expect(200);

    await staffAgent.get(`/api/shops/${shopId}/suppliers`).expect(200);
    await staffAgent.get(`/api/shops/${shopId}/medicines`).expect(200);
    await staffAgent.post(`/api/shops/${shopId}/suppliers`).send({
      name: "Staff-created supplier",
      returnPolicyType: "DAYS_BEFORE_EXPIRY",
      returnPolicyDays: 5
    }).expect(403);
    await staffAgent.post(`/api/shops/${shopId}/medicines`).send({
      name: "Staff-created medicine",
      strength: "10 mg",
      unit: "tablet"
    }).expect(403);
    await receivePurchase({
      agent: staffAgent,
      medicineId: medicine.id,
      supplierId: supplier._id
    }).expect(403);
    await staffAgent.get(`/api/shops/${shopId}/movements`).expect(403);

    const membership = await Membership.findOne({ shopId, role: "STAFF" });
    membership.permissions.canReceiveStock = true;
    await membership.save();
    await receivePurchase({
      agent: staffAgent,
      medicineId: medicine.id,
      supplierId: supplier._id,
      batchNo: "STAFF-BATCH"
    }).expect(201);
    await staffAgent.get(`/api/shops/${shopId}/movements`).expect(403);
  });

  it("creates a batch and matching purchase movement atomically", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine();

    const response = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id
    }).expect(201);

    expect(response.body.batch.quantity).toBe(4);
    expect(response.body.movement).toMatchObject({
      shopId,
      medicineId: medicine.id,
      batchId: response.body.batch._id,
      type: "PURCHASE",
      quantity: 4
    });
    expect(await Batch.countDocuments({ shopId })).toBe(1);
    expect(await StockMovement.countDocuments({ shopId })).toBe(1);

    const beforeBatchCount = await Batch.countDocuments({ shopId });
    const beforeMovementCount = await StockMovement.countDocuments({ shopId });
    const createSpy = vi.spyOn(StockMovement, "create").mockRejectedValueOnce(
      new Error("Forced ledger write failure")
    );
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await receivePurchase({
        medicineId: medicine.id,
        supplierId: supplier._id,
        batchNo: "ROLLBACK-BATCH"
      }).expect(500);
    } finally {
      createSpy.mockRestore();
      logSpy.mockRestore();
    }

    expect(await Batch.countDocuments({ shopId })).toBe(beforeBatchCount);
    expect(await StockMovement.countDocuments({ shopId })).toBe(beforeMovementCount);
  });

  it("stores return deadlines for both policies without rewriting old batches", async () => {
    const supplier = await createSupplier(ownerAgent, shopId, {
      returnPolicyDays: 20
    });
    const medicine = await createMedicine();
    const beforeExpiry = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      batchNo: "BEFORE-EXPIRY"
    }).expect(201);
    expect(beforeExpiry.body.batch.returnDeadline).toContain("2027-01-10");

    await ownerAgent.patch(`/api/shops/${shopId}/suppliers/${supplier._id}`)
      .send({ returnPolicyType: "DAYS_AFTER_RECEIPT", returnPolicyDays: 15 })
      .expect(200);
    const afterReceipt = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      batchNo: "AFTER-RECEIPT",
      receivedDate: "2027-01-05",
      expiryDate: "2027-02-10"
    }).expect(201);
    expect(afterReceipt.body.batch.returnDeadline).toContain("2027-01-20");

    await ownerAgent.patch(`/api/shops/${shopId}/suppliers/${supplier._id}`)
      .send({ returnPolicyType: "DAYS_BEFORE_EXPIRY", returnPolicyDays: 99 })
      .expect(200);
    const originalBatch = await Batch.findById(beforeExpiry.body.batch._id);
    const secondBatch = await Batch.findById(afterReceipt.body.batch._id);
    expect(originalBatch.returnDeadline.toISOString()).toContain("2027-01-10");
    expect(secondBatch.returnDeadline.toISOString()).toContain("2027-01-20");
  });

  it("blocks movement updates and deletes at the model level", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine();
    const purchase = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id
    }).expect(201);

    await expect(StockMovement.updateOne(
      { _id: purchase.body.movement._id },
      { $set: { reason: "Changed" } }
    )).rejects.toThrow("append-only");
    await expect(StockMovement.deleteOne({ _id: purchase.body.movement._id }))
      .rejects.toThrow("append-only");
    await expect(StockMovement.findById(purchase.body.movement._id).then((movement) =>
      movement.deleteOne()
    )).rejects.toThrow("append-only");
    await expect(StockMovement.bulkWrite([{
      updateOne: {
        filter: { _id: purchase.body.movement._id },
        update: { $set: { reason: "Changed" } }
      }
    }])).rejects.toThrow("append-only");
  });

  it("computes medicine currentStock from its batches", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine();
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      quantity: 2,
      batchNo: "STOCK-A"
    }).expect(201);
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      quantity: 7,
      batchNo: "STOCK-B"
    }).expect(201);

    const detail = await ownerAgent.get(`/api/shops/${shopId}/medicines/${medicine.id}`).expect(200);
    const list = await ownerAgent.get(`/api/shops/${shopId}/medicines`).expect(200);
    expect(detail.body.medicine.currentStock).toBe(9);
    expect(list.body.medicines.find((entry) => entry.id === medicine.id).currentStock).toBe(9);
  });

  it("archives referenced catalog records and deletes unreferenced records", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine(ownerAgent, shopId, {
      defaultSupplierId: supplier._id
    });
    await ownerAgent.delete(`/api/shops/${shopId}/suppliers/${supplier._id}`)
      .expect(200)
      .expect(({ body }) => expect(body.archived).toBe(true));

    const activeSupplier = await createSupplier(ownerAgent, shopId, {
      name: "Unused Supplier"
    });
    const unusedMedicine = await createMedicine(ownerAgent, shopId, {
      name: "Unused Medicine"
    });
    await ownerAgent.delete(`/api/shops/${shopId}/suppliers/${activeSupplier._id}`)
      .expect(200)
      .expect(({ body }) => expect(body.archived).toBe(false));
    await ownerAgent.delete(`/api/shops/${shopId}/medicines/${unusedMedicine.id}`)
      .expect(200)
      .expect(({ body }) => expect(body.archived).toBe(false));

    const replacementSupplier = await createSupplier(ownerAgent, shopId, {
      name: "Replacement Supplier"
    });
    await receivePurchase({
      medicineId: medicine.id,
      supplierId: replacementSupplier._id
    }).expect(201);
    await ownerAgent.delete(`/api/shops/${shopId}/suppliers/${replacementSupplier._id}`)
      .expect(200)
      .expect(({ body }) => expect(body.archived).toBe(true));
    await ownerAgent.delete(`/api/shops/${shopId}/medicines/${medicine.id}`)
      .expect(200)
      .expect(({ body }) => expect(body.archived).toBe(true));

    expect(await Supplier.findById(supplier._id)).not.toBeNull();
    expect((await Supplier.findById(supplier._id)).isArchived).toBe(true);
  });

  it("filters and paginates movements newest-first", async () => {
    const supplier = await createSupplier();
    const medicine = await createMedicine();
    const firstPurchase = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      batchNo: "MOVE-1"
    }).expect(201);
    const secondPurchase = await receivePurchase({
      medicineId: medicine.id,
      supplierId: supplier._id,
      batchNo: "MOVE-2"
    }).expect(201);

    const response = await ownerAgent.get(`/api/shops/${shopId}/movements`)
      .query({ medicineId: medicine.id, type: "PURCHASE", page: 1, limit: 1 })
      .expect(200);
    expect(response.body.movements).toHaveLength(1);
    expect(response.body.pagination).toMatchObject({ page: 1, limit: 1, total: 2, pages: 2 });
    expect(response.body.movements[0].batchId).toBe(secondPurchase.body.batch._id);
    expect(response.body.movements[0].batchId).not.toBe(firstPurchase.body.batch._id);
  });
});
