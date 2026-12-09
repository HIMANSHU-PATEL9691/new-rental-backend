const mongoose = require('mongoose');

function buildBranchFilter(targetBranch = 'Shop 1') {
  if (!targetBranch || targetBranch === 'Shop 1') {
    return {
      $or: [
        { branch: 'Shop 1' },
        { branch: { $exists: false } },
        { branch: null },
        { branch: '' },
      ],
    };
  }
  return { branch: targetBranch };
}

function combineMongoFilters(...clauses) {
  const valid = clauses.filter((c) => c && Object.keys(c).length > 0);
  if (valid.length === 0) return {};
  if (valid.length === 1) return valid[0];
  return { $and: valid };
}

function cleanCode(val) {
  if (val === undefined || val === null) return '';
  return String(val).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function extractDigits(val) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/\D/g, '');
}

function isNumericQuery(query) {
  if (!query) return false;
  const trimmed = query.trim().replace(/[\s-_]/g, '');
  return trimmed.length > 0 && /^\d+$/.test(trimmed);
}

function isItemCodeQuery(query) {
  if (!query) return false;
  const trimmed = query.trim().replace(/\s+/g, '');
  return /^[a-z]{1,4}[-_]?[0-9]+$/i.test(trimmed);
}

function isExactItemCodeMatch(item, query) {
  if (!item || !query) return false;
  const rawQuery = query.trim().toLowerCase();
  if (!rawQuery) return false;

  const cleanQ = cleanCode(rawQuery);
  const queryDigits = extractDigits(rawQuery);
  const queryNum = queryDigits ? parseInt(queryDigits, 10) : null;

  const allItemIds = [
    (item.customId || '').trim().toLowerCase(),
    (item.id || '').trim().toLowerCase(),
    (item.barcode || '').trim().toLowerCase(),
    (item.itemNo || '').trim().toLowerCase(),
  ].filter(Boolean);

  for (const idStr of allItemIds) {
    const cleanId = cleanCode(idStr);
    const itemDigits = extractDigits(idStr);
    const itemNum = itemDigits ? parseInt(itemDigits, 10) : null;

    if (idStr === rawQuery || cleanId === cleanQ) return true;

    if (queryDigits && itemDigits) {
      if (itemDigits === queryDigits || (queryNum !== null && itemNum === queryNum)) {
        const queryLetters = cleanQ.replace(/\d/g, '');
        const itemLetters = cleanId.replace(/\d/g, '');
        if (!queryLetters || !itemLetters || queryLetters === itemLetters) {
          return true;
        }
      }
    }
  }
  return false;
}

function matchesRentalSearch(rental, item, customer, query, extraFields = []) {
  if (!query || !String(query).trim()) return true;
  if (!rental) return false;

  const rawQuery = String(query).trim().toLowerCase();
  const cleanQ = cleanCode(rawQuery);
  const queryDigits = extractDigits(rawQuery);

  const billNo = (rental.billNo || '').trim().toLowerCase();
  if (billNo) {
    const cleanBill = cleanCode(billNo);
    if (billNo === rawQuery || cleanBill === cleanQ) return true;
  }

  const rentalIdFallback = {
    customId: rental.itemNo,
    id: rental.itemId || (rental.item && rental.item.customId) || '',
    itemNo: rental.itemNo,
  };
  const itemObj = item || rentalIdFallback;
  if (isExactItemCodeMatch(itemObj, rawQuery) || isExactItemCodeMatch(rentalIdFallback, rawQuery)) {
    return true;
  }

  if (isNumericQuery(rawQuery) || isItemCodeQuery(rawQuery)) {
    if (customer && customer.phone && queryDigits.length >= 4) {
      const phoneDigits = extractDigits(customer.phone);
      if (phoneDigits.includes(queryDigits)) return true;
    }
    return false;
  }

  const formatIso = (d) => (d ? new Date(d).toISOString() : '');
  const textSearchable = [
    rental.customId || rental.id,
    rental.billNo,
    rental.status,
    formatIso(rental.startDate),
    formatIso(rental.endDate),
    formatIso(rental.deliveryDate),
    rental.remark,
    item && item.name,
    item && item.designer,
    item && item.category,
    item && item.color,
    customer && customer.name,
    customer && customer.email,
    customer && customer.phone,
    customer && customer.tier,
    ...extraFields,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const words = rawQuery.split(/\s+/).filter(Boolean);
  return words.every((word) => textSearchable.includes(word));
}

function extractOrderNumber(val) {
  if (!val) return -Infinity;
  const cleaned = String(val).trim().replace(/^#+/, '').trim();
  const matches = cleaned.match(/\d+/g);
  if (matches && matches.length > 0) {
    const num = parseInt(matches[matches.length - 1], 10);
    if (!Number.isNaN(num)) return num;
  }
  return -Infinity;
}

function compareOrdersDescending(a, b) {
  const numA = extractOrderNumber(a);
  const numB = extractOrderNumber(b);
  if (numA !== numB) {
    return numB - numA;
  }
  const strA = String(a || '').trim();
  const strB = String(b || '').trim();
  return strB.localeCompare(strA, undefined, { numeric: true, sensitivity: 'base' });
}

function getBillKey(r) {
  return r && r.billNo ? String(r.billNo) : String((r && (r.customId || r._id)) || '');
}

function getBillSecurity(relatedRentals) {
  if (!relatedRentals || relatedRentals.length === 0) return 0;
  const withBillSec = relatedRentals.find((r) => (Number(r.billSecurityAmount) || 0) > 0);
  if (withBillSec) return Number(withBillSec.billSecurityAmount) || 0;
  return relatedRentals.reduce((sum, r) => sum + (Number(r.securityAmount) || 0), 0);
}

function calculateBillFinancialsServer(relatedRentals) {
  if (!relatedRentals || relatedRentals.length === 0) {
    return {
      totalRent: 0,
      discount: 0,
      penalty: 0,
      securityDeposit: 0,
      totalBillAmount: 0,
      amountPaid: 0,
      balanceDue: 0,
      securityRefund: 0,
      securityRefundDue: 0,
      remainingSecurity: 0,
      isSecurityRefunded: false,
      allReturned: false,
      refundStatus: 'None',
    };
  }

  let totalRent = 0;
  let discount = 0;
  let penalty = 0;
  let amountPaid = 0;

  for (const r of relatedRentals) {
    totalRent += Number(r.total) || 0;
    discount += Number(r.discount) || 0;
    penalty += Number(r.penalty) || 0;
    amountPaid += Number(r.advance) || 0;
  }

  const securityDeposit = getBillSecurity(relatedRentals);
  const totalBillAmount = Math.max(0, totalRent + securityDeposit + penalty - discount);
  const balanceDue = Math.max(0, totalBillAmount - amountPaid);

  const allReturned = relatedRentals.every((r) => r.status === 'returned');
  const isSecurityRefunded = relatedRentals.some((r) => Boolean(r.securityReturned));

  let securityRefund = 0;
  for (const r of relatedRentals) {
    if (r.securityRefundAmount != null && Number(r.securityRefundAmount) > 0) {
      securityRefund = Math.max(securityRefund, Number(r.securityRefundAmount));
    }
  }
  if (securityRefund <= 0 && isSecurityRefunded) {
    const explicitItemSec = relatedRentals.reduce(
      (max, r) => (r.securityReturned ? Math.max(max, Number(r.securityAmount) || 0) : max),
      0
    );
    securityRefund = explicitItemSec > 0 ? explicitItemSec : securityDeposit;
  }
  securityRefund = Math.min(securityDeposit, Math.max(0, securityRefund));
  const remainingSecurity = Math.max(0, securityDeposit - securityRefund);

  let refundStatus = 'Pending';
  if (securityDeposit <= 0) refundStatus = 'None';
  else if (allReturned && isSecurityRefunded) refundStatus = 'Refunded';
  else if (allReturned && !isSecurityRefunded) refundStatus = 'Eligible';

  return {
    totalRent,
    discount,
    penalty,
    securityDeposit,
    totalBillAmount,
    amountPaid,
    balanceDue,
    securityRefund,
    securityRefundDue: securityRefund,
    remainingSecurity,
    isSecurityRefunded,
    allReturned,
    refundStatus,
  };
}

function buildBillMapFromRentals(rentalsList) {
  const billMap = new Map();
  for (const r of rentalsList) {
    const key = getBillKey(r);
    if (!key) continue;
    const arr = billMap.get(key);
    if (arr) arr.push(r);
    else billMap.set(key, [r]);
  }
  return billMap;
}

function computeSummaryFromLists(filteredRentals, allBranchRentals, includeFinancials = true) {
  const allBillMap = buildBillMapFromRentals(allBranchRentals);
  const dueMap = new Map();
  for (const [key, list] of allBillMap.entries()) {
    dueMap.set(key, calculateBillFinancialsServer(list).balanceDue);
  }

  const totals = { active: 0, upcoming: 0, overdue: 0, returned: 0 };
  const buckets = { active: [], upcoming: [], overdue: [], returned: [] };

  for (const r of filteredRentals) {
    if (totals[r.status] !== undefined) {
      totals[r.status] += 1;
      buckets[r.status].push(r);
    }
  }

  const uniqueBillsInFiltered = new Set();
  for (const r of filteredRentals) {
    const key = getBillKey(r);
    if (key) uniqueBillsInFiltered.add(key);
  }

  if (!includeFinancials) {
    return {
      totals,
      totalOrders: uniqueBillsInFiltered.size,
      totalPieces: filteredRentals.length,
      balanceSummary: { active: 0, upcoming: 0, overdue: 0, returned: 0, total: 0 },
      refundSummary: { total: 0, pending: 0, completed: 0, eligible: 0, waitingReturn: 0, billCount: 0 },
    };
  }

  const getUniqueBillBalances = (arr) => {
    const seen = new Set();
    let total = 0;
    for (const r of arr) {
      const key = getBillKey(r);
      if (key && !seen.has(key)) {
        seen.add(key);
        total += dueMap.get(key) || 0;
      }
    }
    return total;
  };

  const filteredBillsMap = buildBillMapFromRentals(filteredRentals);
  let refundTotal = 0;
  let refundPending = 0;
  let refundCompleted = 0;
  let refundEligible = 0;
  let refundWaitingReturn = 0;

  for (const [, billRentals] of filteredBillsMap.entries()) {
    const sec = getBillSecurity(billRentals);
    if (sec <= 0) continue;
    refundTotal += sec;
    const allReturned = billRentals.every((r) => r.status === 'returned');
    const isSecurityRefunded = billRentals.some((r) => Boolean(r.securityReturned));
    if (isSecurityRefunded) {
      refundCompleted += sec;
    } else {
      refundPending += sec;
      if (allReturned) refundEligible += sec;
      else refundWaitingReturn += sec;
    }
  }

  return {
    totals,
    totalOrders: uniqueBillsInFiltered.size,
    totalPieces: filteredRentals.length,
    balanceSummary: {
      active: getUniqueBillBalances(buckets.active),
      upcoming: getUniqueBillBalances(buckets.upcoming),
      overdue: getUniqueBillBalances(buckets.overdue),
      returned: getUniqueBillBalances(buckets.returned),
      total: getUniqueBillBalances(filteredRentals),
    },
    refundSummary: {
      total: refundTotal,
      pending: refundPending,
      completed: refundCompleted,
      eligible: refundEligible,
      waitingReturn: refundWaitingReturn,
      billCount: filteredBillsMap.size,
    },
  };
}

function buildDateAndStatusClause(query) {
  const clause = {};
  if (query.status && query.status !== 'all') {
    clause.status = String(query.status).trim().toLowerCase();
  }
  const allowedFields = new Set(['startDate', 'deliveryDate', 'endDate', 'createdAt']);
  const dateField = allowedFields.has(query.dateField) ? query.dateField : 'startDate';
  if (query.startDate || query.endDate) {
    const range = {};
    if (query.startDate) {
      const dStart = new Date(query.startDate);
      if (!Number.isNaN(dStart.getTime())) {
        range.$gte = new Date(dStart.toISOString().slice(0, 10) + 'T00:00:00.000Z');
      }
    }
    if (query.endDate) {
      const dEnd = new Date(query.endDate);
      if (!Number.isNaN(dEnd.getTime())) {
        range.$lte = new Date(dEnd.toISOString().slice(0, 10) + 'T23:59:59.999Z');
      }
    }
    if (Object.keys(range).length > 0) {
      clause[dateField] = range;
    }
  }
  return clause;
}

module.exports = {
  buildBranchFilter,
  combineMongoFilters,
  buildDateAndStatusClause,
  matchesRentalSearch,
  compareOrdersDescending,
  getBillKey,
  calculateBillFinancialsServer,
  buildBillMapFromRentals,
  computeSummaryFromLists,
};
