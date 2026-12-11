import mongoose from "mongoose";

const immutableError = () => new Error("Stock movements are append-only");

const stockMovementSchema = new mongoose.Schema(
  {
    shopId: { type: mongoose.Schema.Types.ObjectId, ref: "Shop", required: true, index: true },
    medicineId: { type: mongoose.Schema.Types.ObjectId, ref: "Medicine", required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: "Batch", required: true },
    type: { type: String, enum: ["PURCHASE", "SALE", "RETURN"], required: true },
    quantity: { type: Number, required: true, min: 1 },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, required: true, trim: true },
    saleId: {
      type: mongoose.Schema.Types.ObjectId,
      required: function requireSaleReference() {
        return this.type === "SALE";
      },
      index: { sparse: true }
    },
    returnItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ReturnItem",
      required: function requireReturnReference() {
        return this.type === "RETURN";
      },
      index: { sparse: true }
    },
    createdAt: { type: Date, default: Date.now }
  },
  { versionKey: false }
);

// Updates and deletes are forbidden; mistakes in the ledger must be compensated with new rows.
stockMovementSchema.pre("save", function preventExistingMovementEdits() {
  if (!this.isNew) {
    throw immutableError();
  }
});

for (const operation of [
  "updateOne",
  "updateMany",
  "replaceOne",
  "findOneAndUpdate",
  "findOneAndReplace",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete"
]) {
  stockMovementSchema.pre(operation, function preventMovementQueryMutation() {
    throw immutableError();
  });
}

stockMovementSchema.pre(
  "deleteOne",
  { document: true, query: false },
  function preventMovementDocumentDeletion() {
    throw immutableError();
  }
);

stockMovementSchema.pre("bulkWrite", function preventMovementBulkMutation(next, operations) {
  if (operations.some((operation) => !operation.insertOne)) {
    return next(immutableError());
  }
  return next();
});

export const StockMovement = mongoose.model("StockMovement", stockMovementSchema);
