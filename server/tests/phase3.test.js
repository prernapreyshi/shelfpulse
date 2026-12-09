import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { app } from "../src/app.js";
import { Batch } from "../src/models/Batch.js";
import { Medicine } from "../src/models/Medicine.js";
import { StockMovement } from "../src/models/StockMovement.js";
import { planFefoSale, orderSellableBatches } from "../src/services/fefo.js";

let replSet;
let ownerAgent;
let shopId;
let supplierId;
let medicineId;

async function register(agent, name, email) {
  await agent.post("/api/auth/register")
    .send({ name, email, password: "passphrase123" })
    .expect(201);
}

async function createShop(agent, name) {
  const response = await agent.post("/api/shops").send({ name }).expect(201);
  return response.body.shop;
}

async function createSupplier(agent = ownerAgent, shop = shopId) {
  const response = await agent.post(`/api/shops/${shop}/suppliers`).send({
    name: "Fictional Phase Three Supplier",
    phone: "9000000000",
    returnPolicyType: "DAYS_AFTER_RECEIPT",
    returnPolicyDays: 30
  }).expect(201);
  return response.body.supplier;
}

async function createMedicine(agent = ownerAgent, shop = shopId, name = "Test Medicine") {
  const response = await agent.post(`/api/shops/${shop}/medicines`).send({
    name,
    strength: "500 mg",
    unit: "strip",
    reorderLevel: 2,
    defaultSupplierId: supplierId
  }).expect(201);
  return response.body.medicine;
}

async function purchase({
  agent = ownerAgent,
  shop = shopId,
  medicine = medicineId,
  supplier = supplierId,
  batchNo,
  expiryDate = "2032-12-31",
  receivedDate = "2032-01-01",
  quantity = 5
}) {
  return agent.post(`/api/shops/${shop}/purchases`).send({
    medicineId: medicine,
    supplierId: supplier,
    batchNo,
    expiryDate,
    receivedDate,
    quantity,
    purchasePrice: 10,
    mrp: 15
  }).expect(201);
}

function sale(agent, shop, medicine, body) {
  return agent.post(`/api/shops/${shop}/sales`).send({ medicineId: medicine, ...body });
}

function dateInKolkata(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  const today = `${part("year")}-${part("month")}-${part("day")}`;
  const shifted = new Date(`${today}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + offsetDays);
  return shifted.toISOString().slice(0, 10);
}

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  ownerAgent = request.agent(app);
  await register(ownerAgent, "Owner", "phase3-owner@example.test");
  const shop = await createShop(ownerAgent, "Phase 3 Test Pharmacy");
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

describe("FEFO planner", () => {
  const now = new Date("2031-01-01T10:00:00.000Z");

  it("orders by expiry, then receipt date, then id", () => {
    const batches = [
      { _id: "z", expiryDate: "2031-02-01", receivedDate: "2031-01-01", quantity: 2 },
      { _id: "later-received", expiryDate: "2031-02-01", receivedDate: "2031-01-02", quantity: 2 },
      { _id: "a", expiryDate: "2031-02-01", receivedDate: "2031-01-01", quantity: 2 },
      { _id: "earlier-expiry", expiryDate: "2031-01-15", receivedDate: "2031-01-10", quantity: 2 }
    ];

    expect(orderSellableBatches(batches, now).map((batch) => batch._id))
      .toEqual(["earlier-expiry", "a", "z", "later-received"]);
  });

  it("plans a sale across batches in FEFO order", () => {
    const batches = [
      { _id: "first", expiryDate: "2031-02-01", receivedDate: "2031-01-01", quantity: 3 },
      { _id: "second", expiryDate: "2031-03-01", receivedDate: "2031-01-01", quantity: 5 }
    ];

    expect(planFefoSale(batches, 6, now).map(({ batch, quantity }) => [batch._id, quantity]))
      .toEqual([["first", 3], ["second", 3]]);
    expect(planFefoSale(batches, 9, now)).toBeNull();
  });

  it("excludes expired, zero-stock, and expiring-today batches using the Kolkata date", () => {
    const localNow = new Date("2031-01-01T00:30:00.000+05:30");
    const batches = [
      { _id: "expired", expiryDate: "2030-12-31", receivedDate: "2030-01-01", quantity: 4 },
      { _id: "today", expiryDate: "2031-01-01", receivedDate: "2030-12-01", quantity: 4 },
      { _id: "zero", expiryDate: "2031-02-01", receivedDate: "2030-12-01", quantity: 0 },
      { _id: "tomorrow", expiryDate: "2031-01-02", receivedDate: "2030-12-01", quantity: 4 }
    ];

    expect(orderSellableBatches(batches, localNow).map((batch) => batch._id)).toEqual(["tomorrow"]);
  });
});

describe("Phase 3 FEFO sales", () => {
  it("reduces one batch and writes one SALE movement", async () => {
    const received = await purchase({ batchNo: "SINGLE", quantity: 7 });
    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 3, note: "Counter sale" })
      .expect(201);

    expect(response.body).toMatchObject({
      quantitySold: 3,
      currentStock: 4,
      batches: [{
        batchId: received.body.batch._id,
        batchNo: "SINGLE",
        quantity: 3
      }]
    });
    const movements = await StockMovement.find({ type: "SALE", saleId: response.body.saleId });
    expect(movements).toHaveLength(1);
    expect(movements[0].quantity).toBe(3);
    expect(movements[0].reason).toContain("Counter sale");
    expect((await Batch.findById(received.body.batch._id)).quantity).toBe(4);
  });

  it("uses the oldest expiry first and groups multi-batch movements by saleId", async () => {
    const older = await purchase({
      batchNo: "OLDER",
      expiryDate: "2032-02-01",
      receivedDate: "2032-01-10",
      quantity: 3
    });
    const newer = await purchase({
      batchNo: "NEWER",
      expiryDate: "2032-03-01",
      receivedDate: "2032-01-01",
      quantity: 5
    });
    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 6 }).expect(201);

    expect(response.body.batches).toEqual([
      expect.objectContaining({ batchId: older.body.batch._id, batchNo: "OLDER", quantity: 3 }),
      expect.objectContaining({ batchId: newer.body.batch._id, batchNo: "NEWER", quantity: 3 })
    ]);
    const movements = await StockMovement.find({ type: "SALE", saleId: response.body.saleId })
      .sort({ createdAt: 1 });
    expect(movements).toHaveLength(2);
    expect(movements.map((movement) => movement.batchId.toString()))
      .toEqual([older.body.batch._id, newer.body.batch._id]);
    expect(movements.map((movement) => movement.quantity)).toEqual([3, 3]);
    expect(new Set(movements.map((movement) => movement.saleId.toString())).size).toBe(1);
  });

  it("chooses earlier expiry before receipt date when the earlier-expiring batch arrived later", async () => {
    const arrivedLater = await purchase({
      batchNo: "EXPIRES-FIRST",
      expiryDate: "2032-02-01",
      receivedDate: "2032-01-10",
      quantity: 3
    });
    await purchase({
      batchNo: "RECEIVED-FIRST",
      expiryDate: "2032-03-01",
      receivedDate: "2032-01-01",
      quantity: 3
    });

    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 1 }).expect(201);
    expect(response.body.batches[0].batchId).toBe(arrivedLater.body.batch._id);
  });

  it("skips expired batches and does not sell a batch expiring today in Kolkata", async () => {
    const today = dateInKolkata();
    const yesterday = dateInKolkata(-1);
    const dayBeforeYesterday = dateInKolkata(-2);
    await purchase({
      batchNo: "PAST",
      expiryDate: yesterday,
      receivedDate: dayBeforeYesterday,
      quantity: 4
    });
    const expiringToday = await purchase({
      batchNo: "TODAY",
      expiryDate: today,
      receivedDate: yesterday,
      quantity: 4
    });
    const valid = await purchase({
      batchNo: "FUTURE",
      expiryDate: dateInKolkata(1),
      receivedDate: yesterday,
      quantity: 4
    });

    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 3 }).expect(201);
    expect(response.body.batches.map((batch) => batch.batchId)).toEqual([valid.body.batch._id]);
    expect((await Batch.findById(expiringToday.body.batch._id)).quantity).toBe(4);
    const expiredOnlyStock = await sale(ownerAgent, shopId, medicineId, { quantity: 2 }).expect(409);
    expect(expiredOnlyStock.body.error.code).toBe("INSUFFICIENT_STOCK");
    expect((await Batch.findOne({ _id: valid.body.batch._id })).quantity).toBe(1);
  });

  it("rejects insufficient stock without changing batches or writing movements", async () => {
    await purchase({ batchNo: "SHORT", quantity: 3 });
    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 4 }).expect(409);

    expect(response.body.error.code).toBe("INSUFFICIENT_STOCK");
    expect(await Batch.findOne({ shopId, medicineId }).then((batch) => batch.quantity)).toBe(3);
    expect(await StockMovement.countDocuments({ shopId, type: "SALE" })).toBe(0);
  });

  it("rejects zero, negative, fractional, missing, and client-supplied price quantities", async () => {
    for (const body of [
      { quantity: 0 },
      { quantity: -1 },
      { quantity: 1.5 },
      {},
      { quantity: 1, price: 99 }
    ]) {
      await sale(ownerAgent, shopId, medicineId, body).expect(400);
    }
  });

  it("requires canSell, rejects cross-shop medicines, and rejects archived medicines", async () => {
    const staffAgent = request.agent(app);
    await register(staffAgent, "Staff", "phase3-staff@example.test");
    const invite = await ownerAgent.post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "phase3-staff@example.test" })
      .expect(201);
    await staffAgent.post("/api/staff/accept").send({ token: invite.body.token }).expect(200);
    await purchase({ batchNo: "STAFF-TEST", quantity: 3 });
    await sale(staffAgent, shopId, medicineId, { quantity: 1 }).expect(403);

    const otherOwner = request.agent(app);
    await register(otherOwner, "Other Owner", "phase3-other@example.test");
    const otherShop = await createShop(otherOwner, "Other Phase 3 Shop");
    await sale(otherOwner, otherShop._id, medicineId, { quantity: 1 }).expect(404);

    await Medicine.updateOne({ _id: medicineId }, { $set: { isArchived: true } });
    await sale(ownerAgent, shopId, medicineId, { quantity: 1 }).expect(404);
    expect(await StockMovement.countDocuments({ shopId, type: "SALE" })).toBe(0);
  });

  it("rolls back earlier batch deductions if a later conditional deduction fails", async () => {
    const first = await purchase({
      batchNo: "ROLLBACK-A",
      expiryDate: "2032-02-01",
      quantity: 3
    });
    const second = await purchase({
      batchNo: "ROLLBACK-B",
      expiryDate: "2032-03-01",
      quantity: 4
    });
    const originalUpdate = Batch.findOneAndUpdate;
    let updateCount = 0;
    const updateSpy = vi.spyOn(Batch, "findOneAndUpdate").mockImplementation(function (...args) {
      updateCount += 1;
      if (updateCount === 2) {
        return Promise.reject(new Error("Forced second batch update failure"));
      }
      return originalUpdate.apply(this, args);
    });
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await sale(ownerAgent, shopId, medicineId, { quantity: 5 }).expect(500);
    } finally {
      updateSpy.mockRestore();
      logSpy.mockRestore();
    }

    expect((await Batch.findById(first.body.batch._id)).quantity).toBe(3);
    expect((await Batch.findById(second.body.batch._id)).quantity).toBe(4);
    expect(await StockMovement.countDocuments({ shopId, type: "SALE" })).toBe(0);
  });

  it("retries conditional conflicts a bounded number of times", async () => {
    await purchase({ batchNo: "RETRY", quantity: 5 });
    const updateSpy = vi.spyOn(Batch, "findOneAndUpdate").mockResolvedValue(null);
    const response = await sale(ownerAgent, shopId, medicineId, { quantity: 1 }).expect(409);
    const updateCalls = updateSpy.mock.calls.length;
    updateSpy.mockRestore();

    expect(response.body.error.code).toBe("SALE_CONFLICT");
    expect(updateCalls).toBe(3);
    expect(await Batch.findOne({ shopId, medicineId }).then((batch) => batch.quantity)).toBe(5);
    expect(await StockMovement.countDocuments({ shopId, type: "SALE" })).toBe(0);
  });

  it("allows exactly six of ten simultaneous sales against 25 units", async () => {
    await purchase({ batchNo: "CONCURRENT", quantity: 25 });
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => sale(ownerAgent, shopId, medicineId, { quantity: 4 }))
    );
    const successes = responses.filter((response) => response.status === 201);
    const failures = responses.filter((response) => response.status === 409);

    expect(successes).toHaveLength(6);
    expect(failures).toHaveLength(4);
    expect(failures.every((response) =>
      ["INSUFFICIENT_STOCK", "SALE_CONFLICT"].includes(response.body.error.code)
    )).toBe(true);

    const batches = await Batch.find({ shopId, medicineId });
    expect(batches.every((batch) => batch.quantity >= 0)).toBe(true);
    expect(batches.reduce((total, batch) => total + batch.quantity, 0)).toBe(1);
    const saleMovements = await StockMovement.find({ shopId, type: "SALE" });
    expect(saleMovements.reduce((total, movement) => total + movement.quantity, 0)).toBe(24);
  });

  it("keeps concurrent two-batch sales atomic and non-negative", async () => {
    await purchase({ batchNo: "MULTI-A", expiryDate: "2032-02-01", quantity: 5 });
    await purchase({ batchNo: "MULTI-B", expiryDate: "2032-03-01", quantity: 5 });
    await purchase({ batchNo: "MULTI-C", expiryDate: "2032-04-01", quantity: 5 });
    await purchase({ batchNo: "MULTI-D", expiryDate: "2032-05-01", quantity: 5 });

    const responses = await Promise.all(
      Array.from({ length: 3 }, () => sale(ownerAgent, shopId, medicineId, { quantity: 7 }))
    );
    const successes = responses.filter((response) => response.status === 201);
    expect(successes).toHaveLength(2);
    expect(successes.every((response) => response.body.batches.length === 2)).toBe(true);

    const movements = await StockMovement.find({ shopId, type: "SALE" });
    const bySale = new Map();
    for (const movement of movements) {
      const key = movement.saleId.toString();
      bySale.set(key, (bySale.get(key) ?? 0) + movement.quantity);
    }
    expect([...bySale.values()]).toEqual([7, 7]);

    const batches = await Batch.find({ shopId, medicineId });
    expect(batches.every((batch) => batch.quantity >= 0)).toBe(true);
    const remaining = batches.reduce((total, batch) => total + batch.quantity, 0);
    expect(remaining).toBe(6);
    expect(movements.reduce((total, movement) => total + movement.quantity, 0)).toBe(20 - remaining);
  });
});
