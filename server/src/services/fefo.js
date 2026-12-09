const kolkataDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

export function kolkataCalendarDate(value) {
  const parts = kolkataDateFormatter.formatToParts(new Date(value));
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function orderSellableBatches(batches, now = new Date()) {
  const todayInKolkata = kolkataCalendarDate(now);

  // Compare India calendar dates: a batch expiring today is not sellable.
  return batches
    .filter((batch) =>
      batch.quantity > 0 && kolkataCalendarDate(batch.expiryDate) > todayInKolkata
    )
    .sort((left, right) =>
      new Date(left.expiryDate) - new Date(right.expiryDate)
      || new Date(left.receivedDate) - new Date(right.receivedDate)
      || left._id.toString().localeCompare(right._id.toString())
    );
}

export function planFefoSale(batches, requestedQuantity, now = new Date()) {
  const orderedBatches = orderSellableBatches(batches, now);
  const availableQuantity = orderedBatches.reduce((total, batch) => total + batch.quantity, 0);

  if (availableQuantity < requestedQuantity) {
    return null;
  }

  let remaining = requestedQuantity;
  const allocations = [];
  for (const batch of orderedBatches) {
    if (remaining === 0) {
      break;
    }

    const quantity = Math.min(batch.quantity, remaining);
    allocations.push({ batch, quantity });
    remaining -= quantity;
  }

  return allocations;
}
