import { kolkataCalendarDate } from "./fefo.js";

const bucketDefinitions = [
  { key: "0-30", min: 0, max: 30 },
  { key: "31-60", min: 31, max: 60 },
  { key: "61-90", min: 61, max: 90 }
];

function daysBetweenCalendarDates(fromDate, toDate) {
  const [fromYear, fromMonth, fromDay] = fromDate.split("-").map(Number);
  const [toYear, toMonth, toDay] = toDate.split("-").map(Number);
  const from = Date.UTC(fromYear, fromMonth - 1, fromDay);
  const to = Date.UTC(toYear, toMonth - 1, toDay);

  // UTC is used only to count calendar dates; elapsed hours and local DST do not affect the result.
  return (to - from) / 86_400_000;
}

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function formatRupees(value) {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(roundMoney(value));
}

function addCost(total, quantity, purchasePrice) {
  total.batchCount += 1;
  total.quantity += quantity;
  total.unroundedCost += quantity * purchasePrice;
}

function completeTotal(total) {
  return {
    batchCount: total.batchCount,
    quantity: total.quantity,
    cost: roundMoney(total.unroundedCost)
  };
}

function makeReturnStatus(batch, asOf) {
  if (!batch.returnDeadline) {
    return { status: "NO_RETURN_DEADLINE" };
  }

  const deadlineDate = kolkataCalendarDate(batch.returnDeadline);
  const daysLeft = daysBetweenCalendarDates(asOf, deadlineDate);
  if (daysLeft >= 0) {
    return {
      status: "RETURNABLE",
      returnDeadline: batch.returnDeadline,
      daysLeft
    };
  }
  return { status: "RETURN_WINDOW_CLOSED" };
}

function pluralUnit(unit, quantity) {
  if (!unit) {
    return quantity === 1 ? "unit" : "units";
  }
  return quantity === 1 || unit.endsWith("s") ? unit : `${unit}s`;
}

function expiryPhrase(daysUntilExpiry) {
  if (daysUntilExpiry < 0) {
    const daysAgo = Math.abs(daysUntilExpiry);
    return `expired ${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`;
  }
  if (daysUntilExpiry === 0) {
    return "expire today";
  }
  return `expire in ${daysUntilExpiry} day${daysUntilExpiry === 1 ? "" : "s"}`;
}

function returnPhrase(returnStatus) {
  if (returnStatus.status === "NO_RETURN_DEADLINE") {
    return "no supplier return deadline";
  }
  if (returnStatus.status === "RETURN_WINDOW_CLOSED") {
    return "supplier return deadline passed";
  }
  if (returnStatus.daysLeft === 0) {
    return "return deadline is today";
  }
  return `return deadline in ${returnStatus.daysLeft} day${returnStatus.daysLeft === 1 ? "" : "s"}`;
}

function makeAlert(batch, daysUntilExpiry, bucket, asOf) {
  const medicine = batch.medicineId;
  const returnStatus = makeReturnStatus(batch, asOf);
  const rawCost = batch.quantity * batch.purchasePrice;
  const type = daysUntilExpiry < 0
    ? "EXPIRED"
    : daysUntilExpiry === 0
      ? "EXPIRES_TODAY"
      : "NEAR_EXPIRY";

  return {
    type,
    bucket,
    medicine: {
      id: medicine._id?.toString() ?? medicine.id?.toString(),
      name: medicine.name,
      strength: medicine.strength,
      archived: medicine.isArchived === true
    },
    batch: {
      id: batch._id.toString(),
      batchNo: batch.batchNo
    },
    expiryDate: batch.expiryDate,
    daysUntilExpiry,
    quantity: batch.quantity,
    unitCost: batch.purchasePrice,
    costAtRisk: roundMoney(rawCost),
    returnStatus,
    reason: `${batch.quantity} ${pluralUnit(medicine.unit, batch.quantity)} ${expiryPhrase(daysUntilExpiry)}; purchase cost Rs ${formatRupees(rawCost)}; ${returnPhrase(returnStatus)}.`
  };
}

export function calculateRisk(batches, today, warningDays = 60) {
  const asOf = kolkataCalendarDate(today);
  const bucketTotals = new Map(
    bucketDefinitions.map(({ key }) => [
      key,
      { batchCount: 0, quantity: 0, unroundedCost: 0 }
    ])
  );
  const expiredTotal = { batchCount: 0, quantity: 0, unroundedCost: 0 };
  const returnableTotal = { batchCount: 0, quantity: 0, unroundedCost: 0 };
  let headlineUnroundedCost = 0;
  const alertEntries = [];

  for (const batch of batches) {
    if (batch.quantity <= 0) {
      continue;
    }

    const daysUntilExpiry = daysBetweenCalendarDates(
      asOf,
      kolkataCalendarDate(batch.expiryDate)
    );
    if (daysUntilExpiry > 90) {
      continue;
    }

    const rawCost = batch.quantity * batch.purchasePrice;
    if (daysUntilExpiry < 0) {
      addCost(expiredTotal, batch.quantity, batch.purchasePrice);
      alertEntries.push({
        alert: makeAlert(batch, daysUntilExpiry, "expired", asOf),
        rawCost
      });
      continue;
    }

    const bucket = bucketDefinitions.find(({ min, max }) =>
      daysUntilExpiry >= min && daysUntilExpiry <= max
    );
    if (!bucket) {
      continue;
    }
    addCost(bucketTotals.get(bucket.key), batch.quantity, batch.purchasePrice);
    if (daysUntilExpiry <= warningDays) {
      headlineUnroundedCost += rawCost;
    }

    const returnStatus = makeReturnStatus(batch, asOf);
    if (returnStatus.status === "RETURNABLE") {
      addCost(returnableTotal, batch.quantity, batch.purchasePrice);
    }
    alertEntries.push({
      alert: makeAlert(batch, daysUntilExpiry, bucket.key, asOf),
      rawCost
    });
  }

  alertEntries.sort((left, right) =>
    new Date(left.alert.expiryDate) - new Date(right.alert.expiryDate)
    || right.rawCost - left.rawCost
  );

  return {
    dashboard: {
      asOf,
      warningDays,
      headlineCost: roundMoney(headlineUnroundedCost),
      buckets: bucketDefinitions.map(({ key }) => ({
        key,
        ...completeTotal(bucketTotals.get(key))
      })),
      expired: completeTotal(expiredTotal),
      returnableNow: completeTotal(returnableTotal)
    },
    alerts: alertEntries.map(({ alert }) => alert)
  };
}

export function riskQueryCutoff(today) {
  const [year, month, day] = kolkataCalendarDate(today).split("-").map(Number);
  const startOfDayAfterWindowUtc = Date.UTC(year, month - 1, day + 91);
  const kolkataOffsetMs = (5 * 60 + 30) * 60 * 1000;
  return new Date(startOfDayAfterWindowUtc - kolkataOffsetMs);
}
