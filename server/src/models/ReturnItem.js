import mongoose from "mongoose";

const returnStatuses = [
  "FLAGGED",
  "RETURN_REQUESTED",
  "RETURNED",
  "CREDIT_RECEIVED",
  "CANCELLED"
];

const historySchema = new mongoose.Schema(
  {
    from: { type: String, enum: returnStatuses, required: true },
    to: { type: String, enum: returnStatuses, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true, default: Date.now },
    note: { type: String, trim: true, default: "" }
  },
  { _id: false }
);

const returnItemSchema = new mongoose.Schema(
  {
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: "Batch", required: true },
    medicineId: { type: mongoose.Schema.Types.ObjectId, ref: "Medicine", required: true },
    supplierId: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", required: true },
    quantity: { type: Number, required: true, min: 1, validate: Number.isInteger },
    status: { type: String, enum: returnStatuses, required: true, default: "FLAGGED" },
    deadline: { type: Date, required: true },
    unitCost: { type: Number, required: true, min: 0 },
    creditAmount: { type: Number, min: 0, default: null },
    note: { type: String, trim: true, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    history: { type: [historySchema], default: [] }
  },
  { timestamps: true }
);

returnItemSchema.index({ shopId: 1, status: 1 });
returnItemSchema.index({ shopId: 1, batchId: 1, status: 1 });

export const ReturnItem = mongoose.model("ReturnItem", returnItemSchema);
