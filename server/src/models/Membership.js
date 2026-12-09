import mongoose from "mongoose";

const permissionsSchema = new mongoose.Schema(
  {
    canSell: { type: Boolean, default: false },
    canReceiveStock: { type: Boolean, default: false },
    canCount: { type: Boolean, default: false },
    canViewReports: { type: Boolean, default: false }
  },
  { _id: false }
);

const membershipSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true },
    role: { type: String, enum: ["OWNER", "STAFF"], required: true },
    permissions: { type: permissionsSchema, default: () => ({}) },
    inviteStatus: {
      type: String,
      enum: ["PENDING", "ACCEPTED", "REVOKED"],
      required: true
    },
    invitedEmail: { type: String, lowercase: true, trim: true, default: null },
    inviteToken: { type: String, select: false, default: null },
    inviteExpiresAt: { type: Date, default: null }
  },
  { timestamps: true }
);

// A user can have one membership per shop; pending invites are unique by shop and email.
membershipSchema.index(
  { userId: 1, shopId: 1 },
  { unique: true, partialFilterExpression: { userId: { $type: "objectId" } } }
);
membershipSchema.index(
  { shopId: 1, invitedEmail: 1 },
  {
    unique: true,
    partialFilterExpression: {
      role: "STAFF",
      inviteStatus: "PENDING",
      invitedEmail: { $type: "string" }
    }
  }
);

export const Membership = mongoose.model("Membership", membershipSchema);
