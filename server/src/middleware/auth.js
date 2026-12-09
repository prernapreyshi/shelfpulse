import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { Membership } from "../models/Membership.js";
import { Shop } from "../models/Shop.js";
import { AppError } from "../utils/errors.js";

export const AUTH_COOKIE = "shelfpulse_token";

function jwtSecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is required");
  }
  return process.env.JWT_SECRET;
}

export function createAuthToken(userId) {
  return jwt.sign({ sub: userId.toString() }, jwtSecret(), { expiresIn: "7d" });
}

export async function requireAuth(req, _res, next) {
  try {
    const token = req.cookies?.[AUTH_COOKIE];
    if (!token) {
      throw new AppError(401, "UNAUTHENTICATED", "Please log in");
    }

    const payload = jwt.verify(token, jwtSecret());
    req.authUserId = payload.sub;
    next();
  } catch (error) {
    if (error instanceof AppError) {
      return next(error);
    }
    return next(new AppError(401, "UNAUTHENTICATED", "Please log in"));
  }
}

export async function requireMembership(req, _res, next) {
  try {
    const shopId = req.params.shopId;
    if (!shopId) {
      throw new AppError(400, "INVALID_SHOP", "Shop ID is required");
    }
    if (!mongoose.isValidObjectId(shopId)) {
      throw new AppError(400, "INVALID_SHOP", "Shop ID is invalid");
    }

    // Load membership from MongoDB on every shop request so removals take effect immediately.
    const membership = await Membership.findOne({
      userId: req.authUserId,
      shopId,
      inviteStatus: "ACCEPTED"
    });

    if (!membership) {
      throw new AppError(403, "SHOP_ACCESS_DENIED", "You do not have access to this shop");
    }

    const shop = await Shop.findById(shopId);
    if (!shop) {
      throw new AppError(404, "SHOP_NOT_FOUND", "Shop not found");
    }

    req.membership = membership;
    req.shop = shop;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireOwner(req, _res, next) {
  if (req.membership?.role !== "OWNER") {
    return next(new AppError(403, "OWNER_REQUIRED", "Only the shop owner can do this"));
  }
  return next();
}

export function requirePermission(flag) {
  return (req, _res, next) => {
    if (req.membership?.role === "OWNER" || req.membership?.permissions?.[flag] === true) {
      return next();
    }
    return next(new AppError(403, "PERMISSION_DENIED", "You do not have this permission"));
  };
}

export { jwtSecret };
