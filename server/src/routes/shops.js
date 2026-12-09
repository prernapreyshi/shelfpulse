import { Router } from "express";
import { z } from "zod";
import { Membership } from "../models/Membership.js";
import { Shop } from "../models/Shop.js";
import { requireAuth, requireMembership } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const router = Router();
const createShopSchema = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().max(300).optional().default("")
});

router.post("/", requireAuth, asyncHandler(async (req, res) => {
  const input = createShopSchema.parse(req.body);
  const shop = await Shop.create({
    name: input.name,
    address: input.address,
    ownerId: req.authUserId
  });
  await Membership.create({
    userId: req.authUserId,
    shopId: shop.id,
    role: "OWNER",
    inviteStatus: "ACCEPTED"
  });

  return res.status(201).json({ shop });
}));

router.get("/:shopId", requireAuth, requireMembership, (req, res) => {
  return res.json({
    shop: {
      id: req.shop.id,
      name: req.shop.name,
      ownerId: req.shop.ownerId,
      address: req.shop.address,
      settings: req.shop.settings
    },
    role: req.membership.role
  });
});

export default router;
