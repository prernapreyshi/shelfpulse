import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { app } from "../src/app.js";
import { Batch } from "../src/models/Batch.js";
import { Membership } from "../src/models/Membership.js";
import { Medicine } from "../src/models/Medicine.js";
import { calculateRisk } from "../src/services/risk.js";
import { kolkataCalendarDate } from "../src/services/fefo.js";

let replSet;
let ownerAgent;
let shopId;
let supplierId;
let medicineId;

function addCalendarDays(dateText, days) {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function todayPlus(days) {
  return addCalendarDays(kolkataCalendarDate(new Date()), days);
}

function riskBatch(days, overrides = {}) {
  const today = "2031-04-04";
  return {
    _id: `batch-${days}`,
    batchNo: `B-${days}`,
    expiryDate: addCalendarDays(today, days),
    returnDeadline: null,
    quantity: 1,
    purchasePrice: 10,
    mrp: 500,
    medicineId: {
      _id: "medicine-1",
      name: "Test Paracetamol",
      strength: "500 mg",
      unit: "strip",
      isArchived: false
    },
    ...overrides
  };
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
    name: "Fictional Phase Four Supplier",
    phone: "9000000000",
    returnPolicyType: "DAYS_AFTER_RECEIPT",
    returnPolicyDays: 30,
    ...policy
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

async function receiveBatch({
  agent = ownerAgent,
  shop = shopId,
  medicine = medicineId,
  supplier = supplierId,
  batchNo = "RISK-BATCH",
  expiryDate = todayPlus(30),
  receivedDate = todayPlus(-1),
  quantity = 1,
  purchasePrice = 10,
  mrp = 100
} = {}) {
  return agent.post(`/api/shops/${shop}/purchases`).send({
    medicineId: medicine,
    supplierId: supplier,
    batchNo,
    expiryDate,
    receivedDate,
    quantity,
    purchasePrice,
    mrp
  }).expect(201);
}

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  ownerAgent = request.agent(app);
  await register(ownerAgent, "Owner", "phase4-owner@example.test");
  const shop = await createShop(ownerAgent, "Phase 4 Test Pharmacy");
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

describe("Pure risk calculation", () => {
  it("uses calendar-day boundaries for -1, 0, 1, 30, 31, 60, 61, 90, and 91", () => {
    const today = new Date("2031-04-04T06:00:00.000Z");
    const batches = [-1, 0, 1, 30, 31, 60, 61, 90, 91]
      .map((days) => riskBatch(days));
    const { dashboard, alerts } = calculateRisk(batches, today, 60);

    expect(dashboard.asOf).toBe("2031-04-04");
    expect(dashboard.headlineCost).toBe(5 * 10);
    expect(dashboard.buckets).toEqual([
      { key: "0-30", batchCount: 3, quantity: 3, cost: 30 },
      { key: "31-60", batchCount: 2, quantity: 2, cost: 20 },
      { key: "61-90", batchCount: 2, quantity: 2, cost: 20 }
    ]);
    expect(dashboard.expired).toEqual({ batchCount: 1, quantity: 1, cost: 10 });
    expect(alerts).toHaveLength(8);
    expect(alerts.some((alert) => alert.batch.id === "batch-91")).toBe(false);
    expect(alerts.find((alert) => alert.daysUntilExpiry === 0).type).toBe("EXPIRES_TODAY");
    expect(alerts.find((alert) => alert.daysUntilExpiry === -1).type).toBe("EXPIRED");
  });

  it("uses Kolkata dates when the UTC date differs near midnight", () => {
    const today = new Date("2031-04-03T20:00:00.000Z");
    const sameKolkataDay = new Date("2031-04-03T20:01:00.000Z");
    const nextKolkataDay = new Date("2031-04-04T18:30:00.000Z");
    const batches = [
      riskBatch(0, { expiryDate: sameKolkataDay }),
      riskBatch(1, { _id: "next", expiryDate: nextKolkataDay })
    ];

    const result = calculateRisk(batches, today);
    expect(result.dashboard.asOf).toBe("2031-04-04");
    expect(result.alerts.map((alert) => alert.daysUntilExpiry)).toEqual([0, 1]);
  });

  it("uses purchase price, sums before rounding, and never uses MRP", () => {
    const today = new Date("2031-04-04T06:00:00.000Z");
    const batches = [
      riskBatch(1, { _id: "cost-a", quantity: 1, purchasePrice: 0.005, mrp: 1000 }),
      riskBatch(2, { _id: "cost-b", quantity: 1, purchasePrice: 0.005, mrp: 2000 }),
      riskBatch(31, { _id: "cost-c", quantity: 2, purchasePrice: 7.25, mrp: 5000 })
    ];
    const { dashboard } = calculateRisk(batches, today, 60);

    expect(dashboard.buckets[0].cost).toBe(0.01);
    expect(dashboard.buckets[1].cost).toBe(14.5);
    expect(dashboard.headlineCost).toBe(14.51);
  });

  it("sorts alerts by expiry date then descending cost", () => {
    const today = new Date("2031-04-04T06:00:00.000Z");
    const batches = [
      riskBatch(2, { _id: "same-day-cheaper", quantity: 1, purchasePrice: 3 }),
      riskBatch(1, { _id: "earlier", quantity: 1, purchasePrice: 1 }),
      riskBatch(2, { _id: "same-day-costlier", quantity: 1, purchasePrice: 9 })
    ];

    expect(calculateRisk(batches, today).alerts.map((alert) => alert.batch.id))
      .toEqual(["earlier", "same-day-costlier", "same-day-cheaper"]);
  });

  it("counts a deadline equal to today as returnable and marks stored return statuses", () => {
    const today = new Date("2031-04-04T06:00:00.000Z");
    const batches = [
      riskBatch(1, { _id: "today-deadline", returnDeadline: "2031-04-04" }),
      riskBatch(1, { _id: "closed", returnDeadline: "2031-04-03" }),
      riskBatch(1, { _id: "no-deadline" })
    ];
    const { dashboard, alerts } = calculateRisk(batches, today);

    expect(dashboard.returnableNow).toEqual({ batchCount: 1, quantity: 1, cost: 10 });
    expect(alerts.find((alert) => alert.batch.id === "today-deadline").returnStatus)
      .toMatchObject({ status: "RETURNABLE", daysLeft: 0 });
    expect(alerts.find((alert) => alert.batch.id === "closed").returnStatus.status)
      .toBe("RETURN_WINDOW_CLOSED");
    expect(alerts.find((alert) => alert.batch.id === "no-deadline").returnStatus.status)
      .toBe("NO_RETURN_DEADLINE");
  });

  it("excludes zero quantity and keeps archived medicine stock visible", () => {
    const batches = [
      riskBatch(1, { _id: "zero", quantity: 0 }),
      riskBatch(1, {
        _id: "archived",
        quantity: 4,
        purchasePrice: 5,
        medicineId: {
          _id: "archived-med",
          name: "Archived Medicine",
          strength: "10 mg",
          unit: "tablet",
          isArchived: true
        }
      })
    ];
    const { dashboard, alerts } = calculateRisk(batches, new Date("2031-04-04T06:00:00Z"));

    expect(dashboard.buckets[0]).toEqual({ key: "0-30", batchCount: 1, quantity: 4, cost: 20 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].medicine.archived).toBe(true);
  });
});

describe("Phase 4 risk endpoints", () => {
  it("returns purchase-cost dashboard totals and includes archived batches", async () => {
    const archivedMedicine = await createMedicine(ownerAgent, shopId, "Archived Medicine");
    await receiveBatch({
      medicine: archivedMedicine.id,
      batchNo: "ARCHIVED-1",
      expiryDate: todayPlus(20),
      quantity: 3,
      purchasePrice: 12.5,
      mrp: 999
    });
    await Medicine.updateOne({ _id: archivedMedicine.id }, { $set: { isArchived: true } });
    const zeroQuantity = await receiveBatch({
      batchNo: "ZERO-QUANTITY",
      expiryDate: todayPlus(10),
      quantity: 2,
      purchasePrice: 50
    });
    await Batch.updateOne({ _id: zeroQuantity.body.batch._id }, { $set: { quantity: 0 } });

    const response = await ownerAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(200);
    expect(response.body.warningDays).toBe(60);
    expect(response.body.headlineCost).toBe(37.5);
    expect(response.body.buckets[0]).toEqual({
      key: "0-30",
      batchCount: 1,
      quantity: 3,
      cost: 37.5
    });
    expect(response.body.expired).toEqual({ batchCount: 0, quantity: 0, cost: 0 });
    expect(response.body.returnableNow.batchCount).toBe(1);

    const alerts = await ownerAgent.get(`/api/shops/${shopId}/alerts`).expect(200);
    expect(alerts.body.alerts).toHaveLength(1);
    expect(alerts.body.alerts[0].medicine.archived).toBe(true);
  });

  it("uses stored return deadlines after supplier policy edits and treats today's deadline as open", async () => {
    const expiryDate = todayPlus(20);
    const receivedDate = todayPlus(-1);
    const stored = await receiveBatch({
      batchNo: "STORED-DEADLINE",
      expiryDate,
      receivedDate,
      quantity: 2,
      purchasePrice: 15
    });
    await ownerAgent.patch(`/api/shops/${shopId}/suppliers/${supplierId}`)
      .send({ returnPolicyType: "DAYS_AFTER_RECEIPT", returnPolicyDays: 0 })
      .expect(200);

    const deadlineToday = await receiveBatch({
      batchNo: "DEADLINE-TODAY",
      expiryDate,
      receivedDate,
      quantity: 1,
      purchasePrice: 5
    });
    await Batch.updateOne(
      { _id: deadlineToday.body.batch._id },
      { $set: { returnDeadline: new Date(`${kolkataCalendarDate(new Date())}T00:00:00.000Z`) } }
    );

    const response = await ownerAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(200);
    expect(response.body.returnableNow).toEqual({ batchCount: 2, quantity: 3, cost: 35 });
    const alerts = await ownerAgent.get(`/api/shops/${shopId}/alerts`).expect(200);
    expect(alerts.body.alerts.find((alert) => alert.batch.id === stored.body.batch._id)
      .returnStatus.status).toBe("RETURNABLE");
    expect(alerts.body.alerts.find((alert) => alert.batch.id === deadlineToday.body.batch._id)
      .returnStatus).toMatchObject({ status: "RETURNABLE", daysLeft: 0 });
  });

  it("drops dashboard risk cost after a FEFO sale", async () => {
    await receiveBatch({
      batchNo: "SALE-RISK",
      expiryDate: todayPlus(30),
      quantity: 5,
      purchasePrice: 12
    });
    const before = await ownerAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(200);
    await ownerAgent.post(`/api/shops/${shopId}/sales`)
      .send({ medicineId, quantity: 2 })
      .expect(201);
    const after = await ownerAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(200);

    expect(before.body.headlineCost).toBe(60);
    expect(after.body.headlineCost).toBe(36);
  });

  it("returns complete alerts with a clear reason and supports validated bucket pagination", async () => {
    await receiveBatch({
      batchNo: "ALERT-24",
      expiryDate: todayPlus(24),
      quantity: 12,
      purchasePrice: 30
    });
    const batch = await Batch.findOne({ shopId, batchNo: "ALERT-24" });
    batch.returnDeadline = new Date(`${todayPlus(10)}T00:00:00.000Z`);
    await batch.save();

    const response = await ownerAgent.get(`/api/shops/${shopId}/alerts`)
      .query({ bucket: "0-30", page: 1, limit: 1 })
      .expect(200);
    expect(response.body.pagination).toMatchObject({ page: 1, limit: 1, total: 1, pages: 1 });
    expect(response.body.alerts[0]).toMatchObject({
      type: "NEAR_EXPIRY",
      bucket: "0-30",
      medicine: {
        id: medicineId,
        name: "Test Medicine",
        strength: "500 mg",
        archived: false
      },
      batch: { id: batch.id, batchNo: "ALERT-24" },
      daysUntilExpiry: 24,
      quantity: 12,
      unitCost: 30,
      costAtRisk: 360,
      returnStatus: { status: "RETURNABLE", daysLeft: 10 },
      reason: "12 strips expire in 24 days; purchase cost Rs 360; return deadline in 10 days."
    });
    expect(response.body.alerts[0].returnStatus.returnDeadline).toBe(batch.returnDeadline.toISOString());

    await ownerAgent.get(`/api/shops/${shopId}/alerts`).query({ bucket: "invalid" }).expect(400);
    await ownerAgent.get(`/api/shops/${shopId}/alerts`).query({ page: 0 }).expect(400);
  });

  it("requires reports permission and never returns another shop's batches", async () => {
    await receiveBatch({
      batchNo: "PRIVATE-RISK",
      expiryDate: todayPlus(5),
      quantity: 2
    });
    const staffAgent = request.agent(app);
    await register(staffAgent, "Staff", "phase4-staff@example.test");
    const invite = await ownerAgent.post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "phase4-staff@example.test" })
      .expect(201);
    await staffAgent.post("/api/staff/accept").send({ token: invite.body.token }).expect(200);
    await staffAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(403);
    await staffAgent.get(`/api/shops/${shopId}/alerts`).expect(403);

    const otherOwner = request.agent(app);
    await register(otherOwner, "Other Owner", "phase4-other@example.test");
    const otherShop = await createShop(otherOwner, "Other Phase 4 Pharmacy");
    const otherDashboard = await otherOwner.get(`/api/shops/${otherShop._id}/dashboard/risk`).expect(200);
    expect(otherDashboard.body.buckets.every((bucket) => bucket.batchCount === 0)).toBe(true);
    expect(otherDashboard.body.headlineCost).toBe(0);
    const otherAlerts = await otherOwner.get(`/api/shops/${otherShop._id}/alerts`).expect(200);
    expect(otherAlerts.body.alerts).toEqual([]);

    const membership = await Membership.findOne({ shopId, role: "STAFF" });
    membership.permissions.canViewReports = true;
    await membership.save();
    await staffAgent.get(`/api/shops/${shopId}/dashboard/risk`).expect(200);
  });
});
