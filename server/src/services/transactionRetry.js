import mongoose from "mongoose";

export class RetryableTransactionError extends Error {
  constructor(message) {
    super(message);
    this.name = "RetryableTransactionError";
  }
}

function isRetryableTransactionError(error) {
  return error instanceof RetryableTransactionError
    || error.hasErrorLabel?.("TransientTransactionError")
    || error.code === 112
    || error.code === 251
    || error.message?.includes("WriteConflict");
}

export async function withTransactionRetry(operation, conflictErrorFactory, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      const result = await operation(session);
      await session.commitTransaction();
      return result;
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      if (isRetryableTransactionError(error) && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 5));
        continue;
      }
      if (isRetryableTransactionError(error)) {
        throw conflictErrorFactory();
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  throw conflictErrorFactory();
}
