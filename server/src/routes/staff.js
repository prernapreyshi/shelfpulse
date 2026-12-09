import { Router } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { Membership } from "../models/Membership.js";
import { User } from "../models/User.js";
import { requireAuth, requireMembership, requireOwner } from "../middleware/auth.js";
import { AppError } from "../utils/errors.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const router = Router();
const permissionSchema = z.object({
  canSell: z.boolean().optional(),
  canReceiveStock: z.boolean().optional(),
  canCount: z.boolean().optional(),
  canViewReports: z.boolean().optional()
}).refine((value) => Object.keys(value).length > 0, "Provide at least one permission");

const shopOwner = [requireAuth, requireMembership, requireOwner];
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

router.post("/shops/:shopId/staff/invite", ...shopOwner, asyncHandler(async (req, res) => {
  const input = z.object({
    email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
    expiresInHours: z.number().int().min(1).max(168).default(72)
  }).parse(req.body);

  const existingUser = await User.findOne({ email: input.email });
  if (existingUser) {
    const activeMembership = await Membership.findOne({
      userId: existingUser.id,
      shopId: req.shop.id,
      inviteStatus: "ACCEPTED"
    });
    if (activeMembership) {
      throw new AppError(409, "ALREADY_A_MEMBER", "This user is already a member");
    }
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const inviteExpiresAt = new Date(Date.now() + input.expiresInHours * 60 * 60 * 1000);
  const existingInvite = await Membership.findOne({
    shopId: req.shop.id,
    invitedEmail: input.email,
    role: "STAFF",
    inviteStatus: { $in: ["PENDING", "REVOKED"] }
  });

  if (existingInvite) {
    existingInvite.inviteStatus = "PENDING";
    existingInvite.inviteToken = sha256(token);
    existingInvite.inviteExpiresAt = inviteExpiresAt;
    existingInvite.permissions = {};
    await existingInvite.save();
  } else {
    await Membership.create({
      shopId: req.shop.id,
      role: "STAFF",
      permissions: {},
      inviteStatus: "PENDING",
      invitedEmail: input.email,
      inviteToken: sha256(token),
      inviteExpiresAt
    });
  }

  return res.status(201).json({ token, expiresAt: inviteExpiresAt });
}));

router.post("/staff/accept", requireAuth, asyncHandler(async (req, res) => {
  const input = z.object({ token: z.string().min(20).max(200) }).parse(req.body);
  const user = await User.findById(req.authUserId);
  if (!user || user.status !== "ACTIVE") {
    throw new AppError(401, "UNAUTHENTICATED", "Please log in");
  }

  // Only a hash is stored; the raw random token is returned once to the inviter.
  const inviteQuery = {
    inviteToken: sha256(input.token),
    role: "STAFF",
    inviteStatus: "PENDING",
    inviteExpiresAt: { $gt: new Date() }
  };
  const invite = await Membership.findOne(inviteQuery).select("+inviteToken");

  if (!invite) {
    throw new AppError(400, "INVITE_INVALID", "Invite is invalid, expired, or already used");
  }
  if (invite.invitedEmail !== user.email) {
    throw new AppError(403, "INVITE_EMAIL_MISMATCH", "This invite belongs to a different email");
  }

  const existingMembership = await Membership.findOne({
    userId: user.id,
    shopId: invite.shopId,
    inviteStatus: "ACCEPTED"
  });
  if (existingMembership) {
    throw new AppError(409, "ALREADY_A_MEMBER", "You are already a member of this shop");
  }

  // The pending-status condition makes accepting a token a one-time atomic operation.
  const acceptedInvite = await Membership.findOneAndUpdate(
    { ...inviteQuery, invitedEmail: user.email, userId: null },
    {
      $set: { userId: user.id, inviteStatus: "ACCEPTED" },
      $unset: { inviteToken: 1, inviteExpiresAt: 1 }
    },
    { new: true }
  );
  if (!acceptedInvite) {
    throw new AppError(400, "INVITE_INVALID", "Invite is invalid, expired, or already used");
  }

  return res.json({
    membershipId: acceptedInvite.id,
    shopId: acceptedInvite.shopId,
    role: acceptedInvite.role
  });
}));

router.delete("/shops/:shopId/staff/invites/:inviteId", ...shopOwner, asyncHandler(async (req, res) => {
  const invite = await Membership.findOne({
    _id: req.params.inviteId,
    shopId: req.shop.id,
    role: "STAFF",
    inviteStatus: "PENDING"
  });
  if (!invite) {
    throw new AppError(404, "INVITE_NOT_FOUND", "Pending invite not found");
  }

  invite.inviteStatus = "REVOKED";
  invite.inviteToken = null;
  invite.inviteExpiresAt = null;
  await invite.save();
  return res.json({ message: "Invite revoked" });
}));

router.patch("/shops/:shopId/staff/:membershipId/permissions", ...shopOwner, asyncHandler(async (req, res) => {
  const permissions = permissionSchema.parse(req.body);
  const membership = await Membership.findOne({
    _id: req.params.membershipId,
    shopId: req.shop.id,
    role: "STAFF",
    inviteStatus: "ACCEPTED"
  });
  if (!membership) {
    throw new AppError(404, "STAFF_NOT_FOUND", "Active staff member not found");
  }
  if (membership.userId?.toString() === req.authUserId) {
    throw new AppError(403, "SELF_PERMISSION_CHANGE", "You cannot change your own permissions");
  }

  Object.assign(membership.permissions, permissions);
  await membership.save();
  return res.json({ membershipId: membership.id, permissions: membership.permissions });
}));

router.delete("/shops/:shopId/staff/:membershipId", ...shopOwner, asyncHandler(async (req, res) => {
  const membership = await Membership.findOne({
    _id: req.params.membershipId,
    shopId: req.shop.id,
    role: "STAFF",
    inviteStatus: "ACCEPTED"
  });
  if (!membership) {
    throw new AppError(404, "STAFF_NOT_FOUND", "Active staff member not found");
  }
  if (membership.userId?.toString() === req.authUserId) {
    throw new AppError(403, "SELF_REMOVAL", "You cannot remove your own membership");
  }

  await membership.deleteOne();
  return res.json({ message: "Staff member removed" });
}));

export default router;
