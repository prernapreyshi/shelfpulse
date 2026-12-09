import { ZodError } from "zod";
import { AppError } from "../utils/errors.js";

export function notFoundHandler(_req, _res, next) {
  next(new AppError(404, "NOT_FOUND", "Route not found"));
}

export function errorHandler(error, _req, res, _next) {
  if (error instanceof ZodError) {
    return res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: error.issues[0]?.message ?? "Invalid input" }
    });
  }

  if (error?.code === 11000) {
    return res.status(409).json({
      error: { code: "CONFLICT", message: "A record with that value already exists" }
    });
  }

  const status = error instanceof AppError ? error.status : 500;
  const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
  const message = error instanceof AppError ? error.message : "An unexpected error occurred";

  if (status === 500) {
    console.error(error);
  }

  return res.status(status).json({ error: { code, message } });
}
