import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { app } from "../src/app.js";
import { Batch } from "../src/models/Batch.js";
import { Membership } from "../src/models/Membership.js";
import { ReturnItem } from "../src/models/ReturnItem.js";
import { StockMovement } from "../src/models/StockMovement.js";
import { canTransitionReturn, returnTransitions } from "../src/services/returnTransitions.js";

let replSet;
let ownerAgent;
let shopId;
let supplierId;
let medicineId;

function kolkataDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  const today = new Date(`${part("year")}-${part("month")}-${part("day")}T00:00:00.000Z`);
  today.setUTCDate(today.getUTCDate() + offsetDays);
  return today.toISOString().slice(0, 10);
}

function deadlineDate(offsetDays) {
  return new Date(`${kolkataDate(offsetDays)}T12:00:00.000Z`);
}

async function register(agent, name, email) {
  await agent.post("/api/auth/register")
    .send({ name, email, password: "passphrase123" })
    .expect(201);
}

async function createShop(agent, name) {
  const response = await agent.post("/api/shops").send({ name }).expect(201);
  return response.body.shop;
}

async function createSupplier(agent = ownerAgent, shop = shopId, policy = {}) {
  const response = await agent.post(`/api/shops/${shop}/suppliers`).send({
    name: "Fictional Phase Five Supplier",
    phone: "9000000000",
    returnPolicyType: "DAYS_AFTER_RECEIPT",
    returnPolicyDays: 365,
    ...policy
  }).expect(201);
  return response.body.supplier;
}

async function createMedicine(agent = ownerAgent, shop = shopId, supplier = supplierId) {
  const response = await agent.post(`/api/shops/${shop}/medicines`).send({
    name: "Test Paracetamol",
    strength: "500 mg",
    unit: "strip",
    reorderLevel: 2,
    defaultSupplierId: supplier
  }).expect(201);
  return response.body.medicine;
}

async function receiveBatch({
  agent = ownerAgent,
  shop = shopId,
  medicine = medicineId,
  supplier = supplierId,
  batchNo = "RETURN-BATCH",
  quantity = 10,
  purchasePrice = 12.5,
  expiryDate = kolkataDate(120),
  receivedDate = kolkataDate(-1)
} = {}) {
  const response = await agent.post(`/api/shops/${shop}/purchases`).send({
    medicineId: medicine,
    supplierId: supplier,
    batchNo,
    expiryDate,
    receivedDate,
    quantity,
    purchasePrice,
    mrp: 500
  }).expect(201);
  return response.body.batch;
}

function createReturn(batch, quantity = 2, agent = ownerAgent, shop = shopId, extra = {}) {
  return agent.post(`/api/shops/${shop}/returns`)
    .send({ batchId: batch._id, quantity, ...extra });
}

async function makeStaff(email) {
  const agent = request.agent(app);
  await register(agent, "Phase Five Staff", email);
  const invite = await ownerAgent.post(`/api/shops/${shopId}/staff/invite`)
    .send({ email })
    .expect(201);
  await agent.post("/api/staff/accept").send({ token: invite.body.token }).expect(200);
  const membership = await Membership.findOne({ shopId, invitedEmail: email });
  return { agent, membership };
}

async function setPermission(membership, flag, value) {
  membership.permissions[flag] = value;
  await membership.save();
}

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  ownerAgent = request.agent(app);
  await register(ownerAgent, "Owner", "phase5-owner@example.test");
  const shop = await createShop(ownerAgent, "Phase 5 Test Pharmacy");
  shopId = shop._id;
  const supplier = await createSupplier();
  supplierId = supplier._id;
  const medicine = await createMedicine();
  medicineId = medicine.id;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

describe("Return status transitions", () => {
  it("allows only the declared transitions, rejecting skips, backwards moves, and terminal changes", () => {
    expect(returnTransitions).toEqual({
      FLAGGED: ["RETURN_REQUESTED", "CANCELLED"],
      RETURN_REQUESTED: ["RETURNED", "CANCELLED"],
      RETURNED: ["CREDIT_RECEIVED"],
      CREDIT_RECEIVED: [],
      CANCELLED: []
    });
    for (const from of Object.keys(returnTransitions)) {
      for (const to of Object.keys(returnTransitions)) {
        expect(canTransitionReturn(from, to)).toBe(returnTransitions[from].includes(to));
      }
    }
  });
});

describe("Phase 5 supplier returns", () => {
  it("copies the batch's stored deadline and cost and does not recalculate after supplier edits", async () => {
    const batch = await receiveBatch({ purchasePrice: 17.25 });
    const originalDeadline = batch.returnDeadline;
    await ownerAgent.patch(`/api/shops/${shopId}/suppliers/${supplierId}`)
      .send({ returnPolicyType: "DAYS_BEFORE_EXPIRY", returnPolicyDays: 1 })
      .expect(200);

    const response = await createReturn(batch, 3).expect(201);
    expect(response.body.returnItem).toMatchObject({
      batchId: batch._id,
      supplierId,
      medicineId,
      quantity: 3,
      status: "FLAGGED",
      unitCost: 17.25,
      createdBy: expect.any(String),
      deadline: originalDeadline
    });
  });

  it("rejects closed or missing deadlines, over-reservation, and invalid quantities", async () => {
    const closedBatch = await receiveBatch({ batchNo: "CLOSED" });
    await Batch.updateOne({ _id: closedBatch._id }, { $set: { returnDeadline: deadlineDate(-1) } });
    const closed = await createReturn(closedBatch, 1).expect(409);
    expect(closed.body.error.code).toBe("RETURN_WINDOW_CLOSED");

    const missingDeadlineBatch = await receiveBatch({ batchNo: "NO-DEADLINE" });
    await Batch.updateOne({ _id: missingDeadlineBatch._id }, { $unset: { returnDeadline: 1 } });
    expect((await Batch.findById(missingDeadlineBatch._id).lean()).returnDeadline).toBeUndefined();
    const missing = await createReturn(missingDeadlineBatch, 1).expect(409);
    expect(missing.body.error.code).toBe("NO_RETURN_DEADLINE");

    const availableBatch = await receiveBatch({ batchNo: "RESERVED", quantity: 10 });
    await createReturn(availableBatch, 6).expect(201);
    const overReserved = await createReturn(availableBatch, 5).expect(409);
    expect(overReserved.body.error.code).toBe("RETURN_QUANTITY_EXCEEDED");

    for (const quantity of [0, -1, 1.5, undefined]) {
      const body = { batchId: availableBatch._id };
      if (quantity !== undefined) {
        body.quantity = quantity;
      }
      await ownerAgent.post(`/api/shops/${shopId}/returns`).send(body).expect(400);
    }
  });

  it("does not allow simultaneous return requests to reserve the same batch stock", async () => {
    const batch = await receiveBatch({ quantity: 5 });
    const responses = await Promise.all([
      createReturn(batch, 4),
      createReturn(batch, 4)
    ]);

    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(1);
    const openReturns = await ReturnItem.find({ shopId, batchId: batch._id, status: "FLAGGED" });
    expect(openReturns.reduce((total, item) => total + item.quantity, 0)).toBe(4);
    expect((await Batch.findById(batch._id)).quantity).toBe(5);
  });

  it("allows a deadline equal to today and reports negative days after it passes", async () => {
    const batch = await receiveBatch();
    await Batch.updateOne({ _id: batch._id }, { $set: { returnDeadline: deadlineDate(0) } });
    const created = await createReturn(batch, 1).expect(201);
    await ReturnItem.updateOne(
      { _id: created.body.returnItem._id },
      { $set: { deadline: deadlineDate(-1) } }
    );

    const detail = await ownerAgent.get(`/api/shops/${shopId}/returns/${created.body.returnItem._id}`)
      .expect(200);
    expect(detail.body.returnItem.daysLeftToDeadline).toBe(-1);
  });

  it("follows the full lifecycle with history and one stock-return ledger row", async () => {
    const batch = await receiveBatch({ quantity: 8 });
    const created = await createReturn(batch, 3).expect(201);
    const returnId = created.body.returnItem._id;
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURN_REQUESTED", note: "Supplier contacted" })
      .expect(200);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURNED", note: "Handed to distributor" })
      .expect(200);
    const credited = await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "CREDIT_RECEIVED", creditAmount: 36.5, note: "Credit note received" })
      .expect(200);

    expect(credited.body.returnItem).toMatchObject({
      status: "CREDIT_RECEIVED",
      creditAmount: 36.5
    });
    expect(credited.body.returnItem.history).toHaveLength(3);
    expect(credited.body.returnItem.history.map(({ from, to }) => [from, to])).toEqual([
      ["FLAGGED", "RETURN_REQUESTED"],
      ["RETURN_REQUESTED", "RETURNED"],
      ["RETURNED", "CREDIT_RECEIVED"]
    ]);
    expect(credited.body.returnItem.history.every((entry) =>
      entry.userId && Number.isFinite(Date.parse(entry.at))
    )).toBe(true);
    expect((await Batch.findById(batch._id)).quantity).toBe(5);
    const movements = await StockMovement.find({ type: "RETURN", returnItemId: returnId });
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      shopId: new mongoose.Types.ObjectId(shopId),
      medicineId: new mongoose.Types.ObjectId(medicineId),
      batchId: new mongoose.Types.ObjectId(batch._id),
      quantity: 3
    });
    await expect(StockMovement.updateOne(
      { _id: movements[0]._id },
      { $set: { quantity: 99 } }
    )).rejects.toThrow("append-only");
    await expect(StockMovement.deleteOne({ _id: movements[0]._id }))
      .rejects.toThrow("append-only");
  });

  it("rejects a skipped FLAGGED-to-RETURNED transition without moving stock", async () => {
    const batch = await receiveBatch({ quantity: 6 });
    const created = await createReturn(batch, 2).expect(201);
    const response = await ownerAgent.patch(`/api/shops/${shopId}/returns/${created.body.returnItem._id}/status`)
      .send({ status: "RETURNED" })
      .expect(409);

    expect(response.body.error.code).toBe("INVALID_TRANSITION");
    expect((await Batch.findById(batch._id)).quantity).toBe(6);
    expect((await ReturnItem.findById(created.body.returnItem._id)).status).toBe("FLAGGED");
    expect(await StockMovement.countDocuments({ type: "RETURN" })).toBe(0);
  });

  it("rolls back stock and status when the return movement insert fails", async () => {
    const batch = await receiveBatch({ quantity: 6 });
    const created = await createReturn(batch, 4).expect(201);
    const returnId = created.body.returnItem._id;
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);

    const movementCreate = vi.spyOn(StockMovement, "create")
      .mockRejectedValue(new Error("Forced return movement failure"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
        .send({ status: "RETURNED" })
        .expect(500);
    } finally {
      movementCreate.mockRestore();
      consoleError.mockRestore();
    }

    expect((await Batch.findById(batch._id)).quantity).toBe(6);
    expect((await ReturnItem.findById(returnId)).status).toBe("RETURN_REQUESTED");
    expect(await StockMovement.countDocuments({ type: "RETURN" })).toBe(0);
  });

  it("rejects RETURNED if stock was sold after the return was requested", async () => {
    const batch = await receiveBatch({ quantity: 5 });
    const created = await createReturn(batch, 4).expect(201);
    const returnId = created.body.returnItem._id;
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);
    await ownerAgent.post(`/api/shops/${shopId}/sales`)
      .send({ medicineId, quantity: 2 })
      .expect(201);

    const response = await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURNED" })
      .expect(409);
    expect(response.body.error.code).toBe("INSUFFICIENT_STOCK");
    expect((await Batch.findById(batch._id)).quantity).toBe(3);
    expect((await ReturnItem.findById(returnId)).status).toBe("RETURN_REQUESTED");
    expect(await StockMovement.countDocuments({ type: "RETURN" })).toBe(0);
  });

  it("cancels from FLAGGED or RETURN_REQUESTED without changing stock", async () => {
    const batch = await receiveBatch({ quantity: 8 });
    const flagged = await createReturn(batch, 2).expect(201);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${flagged.body.returnItem._id}/status`)
      .send({ status: "CANCELLED" })
      .expect(200);

    const requested = await createReturn(batch, 2).expect(201);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${requested.body.returnItem._id}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${requested.body.returnItem._id}/status`)
      .send({ status: "CANCELLED" })
      .expect(200);

    expect((await Batch.findById(batch._id)).quantity).toBe(8);
    expect(await StockMovement.countDocuments({ type: "RETURN" })).toBe(0);
    expect((await ReturnItem.findById(flagged.body.returnItem._id)).status).toBe("CANCELLED");
    expect((await ReturnItem.findById(requested.body.returnItem._id)).status).toBe("CANCELLED");
  });

  it("allows exactly one of several simultaneous RETURNED transitions", async () => {
    const batch = await receiveBatch({ quantity: 8 });
    const created = await createReturn(batch, 3).expect(201);
    const returnId = created.body.returnItem._id;
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
          .send({ status: "RETURNED" })
      )
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(4);
    expect((await Batch.findById(batch._id)).quantity).toBe(5);
    expect(await StockMovement.countDocuments({ type: "RETURN", returnItemId: returnId })).toBe(1);
  });

  it("allows only one simultaneous identical non-stock status transition", async () => {
    const batch = await receiveBatch();
    const created = await createReturn(batch, 1).expect(201);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        ownerAgent.patch(`/api/shops/${shopId}/returns/${created.body.returnItem._id}/status`)
          .send({ status: "RETURN_REQUESTED" })
      )
    );

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(4);
    const item = await ReturnItem.findById(created.body.returnItem._id);
    expect(item.status).toBe("RETURN_REQUESTED");
    expect(item.history).toHaveLength(1);
  });

  it("requires a valid credit amount only at the credit transition", async () => {
    const batch = await receiveBatch();
    const created = await createReturn(batch, 1).expect(201);
    const returnId = created.body.returnItem._id;
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "RETURNED" })
      .expect(200);

    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "CREDIT_RECEIVED" })
      .expect(400);
    await ownerAgent.patch(`/api/shops/${shopId}/returns/${returnId}/status`)
      .send({ status: "CREDIT_RECEIVED", creditAmount: 1.001 })
      .expect(400);
  });

  it("lists and reads shop-scoped return details with supplier, medicine, batch, and deadline days", async () => {
    const batch = await receiveBatch({ batchNo: "DETAIL-BATCH" });
    const created = await createReturn(batch, 2).expect(201);
    const detail = await ownerAgent.get(`/api/shops/${shopId}/returns/${created.body.returnItem._id}`)
      .expect(200);
    expect(detail.body.returnItem).toMatchObject({
      batch: { batchNo: "DETAIL-BATCH" },
      medicine: { name: "Test Paracetamol", strength: "500 mg" },
      supplier: { name: "Fictional Phase Five Supplier" },
      daysLeftToDeadline: expect.any(Number)
    });

    const list = await ownerAgent.get(`/api/shops/${shopId}/returns`)
      .query({ supplierId, status: "FLAGGED", page: 1, limit: 1 })
      .expect(200);
    expect(list.body.returns).toHaveLength(1);
    expect(list.body.pagination).toMatchObject({ page: 1, limit: 1, total: 1, pages: 1 });
    await ownerAgent.get(`/api/shops/${shopId}/returns`).query({ status: "UNKNOWN" }).expect(400);
  });

  it("enforces canReceiveStock and canViewReports for staff", async () => {
    const batch = await receiveBatch();
    const created = await createReturn(batch, 1).expect(201);
    const { agent, membership } = await makeStaff("phase5-permissions@example.test");

    await agent.get(`/api/shops/${shopId}/returns`).expect(403);
    await createReturn(batch, 1, agent).expect(403);
    await agent.patch(`/api/shops/${shopId}/returns/${created.body.returnItem._id}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(403);

    await setPermission(membership, "canReceiveStock", true);
    const staffCreated = await createReturn(batch, 1, agent).expect(201);
    await agent.patch(`/api/shops/${shopId}/returns/${staffCreated.body.returnItem._id}/status`)
      .send({ status: "RETURN_REQUESTED" })
      .expect(200);
    await setPermission(membership, "canViewReports", true);
    await agent.get(`/api/shops/${shopId}/returns`).expect(200);
  });

  it("rejects cross-shop return and supplier references without exposing their records", async () => {
    const batch = await receiveBatch();
    const created = await createReturn(batch, 1).expect(201);
    const otherOwner = request.agent(app);
    await register(otherOwner, "Other Owner", "phase5-other@example.test");
    const otherShop = await createShop(otherOwner, "Other Phase 5 Shop");
    const otherSupplier = await createSupplier(otherOwner, otherShop._id);
    const otherMedicine = await createMedicine(otherOwner, otherShop._id, otherSupplier._id);

    await otherOwner.get(`/api/shops/${otherShop._id}/returns/${created.body.returnItem._id}`)
      .expect(404);
    await otherOwner.get(`/api/shops/${otherShop._id}/returns`)
      .query({ supplierId })
      .expect(404);
    await otherOwner.post(`/api/shops/${otherShop._id}/returns`)
      .send({ batchId: batch._id, quantity: 1 })
      .expect(404);
    const otherBatch = await receiveBatch({
      agent: otherOwner,
      shop: otherShop._id,
      medicine: otherMedicine.id,
      supplier: otherSupplier._id,
      batchNo: "OTHER-SHOP"
    });
    await ownerAgent.get(`/api/shops/${shopId}/returns/${otherBatch._id}`).expect(404);
  });
});
