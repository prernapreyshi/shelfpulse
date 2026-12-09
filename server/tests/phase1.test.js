import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { app } from "../src/app.js";
import { Membership } from "../src/models/Membership.js";
import { User } from "../src/models/User.js";
import { requirePermission } from "../src/middleware/auth.js";

let replSet;
let ownerAgent;
let staffAgent;
let otherAgent;
let shopId;
let staffMembershipId;

async function register(agent, name, email) {
  return agent.post("/api/auth/register").send({ name, email, password: "passphrase123" });
}

async function createShop(agent, name = "Test Pharmacy") {
  const response = await agent.post("/api/shops").send({ name, address: "Pune" });
  return response.body.shop;
}

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  ownerAgent = request.agent(app);
  staffAgent = request.agent(app);
  otherAgent = request.agent(app);

  await register(ownerAgent, "Owner", "owner@example.test");
  const shop = await createShop(ownerAgent);
  shopId = shop._id;

  await register(staffAgent, "Staff", "staff@example.test");
  const invite = await ownerAgent
    .post(`/api/shops/${shopId}/staff/invite`)
    .send({ email: "staff@example.test" });
  await staffAgent.post("/api/staff/accept").send({ token: invite.body.token }).expect(200);
  staffMembershipId = (await Membership.findOne({ shopId, role: "STAFF" })).id;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

describe("Phase 1 auth and access control", () => {
  it("registers, logs in, and never returns a password hash", async () => {
    const me = await ownerAgent.get("/api/auth/me").expect(200);
    expect(me.body.user).toMatchObject({ name: "Owner", email: "owner@example.test" });
    expect(me.body.user.passwordHash).toBeUndefined();

    const login = request.agent(app);
    await login.post("/api/auth/login")
      .send({ email: "owner@example.test", password: "passphrase123" })
      .expect(200);
    await login.get("/api/auth/me").expect(200);
    await login.post("/api/auth/logout").expect(200);
    await login.get("/api/auth/me").expect(401);
  });

  it("does not allow a non-member to access a shop", async () => {
    await register(otherAgent, "Other", "other@example.test");
    await otherAgent.get(`/api/shops/${shopId}`).expect(403);
  });

  it("rejects staff who lack a requested permission", async () => {
    const membership = await Membership.findById(staffMembershipId);
    let capturedError;
    requirePermission("canSell")(
      { membership },
      {},
      (error) => { capturedError = error; }
    );
    expect(capturedError?.code).toBe("PERMISSION_DENIED");
  });

  it("rejects staff on owner-only routes", async () => {
    await staffAgent.delete(`/api/shops/${shopId}/staff/${staffMembershipId}`).expect(403);
  });

  it("removes staff access immediately", async () => {
    await ownerAgent.delete(`/api/shops/${shopId}/staff/${staffMembershipId}`).expect(200);
    await staffAgent.get(`/api/shops/${shopId}`).expect(403);
  });

  it("rejects an invite accepted by an account with a different email", async () => {
    const invite = await ownerAgent
      .post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "invited@example.test" })
      .expect(201);
    await otherAgent.post("/api/auth/register")
      .send({ name: "Mismatch", email: "mismatch@example.test", password: "passphrase123" })
      .expect(201);
    await otherAgent.post("/api/staff/accept").send({ token: invite.body.token }).expect(403);
  });

  it("rejects expired and revoked invites", async () => {
    const expired = await ownerAgent
      .post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "expired@example.test" })
      .expect(201);
    await Membership.updateOne(
      { shopId, invitedEmail: "expired@example.test" },
      { inviteExpiresAt: new Date(Date.now() - 1000) }
    );
    await register(otherAgent, "Expired", "expired@example.test");
    await otherAgent.post("/api/staff/accept").send({ token: expired.body.token }).expect(400);

    const revoked = await ownerAgent
      .post(`/api/shops/${shopId}/staff/invite`)
      .send({ email: "revoked@example.test" })
      .expect(201);
    const inviteRecord = await Membership.findOne({ shopId, invitedEmail: "revoked@example.test" });
    await ownerAgent.delete(`/api/shops/${shopId}/staff/invites/${inviteRecord.id}`).expect(200);
    await register(otherAgent, "Revoked", "revoked@example.test");
    await otherAgent.post("/api/staff/accept").send({ token: revoked.body.token }).expect(400);
  });

  it("allows owner permission updates but prevents staff self-permission changes", async () => {
    await ownerAgent
      .patch(`/api/shops/${shopId}/staff/${staffMembershipId}/permissions`)
      .send({ canCount: true })
      .expect(200);
    expect((await Membership.findById(staffMembershipId)).permissions.canCount).toBe(true);

    await staffAgent
      .patch(`/api/shops/${shopId}/staff/${staffMembershipId}/permissions`)
      .send({ canCount: false })
      .expect(403);
  });
});
