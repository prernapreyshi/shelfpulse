import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { User } from "../models/User.js";
import { Membership } from "../models/Membership.js";
import { Shop } from "../models/Shop.js";
import { AUTH_COOKIE, createAuthToken, requireAuth } from "../middleware/auth.js";
import { AppError } from "../utils/errors.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const router = Router();
const credentialsSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(72)
});

function setAuthCookie(res, userId) {
  res.cookie(AUTH_COOKIE, createAuthToken(userId), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email };
}

router.post("/register", asyncHandler(async (req, res) => {
  const input = credentialsSchema.extend({ name: z.string().trim().min(1).max(100) }).parse(req.body);
  const passwordHash = await bcrypt.hash(input.password, 12);
  const user = await User.create({
    name: input.name,
    email: input.email,
    passwordHash
  });

  setAuthCookie(res, user.id);
  return res.status(201).json({ user: publicUser(user) });
}));

router.post("/login", asyncHandler(async (req, res) => {
  const input = credentialsSchema.omit({ name: true }).parse(req.body);
  const user = await User.findOne({ email: input.email }).select("+passwordHash");
  const passwordMatches = user ? await bcrypt.compare(input.password, user.passwordHash) : false;

  if (!user || user.status !== "ACTIVE" || !passwordMatches) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
  }

  setAuthCookie(res, user.id);
  return res.json({ user: publicUser(user) });
}));

router.post("/logout", (_req, res) => {
  res.clearCookie(AUTH_COOKIE, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/"
  });
  return res.json({ message: "Logged out" });
});

router.get("/me", requireAuth, asyncHandler(async (req, res) => {
  const user = await User.findById(req.authUserId);
  if (!user || user.status !== "ACTIVE") {
    throw new AppError(401, "UNAUTHENTICATED", "Please log in");
  }

  const memberships = await Membership.find({
    userId: user.id,
    inviteStatus: "ACCEPTED"
  }).select("shopId role");
  const shops = await Shop.find({ _id: { $in: memberships.map((item) => item.shopId) } });
  const shopById = new Map(shops.map((shop) => [shop.id, shop]));

  return res.json({
    user: publicUser(user),
    shops: memberships.flatMap((membership) => {
      const shop = shopById.get(membership.shopId.toString());
      return shop ? [{ id: shop.id, name: shop.name, role: membership.role }] : [];
    })
  });
}));

export default router;
