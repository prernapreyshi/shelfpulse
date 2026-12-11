// This is the single source of truth for allowed return status changes.
export const returnTransitions = Object.freeze({
  FLAGGED: Object.freeze(["RETURN_REQUESTED", "CANCELLED"]),
  RETURN_REQUESTED: Object.freeze(["RETURNED", "CANCELLED"]),
  RETURNED: Object.freeze(["CREDIT_RECEIVED"]),
  CREDIT_RECEIVED: Object.freeze([]),
  CANCELLED: Object.freeze([])
});

export function canTransitionReturn(from, to) {
  return returnTransitions[from]?.includes(to) ?? false;
}
