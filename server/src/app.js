import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import authRouter from "./routes/auth.js";
import shopsRouter from "./routes/shops.js";
import staffRouter from "./routes/staff.js";
import inventoryRouter from "./routes/inventory.js";
import salesRouter from "./routes/sales.js";
import riskRouter from "./routes/risk.js";
import returnsRouter from "./routes/returns.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

export const app = express();

app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_ORIGIN ?? "http://localhost:5173",
  credentials: true
}));
app.use(express.json({ limit: "20kb" }));
app.use(cookieParser());

const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === "test" ? 1000 : 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMITED", message: "Too many requests; try again later" } }
});

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api/auth", authRateLimit, authRouter);
app.use("/api/shops", shopsRouter);
app.use("/api", staffRouter);
app.use("/api", inventoryRouter);
app.use("/api", salesRouter);
app.use("/api", riskRouter);
app.use("/api", returnsRouter);
app.use(notFoundHandler);
app.use(errorHandler);
