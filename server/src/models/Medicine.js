import mongoose from "mongoose";

const medicineSchema = new mongoose.Schema(
  {
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true, index: true },
    name: { type: String, required: true, trim: true },
    strength: { type: String, required: true, trim: true },
    unit: { type: String, required: true, trim: true },
    reorderLevel: { type: Number, required: true, min: 0, default: 0 },
    defaultSupplierId: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", default: null },
    isArchived: { type: Boolean, default: false }
  },
  { timestamps: true }
);

export const Medicine = mongoose.model("Medicine", medicineSchema);
