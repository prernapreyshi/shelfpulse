import mongoose from "mongoose";

const shopSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    address: { type: String, trim: true, default: "" },
    settings: {
      expiryWarningDays: { type: Number, default: 60, min: 1 }
    }
  },
  { timestamps: true }
);

export const Shop = mongoose.model("Shop", shopSchema);
