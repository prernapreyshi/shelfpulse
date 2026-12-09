import mongoose from "mongoose";

const batchSchema = new mongoose.Schema(
  {
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true, index: true },
    medicineId: { type: mongoose.Schema.Types.ObjectId, ref: "Medicine", required: true },
    batchNo: { type: String, required: true, trim: true },
    expiryDate: { type: Date, required: true },
    receivedDate: { type: Date, required: true },
    quantity: { type: Number, required: true, min: 1 },
    purchasePrice: { type: Number, required: true, min: 0 },
    mrp: { type: Number, required: true, min: 0 },
    supplierId: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", required: true },
    returnDeadline: { type: Date, required: true }
  },
  { timestamps: true }
);

batchSchema.index({ shopId: 1, medicineId: 1 });
batchSchema.index({ shopId: 1, expiryDate: 1, quantity: 1 });

export const Batch = mongoose.model("Batch", batchSchema);
