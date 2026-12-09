import mongoose from "mongoose";

const supplierSchema = new mongoose.Schema(
  {
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true, index: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true, default: "" },
    returnPolicyType: {
      type: String,
      enum: ["DAYS_BEFORE_EXPIRY", "DAYS_AFTER_RECEIPT"],
      required: true
    },
    returnPolicyDays: { type: Number, required: true, min: 0 },
    isArchived: { type: Boolean, default: false }
  },
  { timestamps: true }
);

export const Supplier = mongoose.model("Supplier", supplierSchema);
