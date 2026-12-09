const mongoose = require('mongoose');
const Rental = require('../models/Rental');
const Item = require('../models/Item');
const Customer = require('../models/Customer');
const { RentalStatus, ItemStatus } = require('../types');
const { invalidateItemsCache } = require('./itemController');
const { uploadToCloudinary } = require('../utils/cloudinary');
const { isStaffRole, isMultiBranchRole, resolveAuthorizedBranch, isSameBranchValue } = require('../utils/authSession');
const {
  buildBranchFilter,
  combineMongoFilters,
  buildDateAndStatusClause,
  matchesRentalSearch,
  compareOrdersDescending,
  getBillKey,
  calculateBillFinancialsServer,
  buildBillMapFromRentals,
  computeSummaryFromLists,
} = require('../utils/rentalQueryHelpers');

const POPULATE_PAGE_ITEM_FIELDS = 'customId name category subcategory image';
const POPULATE_PAGE_CUST_FIELDS = 'customId name phone tier address';

function canAccessRentalFinancials(req) {
  return Boolean(req.user && isStaffRole(req.user.role));
}

function sanitizeRentalForRole(rental, canAccess) {
  if (canAccess || !rental) return rental;
  const obj = typeof rental.toObject === 'function' ? rental.toObject() : { ...rental };
  delete obj.rate;
  delete obj.total;
  delete obj.advance;
  delete obj.securityAmount;
  delete obj.discount;
  delete obj.penalty;
  return obj;
}

function sanitizeBillFinancials(canFinancial, fin) {
  if (canFinancial) return fin;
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
    allReturned: fin.allReturned,
    refundStatus: 'None',
  };
}

function sortRentalsDescendingForPage(list) {
  return [...list].sort((a, b) => {
    const orderA = a.billNo || a.customId || String(a._id || '');
    const orderB = b.billNo || b.customId || String(b._id || '');
    const cmp = compareOrdersDescending(orderA, orderB);
    if (cmp !== 0) return cmp;
    return compareOrdersDescending(a.customId || String(a._id || ''), b.customId || String(b._id || ''));
  });
}

async function fetchFilteredBranchRentalsForSearch(branchFilter, query, canFinancial) {
  const rentalSelect =
    '_id customId billNo item itemNo customer startDate endDate deliveryDate remark status rate discount penalty advance securityAmount billSecurityAmount securityReturned createdAt';
  const [allBranchRentals, items, customers] = await Promise.all([
    Rental.find(branchFilter).select(rentalSelect).batchSize(5000).lean(),
    Item.find(branchFilter).select('_id customId barcode name designer category color').batchSize(5000).lean(),
    Customer.find(branchFilter).select('_id customId name email phone tier').batchSize(5000).lean(),
  ]);

  const itemMap = new Map();
  for (const it of items) {
    if (it._id) itemMap.set(String(it._id), it);
    if (it.customId) itemMap.set(it.customId, it);
  }
  const custMap = new Map();
  for (const c of customers) {
    if (c._id) custMap.set(String(c._id), c);
    if (c.customId) custMap.set(c.customId, c);
  }

  const allBillMap = buildBillMapFromRentals(allBranchRentals);
  const dueMap = new Map();
  for (const [key, billRentals] of allBillMap.entries()) {
    dueMap.set(key, calculateBillFinancialsServer(billRentals).balanceDue);
  }

  const searchQ = String(query.search || query.q || '').trim().toLowerCase();
  const statusFilter = query.status && query.status !== 'all' ? String(query.status).trim().toLowerCase() : '';
  const allowedFields = new Set(['startDate', 'deliveryDate', 'endDate', 'createdAt']);
  const dateField = allowedFields.has(query.dateField) ? query.dateField : 'startDate';
  const startMs = query.startDate ? new Date(String(query.startDate).slice(0, 10) + 'T00:00:00.000Z').getTime() : NaN;
  const endMs = query.endDate ? new Date(String(query.endDate).slice(0, 10) + 'T23:59:59.999Z').getTime() : NaN;

  const matchedRentals = allBranchRentals.filter((r) => {
    if (statusFilter && r.status !== statusFilter) return false;
    if (!Number.isNaN(startMs) || !Number.isNaN(endMs)) {
      const val = r[dateField] || r.startDate || r.createdAt;
      const msVal = val ? new Date(val).getTime() : NaN;
      if (Number.isNaN(msVal)) return false;
      if (!Number.isNaN(startMs) && msVal < startMs) return false;
      if (!Number.isNaN(endMs) && msVal > endMs) return false;
    }
    if (!searchQ) return true;
    const itemObj = (r.item && itemMap.get(String(r.item))) || (r.itemNo && itemMap.get(r.itemNo));
    const custObj = r.customer ? custMap.get(String(r.customer)) : undefined;
    const dueAmount = dueMap.get(getBillKey(r)) || 0;
    const extraFields = canFinancial
      ? [String(r.total ?? ''), String(dueAmount), String(r.discount ?? ''), String(r.advance ?? ''), String(r.securityAmount ?? '')]
      : [];
    return matchesRentalSearch(r, itemObj, custObj, searchQ, extraFields);
  });

  return { allBranchRentals, matchedRentals, allBillMap };
}

// GET /api/rentals/summary
exports.getRentalsSummary = async (req, res) => {
  try {
    const branchAuth = resolveAuthorizedBranch(req.user, req.query.branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const targetBranch = branchAuth.branch;
    const branchFilter = buildBranchFilter(targetBranch);
    const canFinancial = canAccessRentalFinancials(req);
    const searchQ = String(req.query.search || req.query.q || '').trim();
    const dateStatusClause = buildDateAndStatusClause(req.query);
    const hasFilter = Boolean(searchQ) || Object.keys(dateStatusClause).length > 0;

    if (hasFilter) {
      const { allBranchRentals, matchedRentals } = await fetchFilteredBranchRentalsForSearch(
        branchFilter,
        req.query,
        canFinancial
      );
      return res.json(computeSummaryFromLists(matchedRentals, allBranchRentals, canFinancial));
    }

    const [aggOut] = await Rental.aggregate([
      { $match: branchFilter },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: {
            $cond: [
              { $and: [{ $ne: ['$billNo', null] }, { $ne: ['$billNo', ''] }] },
              '$billNo',
              { $toString: '$_id' },
            ],
          },
          activeCount: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
          upcomingCount: { $sum: { $cond: [{ $eq: ['$status', 'upcoming'] }, 1, 0] } },
          overdueCount: { $sum: { $cond: [{ $eq: ['$status', 'overdue'] }, 1, 0] } },
          returnedCount: { $sum: { $cond: [{ $eq: ['$status', 'returned'] }, 1, 0] } },
          hasActive: { $max: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
          hasUpcoming: { $max: { $cond: [{ $eq: ['$status', 'upcoming'] }, 1, 0] } },
          hasOverdue: { $max: { $cond: [{ $eq: ['$status', 'overdue'] }, 1, 0] } },
          hasReturned: { $max: { $cond: [{ $eq: ['$status', 'returned'] }, 1, 0] } },
          rentSum: { $sum: { $ifNull: ['$total', 0] } },
          discountSum: { $sum: { $ifNull: ['$discount', 0] } },
          penaltySum: { $sum: { $ifNull: ['$penalty', 0] } },
          advanceSum: { $sum: { $ifNull: ['$advance', 0] } },
          secItemSum: { $sum: { $ifNull: ['$securityAmount', 0] } },
          posBillSecs: {
            $push: {
              $cond: [{ $gt: [{ $ifNull: ['$billSecurityAmount', 0] }, 0] }, '$billSecurityAmount', '$$REMOVE'],
            },
          },
          isSecurityRefunded: { $max: { $cond: [{ $eq: ['$securityReturned', true] }, 1, 0] } },
          allReturned: { $min: { $cond: [{ $eq: ['$status', 'returned'] }, 1, 0] } },
        },
      },
      {
        $addFields: {
          billSecurity: {
            $cond: [
              { $gt: [{ $size: '$posBillSecs' }, 0] },
              { $arrayElemAt: ['$posBillSecs', 0] },
              '$secItemSum',
            ],
          },
        },
      },
      {
        $addFields: {
          balanceDue: {
            $max: [
              0,
              {
                $subtract: [
                  { $add: ['$rentSum', '$billSecurity', '$penaltySum'] },
                  { $add: ['$discountSum', '$advanceSum'] },
                ],
              },
            ],
          },
        },
      },
      {
        $group: {
          _id: null,
          activeCount: { $sum: '$activeCount' },
          upcomingCount: { $sum: '$upcomingCount' },
          overdueCount: { $sum: '$overdueCount' },
          returnedCount: { $sum: '$returnedCount' },
          activeBalance: { $sum: { $cond: [{ $eq: ['$hasActive', 1] }, '$balanceDue', 0] } },
          upcomingBalance: { $sum: { $cond: [{ $eq: ['$hasUpcoming', 1] }, '$balanceDue', 0] } },
          overdueBalance: { $sum: { $cond: [{ $eq: ['$hasOverdue', 1] }, '$balanceDue', 0] } },
          returnedBalance: { $sum: { $cond: [{ $eq: ['$hasReturned', 1] }, '$balanceDue', 0] } },
          totalBalance: { $sum: '$balanceDue' },
          refundTotal: { $sum: '$billSecurity' },
          refundCompleted: { $sum: { $cond: [{ $eq: ['$isSecurityRefunded', 1] }, '$billSecurity', 0] } },
          refundPending: { $sum: { $cond: [{ $eq: ['$isSecurityRefunded', 0] }, '$billSecurity', 0] } },
          refundEligible: {
            $sum: { $cond: [{ $and: [{ $eq: ['$isSecurityRefunded', 0] }, { $eq: ['$allReturned', 1] }] }, '$billSecurity', 0] },
          },
          refundWaiting: {
            $sum: { $cond: [{ $and: [{ $eq: ['$isSecurityRefunded', 0] }, { $eq: ['$allReturned', 0] }] }, '$billSecurity', 0] },
          },
          billCount: { $sum: 1 },
        },
      },
    ]);

    const summaryDoc = aggOut || {};
    const totals = {
      active: summaryDoc.activeCount || 0,
      upcoming: summaryDoc.upcomingCount || 0,
      overdue: summaryDoc.overdueCount || 0,
      returned: summaryDoc.returnedCount || 0,
    };
    const totalPieces = totals.active + totals.upcoming + totals.overdue + totals.returned;
    const totalOrders = summaryDoc.billCount || 0;

    if (!canFinancial) {
      return res.json({
        totals,
        totalOrders,
        totalPieces,
        balanceSummary: { active: 0, upcoming: 0, overdue: 0, returned: 0, total: 0 },
        refundSummary: { total: 0, pending: 0, completed: 0, eligible: 0, waitingReturn: 0, billCount: 0 },
      });
    }

    return res.json({
      totals,
      totalOrders,
      totalPieces,
      balanceSummary: {
        active: summaryDoc.activeBalance || 0,
        upcoming: summaryDoc.upcomingBalance || 0,
        overdue: summaryDoc.overdueBalance || 0,
        returned: summaryDoc.returnedBalance || 0,
        total: summaryDoc.totalBalance || 0,
      },
      refundSummary: {
        total: summaryDoc.refundTotal || 0,
        pending: summaryDoc.refundPending || 0,
        completed: summaryDoc.refundCompleted || 0,
        eligible: summaryDoc.refundEligible || 0,
        waitingReturn: summaryDoc.refundWaiting || 0,
        billCount: totalOrders,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/rentals
exports.getRentals = async (req, res) => {
  try {
    const branchAuth = resolveAuthorizedBranch(req.user, req.query.branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const targetBranch = branchAuth.branch;
    const branchFilter = buildBranchFilter(targetBranch);
    const canFinancial = canAccessRentalFinancials(req);

    if (req.query.mode === 'customerStats') {
      const stats = await Rental.aggregate([
        { $match: branchFilter },
        {
          $group: {
            _id: '$customer',
            rentalCount: { $sum: 1 },
            total: { $sum: { $add: [{ $ifNull: ['$total', 0] }, { $ifNull: ['$penalty', 0] }] } },
          },
        },
        {
          $lookup: {
            from: 'customers',
            localField: '_id',
            foreignField: '_id',
            pipeline: [{ $project: { _id: 0, customId: 1 } }],
            as: 'cust',
          },
        },
        {
          $project: {
            _id: 0,
            customer: { $ifNull: [{ $arrayElemAt: ['$cust.customId', 0] }, { $toString: '$_id' }] },
            customerId: { $ifNull: [{ $arrayElemAt: ['$cust.customId', 0] }, ''] },
            customerMongoId: { $toString: '$_id' },
            rentalCount: 1,
            total: canFinancial ? '$total' : { $literal: 0 },
            penalty: { $literal: 0 },
          },
        },
      ]).option({ batchSize: 5000 });
      return res.json(stats);
    }

    const excludeFields = canFinancial
      ? '-__v'
      : '-__v -rate -discount -penalty -advance -securityAmount -total';

    // Paginated mode for Rentals Ledger
    if (req.query.page !== undefined || req.query.limit !== undefined) {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
      const viewMode = String(req.query.viewMode || 'orders').toLowerCase() === 'pieces' ? 'pieces' : 'orders';
      const searchQ = String(req.query.search || req.query.q || '').trim();
      const dateStatusClause = buildDateAndStatusClause(req.query);
      const startIdx = (page - 1) * limit;

      let metaDocs;
      let precomputedBillMap = null;

      if (searchQ) {
        const { matchedRentals, allBillMap } = await fetchFilteredBranchRentalsForSearch(
          branchFilter,
          req.query,
          canFinancial
        );
        metaDocs = matchedRentals;
        precomputedBillMap = allBillMap;
      } else {
        const matchFilter = combineMongoFilters(branchFilter, dateStatusClause);
        metaDocs = await Rental.find(matchFilter)
          .select('_id customId billNo')
          .batchSize(5000)
          .lean();
      }

      const uniqueAllOrderKeys = new Set();
      for (const m of metaDocs) {
        const k = getBillKey(m);
        if (k) uniqueAllOrderKeys.add(k);
      }
      const totalOrders = uniqueAllOrderKeys.size;
      const totalPieces = metaDocs.length;

      let pageRentals = [];
      let totalCount = 0;
      const billFinancials = {};

      if (viewMode === 'orders') {
        const groups = new Map();
        for (const m of metaDocs) {
          const billKey = getBillKey(m);
          if (!billKey) continue;
          if (!groups.has(billKey)) {
            groups.set(billKey, {
              billKey,
              hasBillNo: Boolean(m.billNo),
              noBillIds: [],
            });
          }
          if (!m.billNo && m._id) {
            groups.get(billKey).noBillIds.push(m._id);
          }
        }

        const sortedGroups = Array.from(groups.values()).sort((a, b) =>
          compareOrdersDescending(a.billKey, b.billKey)
        );
        totalCount = sortedGroups.length;
        const pageSlice = sortedGroups.slice(startIdx, startIdx + limit);

        if (pageSlice.length > 0) {
          const pageBillNos = pageSlice.filter((g) => g.hasBillNo).map((g) => g.billKey);
          const pageNoBillIds = pageSlice.flatMap((g) => g.noBillIds);
          const orClauses = [];
          if (pageBillNos.length > 0) orClauses.push({ billNo: { $in: pageBillNos } });
          if (pageNoBillIds.length > 0) orClauses.push({ _id: { $in: pageNoBillIds } });

          const pageFilter = combineMongoFilters(branchFilter, orClauses.length === 1 ? orClauses[0] : { $or: orClauses });
          const fetched = await Rental.find(pageFilter)
            .select(excludeFields)
            .batchSize(5000)
            .populate({ path: 'item', select: POPULATE_PAGE_ITEM_FIELDS, options: { batchSize: 5000 } })
            .populate({ path: 'customer', select: POPULATE_PAGE_CUST_FIELDS, options: { batchSize: 5000 } })
            .sort({ createdAt: -1 })
            .lean();

          pageRentals = sortRentalsDescendingForPage(fetched);

          const groupedForFin = buildBillMapFromRentals(pageRentals);
          for (const [bKey, bList] of groupedForFin.entries()) {
            const fullList = precomputedBillMap && precomputedBillMap.has(bKey)
              ? precomputedBillMap.get(bKey)
              : bList;
            billFinancials[bKey] = sanitizeBillFinancials(canFinancial, calculateBillFinancialsServer(fullList));
          }
        }
      } else {
        const sortedPieces = sortRentalsDescendingForPage(metaDocs);
        totalCount = sortedPieces.length;
        const pageMeta = sortedPieces.slice(startIdx, startIdx + limit);

        if (pageMeta.length > 0) {
          const pageObjectIds = pageMeta.map((m) => m._id);
          const pageBillNos = Array.from(new Set(pageMeta.map((m) => m.billNo).filter(Boolean)));

          const needSiblingFetch = !precomputedBillMap && pageBillNos.length > 0;
          const [fetchedPieces, siblingFinRows] = await Promise.all([
            Rental.find({ _id: { $in: pageObjectIds } })
              .select(excludeFields)
              .batchSize(5000)
              .populate({ path: 'item', select: POPULATE_PAGE_ITEM_FIELDS, options: { batchSize: 5000 } })
              .populate({ path: 'customer', select: POPULATE_PAGE_CUST_FIELDS, options: { batchSize: 5000 } })
              .lean(),
            needSiblingFetch
              ? Rental.find(combineMongoFilters(branchFilter, { billNo: { $in: pageBillNos } }))
                  .select('billNo customId status total discount penalty advance securityAmount billSecurityAmount securityReturned securityRefundAmount createdAt')
                  .batchSize(5000)
                  .lean()
              : Promise.resolve([]),
          ]);

          pageRentals = sortRentalsDescendingForPage(fetchedPieces);

          const siblingBillMap = precomputedBillMap || buildBillMapFromRentals(siblingFinRows);
          for (const r of pageRentals) {
            const bKey = getBillKey(r);
            if (!bKey || billFinancials[bKey]) continue;
            const bList = siblingBillMap.get(bKey) || [r];
            billFinancials[bKey] = sanitizeBillFinancials(canFinancial, calculateBillFinancialsServer(bList));
          }
        }
      }

      const totalPages = Math.max(1, Math.ceil(totalCount / limit));
      return res.json({
        rentals: pageRentals,
        pagination: {
          page,
          limit,
          totalCount,
          totalOrders,
          totalPieces,
          totalPages,
          hasMore: page < totalPages,
          viewMode,
        },
        billFinancials,
      });
    }

    // Full collection mode for non-paginated dashboards / calendars / workflows
    // Run rentals, branch items, and branch customers in parallel and map in memory
    // to eliminate sequential Mongoose .populate() round-trips and strip heavy signatures.
    const includeSignature = String(req.query.includeSignature || '').toLowerCase() === 'true';
    const fullListSelect = includeSignature ? excludeFields : `${excludeFields} -signature`;

    const [rentals, branchItems, branchCustomers] = await Promise.all([
      Rental.find(branchFilter)
        .select(fullListSelect)
        .sort({ createdAt: -1 })
        .batchSize(5000)
        .lean(),
      Item.find(branchFilter).select('_id customId name').batchSize(5000).lean(),
      Customer.find(branchFilter).select('_id customId name phone tier').batchSize(5000).lean(),
    ]);

    const itemById = new Map();
    for (let i = 0; i < branchItems.length; i++) {
      const it = branchItems[i];
      itemById.set(String(it._id), it);
    }
    const customerById = new Map();
    for (let i = 0; i < branchCustomers.length; i++) {
      const c = branchCustomers[i];
      customerById.set(String(c._id), c);
    }

    const missingItemIds = [];
    const missingItemSeen = new Set();
    const missingCustomerIds = [];
    const missingCustomerSeen = new Set();

    for (let i = 0; i < rentals.length; i++) {
      const r = rentals[i];
      if (r.item) {
        const key = String(r.item);
        if (!itemById.has(key) && !missingItemSeen.has(key)) {
          missingItemSeen.add(key);
          missingItemIds.push(r.item);
        }
      }
      if (r.customer) {
        const key = String(r.customer);
        if (!customerById.has(key) && !missingCustomerSeen.has(key)) {
          missingCustomerSeen.add(key);
          missingCustomerIds.push(r.customer);
        }
      }
    }

    if (missingItemIds.length > 0 || missingCustomerIds.length > 0) {
      const [extraItems, extraCustomers] = await Promise.all([
        missingItemIds.length > 0
          ? Item.find({ _id: { $in: missingItemIds } }).select('_id customId name').batchSize(5000).lean()
          : Promise.resolve([]),
        missingCustomerIds.length > 0
          ? Customer.find({ _id: { $in: missingCustomerIds } }).select('_id customId name phone tier').batchSize(5000).lean()
          : Promise.resolve([]),
      ]);
      for (let i = 0; i < extraItems.length; i++) {
        itemById.set(String(extraItems[i]._id), extraItems[i]);
      }
      for (let i = 0; i < extraCustomers.length; i++) {
        customerById.set(String(extraCustomers[i]._id), extraCustomers[i]);
      }
    }

    for (let i = 0; i < rentals.length; i++) {
      const r = rentals[i];
      if (r.item) {
        r.item = itemById.get(String(r.item)) || null;
      }
      if (r.customer) {
        r.customer = customerById.get(String(r.customer)) || null;
      }
    }

    res.json(rentals);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/rentals/:id
exports.getRental = async (req, res) => {
  try {
    let query = Rental.findOne({ customId: req.params.id })
      .populate('item', 'customId name designer category subcategory size color pricePerDay quantity status image branch')
      .populate('customer', 'customId name phone email tier branch');

    if (!canAccessRentalFinancials(req)) {
      query = query.select('-rate -discount -penalty -advance -securityAmount -total');
    }

    const rental = await query.lean();
    if (!rental) return res.status(404).json({ error: 'Rental not found' });
    if (!isMultiBranchRole(req.user?.role) && !isSameBranchValue(rental.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    res.json(rental);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/rentals/bill/:billNo - get all items/pieces belonging to a bill
exports.getRentalsByBill = async (req, res) => {
  try {
    const branchAuth = resolveAuthorizedBranch(req.user, req.query.branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const rawBillNo = String(req.params.billNo || '').trim();
    const cleanBillNo = rawBillNo.replace(/^#+/, '');
    const candidateBills = Array.from(
      new Set(
        [rawBillNo, cleanBillNo, `#${cleanBillNo}`, cleanBillNo.toUpperCase(), `#${cleanBillNo.toUpperCase()}`].filter(Boolean)
      )
    );
    const selectExcludeFinancials = '-rate -discount -penalty -advance -securityAmount -total';
    const canFinancial = canAccessRentalFinancials(req);
    const applyBranchScope = Boolean(req.query.branch) || !isMultiBranchRole(req.user?.role);
    const branchFilter = applyBranchScope ? buildBranchFilter(branchAuth.branch) : {};

    let exactQuery = Rental.find(combineMongoFilters(branchFilter, { billNo: { $in: candidateBills } }))
      .populate('item', 'customId name designer category subcategory size color pricePerDay quantity status image branch')
      .populate('customer', 'customId name phone email tier branch')
      .sort({ createdAt: 1, customId: 1 });

    if (!canFinancial) {
      exactQuery = exactQuery.select(selectExcludeFinancials);
    }

    let rentals = await exactQuery.lean();

    if (rentals.length === 0 && cleanBillNo) {
      const escaped = cleanBillNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const billRegex = new RegExp(`^#?${escaped}$`, 'i');
      let fallbackQuery = Rental.find(combineMongoFilters(branchFilter, { billNo: billRegex }))
        .populate('item', 'customId name designer category subcategory size color pricePerDay quantity status image branch')
        .populate('customer', 'customId name phone email tier branch')
        .sort({ createdAt: 1, customId: 1 });

      if (!canFinancial) {
        fallbackQuery = fallbackQuery.select(selectExcludeFinancials);
      }

      rentals = await fallbackQuery.lean();
    }

    res.json(rentals);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

function parseDateTimeHelper(dateVal, timeStr, defaultHour = 0, defaultMin = 0) {
  if (!dateVal) return NaN;
  let year, month, day;

  if (typeof dateVal === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateVal)) {
    const [y, m, d] = dateVal.slice(0, 10).split('-').map(Number);
    year = y;
    month = m - 1;
    day = d;
  } else if (typeof dateVal === 'string' && /^\d{2}\/\d{2}\/\d{4}/.test(dateVal)) {
    const [d, m, y] = dateVal.slice(0, 10).split('/').map(Number);
    year = y;
    month = m - 1;
    day = d;
  } else {
    const dObj = new Date(dateVal);
    if (isNaN(dObj.getTime())) return NaN;
    year = dObj.getFullYear();
    month = dObj.getMonth();
    day = dObj.getDate();
  }

  let hours = defaultHour;
  let minutes = defaultMin;

  if (timeStr && typeof timeStr === 'string' && timeStr.trim()) {
    const cleanTime = timeStr.trim().toLowerCase();
    const isPM = cleanTime.includes('pm');
    const isAM = cleanTime.includes('am');
    const digitsOnly = cleanTime.replace(/[^0-9:]/g, '');
    const timeParts = digitsOnly.split(':');
    if (timeParts.length >= 2) {
      let h = parseInt(timeParts[0], 10);
      let m = parseInt(timeParts[1], 10);
      if (!isNaN(h) && !isNaN(m)) {
        if (isPM && h < 12) h += 12;
        if (isAM && h === 12) h = 0;
        hours = h;
        minutes = m;
      }
    } else if (timeParts.length === 1 && timeParts[0]) {
      let h = parseInt(timeParts[0], 10);
      if (!isNaN(h)) {
        if (isPM && h < 12) h += 12;
        if (isAM && h === 12) h = 0;
        hours = h;
      }
    }
  }

  return new Date(year, month, day, hours, minutes, 0, 0).getTime();
}

// POST /api/rentals - complex: compute total, update item/customer
exports.createRental = async (req, res) => {
  try {
    const {
      itemId,
      customerId,
      billNo,
      address,
      itemNo,
      deliveryDate,
      deliveryTime = '',
      deliveryTimePeriod = '',
      startDate,
      endDate,
      endTime = '',
      endTimePeriod = '',
      rate = 0,
      quantity = 1,
      lostQuantity = 0,
      discount = 0,
      penalty = 0,
      remark = '',
      advance = 0,
      securityAmount = 0,
      billSecurityAmount = 0,
      securityReturned = false,
      securityReturnedAt = null,
      signature = '',
      total,
      status,
      ownerNumber = '',
      instaId = '',
      billMakingDate = null,
      confirmationChecked = false,
      branch = 'Shop 1',
    } = req.body;

    const branchAuth = resolveAuthorizedBranch(req.user, branch);
    if (!branchAuth.allowed) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    const effectiveBranch = branchAuth.branch;

    // Frontend sends lowercase statuses; normalize defensively.
    let normalizedStatus = status;
    if (typeof normalizedStatus === 'string') {
      normalizedStatus = normalizedStatus.toLowerCase();
    }
    if (!normalizedStatus || !Object.values(RentalStatus).includes(normalizedStatus)) {
      // Default to UPCOMING if invalid/missing.
      normalizedStatus = RentalStatus.UPCOMING;
    }

    // Validate references in parallel
    const resolveItemForCreate = async () => {
      let resolved = null;
      const itemCode = (itemNo || itemId || '').toString().trim();
      if (itemCode) {
        resolved = await Item.findOne({ customId: itemCode, ...(effectiveBranch ? { branch: effectiveBranch } : {}) });
        if (!resolved && mongoose.Types.ObjectId.isValid(itemCode)) {
          resolved = await Item.findById(itemCode);
        }
        if (!resolved) {
          const escaped = itemCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          resolved = await Item.findOne({ customId: new RegExp(`^${escaped}$`, 'i'), ...(effectiveBranch ? { branch: effectiveBranch } : {}) });
        }
        if (!resolved) {
          const escaped = itemCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          resolved = await Item.findOne({ customId: new RegExp(`^${escaped}$`, 'i') });
        }
        if (!resolved) {
          resolved = await Item.findOne({ barcode: itemCode });
        }
      }
      if (!resolved && itemId) {
        resolved = await Item.findOne({ customId: itemId });
        if (!resolved && mongoose.Types.ObjectId.isValid(itemId)) {
          resolved = await Item.findById(itemId);
        }
      }
      return resolved;
    };

    const resolveCustomerForCreate = async () => {
      let resolved = await Customer.findOne({ customId: customerId });
      if (!resolved && mongoose.Types.ObjectId.isValid(customerId)) {
        resolved = await Customer.findById(customerId);
      }
      return resolved;
    };

    const [item, customer] = await Promise.all([resolveItemForCreate(), resolveCustomerForCreate()]);
    if (!item) {
      return res.status(404).json({ error: `Item "${itemNo || itemId}" is not present in inventory. Cannot make bill.` });
    }

    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Validate that item is not already booked for overlapping dates & times (unless Safa with stock)
    const isSafa = [item.name, item.category, item.subcategory].filter(Boolean).join(' ').toLowerCase().includes('safa');
    if (!isSafa) {
      const newStartMs = parseDateTimeHelper(deliveryDate || startDate, deliveryTime, 0, 0);
      const newEndMs = parseDateTimeHelper(endDate, endTime, 23, 59);

      const existingRentals = await Rental.find({
        item: item._id,
        status: { $in: [RentalStatus.ACTIVE, RentalStatus.UPCOMING, RentalStatus.OVERDUE] },
      })
        .select('startDate deliveryDate endDate deliveryTime endTime status')
        .lean();

      const hasOverlap = existingRentals.some((r) => {
        const rStartMs = parseDateTimeHelper(r.startDate || r.deliveryDate, r.deliveryTime, 0, 0);
        const rEndMs = parseDateTimeHelper(r.endDate, r.endTime, 23, 59);
        if (isNaN(newStartMs) || isNaN(newEndMs) || isNaN(rStartMs) || isNaN(rEndMs)) return false;
        return newStartMs < rEndMs && newEndMs > rStartMs;
      });

      if (hasOverlap) {
        return res.status(400).json({
          error: `Item "${item.name}" is already booked for the selected dates and time.`,
        });
      }
    }

      let finalSignature = signature || '';
      if (typeof finalSignature === 'string' && finalSignature.startsWith('data:image/')) {
        try {
          finalSignature = await uploadToCloudinary(finalSignature, 'rental_signatures');
        } catch (err) {
          console.warn('[Cloudinary] signature upload error:', err.message);
        }
      }

      const rental = new Rental({
        branch: effectiveBranch,
        item: item._id,
        customer: customer._id,
        billNo,
        address,
        itemNo: item.customId || itemNo,
        deliveryDate: deliveryDate ? new Date(deliveryDate) : null,
        deliveryTime: deliveryTime || '',
        deliveryTimePeriod: deliveryTimePeriod || '',
        startDate: new Date(startDate || deliveryDate),
        endDate: new Date(endDate),
        endTime: endTime || '',
        endTimePeriod: endTimePeriod || '',
        rate: Number(rate) || Number(total) || 0,
        quantity: Math.max(0, Number(quantity) || 1),
        lostQuantity: Math.max(0, Number(lostQuantity) || 0),
        discount: Number(discount) || 0,
        penalty: Number(penalty) || 0,
        remark,
        advance: Number(advance) || 0,
        securityAmount: Number(securityAmount) || 0,
        billSecurityAmount: Number(billSecurityAmount != null ? billSecurityAmount : securityAmount) || 0,
        securityReturned: Boolean(securityReturned),
        securityReturnedAt: securityReturnedAt ? new Date(securityReturnedAt) : null,
        signature: finalSignature,
        total: Number(total) || 0,
        status: normalizedStatus,
        ownerNumber: ownerNumber || '',
        instaId: instaId || '',
        billMakingDate: billMakingDate ? new Date(billMakingDate) : new Date(),
        confirmationChecked: Boolean(confirmationChecked),
      });
      await rental.save();


    // Update item & customer in parallel and reuse hydrated docs instead of extra populate round-trip
    item.timesRented += 1;
    if (normalizedStatus === RentalStatus.ACTIVE) item.status = ItemStatus.RENTED;
    else if (normalizedStatus === RentalStatus.UPCOMING) item.status = ItemStatus.RESERVED;

    customer.rentals += 1;
    customer.totalSpent += Number(total) || 0;

    await Promise.all([item.save(), customer.save()]);
    invalidateItemsCache();

    const populatedRental = rental.toObject();
    populatedRental.item = item.toObject();
    populatedRental.customer = customer.toObject();
    res.status(201).json(sanitizeRentalForRole(populatedRental, canAccessRentalFinancials(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// PATCH /api/rentals/:id
exports.updateRental = async (req, res) => {
  try {
    const userRole = String(req.user?.role || '')
      .trim()
      .toLowerCase();
    if (!userRole) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const explicitSecurityReturned = Object.prototype.hasOwnProperty.call(req.body || {}, 'securityReturned')
      ? Boolean(req.body.securityReturned)
      : undefined;
    const updates = { ...req.body };
    const updateKeys = Object.keys(updates);

    if (typeof updates.remarkConfirmedBy === 'string') {
      updates.remarkConfirmedBy = updates.remarkConfirmedBy.trim();
    }
    if (typeof updates.fittingCompletedBy === 'string') {
      updates.fittingCompletedBy = updates.fittingCompletedBy.trim();
    }
    if (typeof updates.drycleanCompletedBy === 'string') {
      updates.drycleanCompletedBy = updates.drycleanCompletedBy.trim();
    }
    if (typeof updates.drycleanAdminConfirmedBy === 'string') {
      updates.drycleanAdminConfirmedBy = updates.drycleanAdminConfirmedBy.trim();
    }
    if (typeof updates.adminReconfirmedBy === 'string') {
      updates.adminReconfirmedBy = updates.adminReconfirmedBy.trim();
    }
    if (updates.remarkCompleted != null) {
      updates.remarkCompleted = Boolean(updates.remarkCompleted);
    }
    if (updates.fittingCompleted != null) {
      updates.fittingCompleted = Boolean(updates.fittingCompleted);
    }
    if (updates.drycleanCompleted != null) {
      updates.drycleanCompleted = Boolean(updates.drycleanCompleted);
    }
    if (updates.adminReconfirmed != null) {
      updates.adminReconfirmed = Boolean(updates.adminReconfirmed);
    }
    if (updates.adminReconfirmedAt) {
      updates.adminReconfirmedAt = new Date(updates.adminReconfirmedAt);
    }
    if (updates.drycleanAdminConfirmed != null) {
      updates.drycleanAdminConfirmed = Boolean(updates.drycleanAdminConfirmed);
    }
    if (updates.drycleanAdminConfirmedAt) {
      updates.drycleanAdminConfirmedAt = new Date(updates.drycleanAdminConfirmedAt);
    }
    if (updates.securityReturned != null) {
      updates.securityReturned = Boolean(updates.securityReturned);
    }
    if (updates.securityReturnedAt) {
      updates.securityReturnedAt = new Date(updates.securityReturnedAt);
    }
    if (updates.returnedAt) {
      updates.returnedAt = new Date(updates.returnedAt);
    }
    if (updates.billSecurityAmount != null) {
      updates.billSecurityAmount = Number(updates.billSecurityAmount) || 0;
    }

    if (typeof updates.signature === 'string' && updates.signature.startsWith('data:image/')) {
      try {
        updates.signature = await uploadToCloudinary(updates.signature, 'rental_signatures');
      } catch (err) {
        console.warn('[Cloudinary] signature update upload error:', err.message);
      }
    }

    console.info('[rentals] update request', {
      id: req.params.id,
      userRole: userRole || '(missing)',
      updateKeys,
    });

    const allowedEmployeeUpdates = ['remarkCompleted', 'remarkConfirmedBy', 'fittingCompleted', 'fittingCompletedBy', 'drycleanCompleted', 'drycleanCompletedBy'];
    const allowedEmployeeDeliveryUpdates = ['status', 'advance', 'securityReturned', 'securityReturnedAt', 'returnedAt', 'billSecurityAmount', 'securityAmount'];
    const isReadyUpdate = updateKeys.length > 0 && updateKeys.every(update => allowedEmployeeUpdates.includes(update));
    const isDeliveryUpdate = updateKeys.length > 0 && updateKeys.every(update =>
      [...allowedEmployeeUpdates, ...allowedEmployeeDeliveryUpdates].includes(update)
    );

    if (userRole === 'employee') {
      if (!isReadyUpdate && !isDeliveryUpdate) {
        return res.status(403).json({ error: 'Employees can only update rental readiness, fitting completion, dryclean completion, or delivery/return status.' });
      }
      if (updates.remarkCompleted === true && !updates.remarkConfirmedBy) {
        return res.status(400).json({ error: 'Employee name is required to mark a rental as ready.' });
      }
      if (updates.fittingCompleted === true && !updates.fittingCompletedBy) {
        return res.status(400).json({ error: 'Employee name is required to mark fitting as completed.' });
      }
      if (updates.drycleanCompleted === true && !updates.drycleanCompletedBy) {
        return res.status(400).json({ error: 'Employee name is required to mark dryclean as completed.' });
      }
    } else if (!['admin', 'superadmin', 'super_admin', 'reception'].includes(userRole)) {
      return res.status(403).json({ error: 'Admin only' });
    }

    if (updates.adminReconfirmed === true && !updates.adminReconfirmedBy) {
      return res.status(400).json({ error: 'Admin name is required to reconfirm a rental.' });
    }
    if (updates.drycleanAdminConfirmed === true && !updates.drycleanAdminConfirmedBy) {
      return res.status(400).json({ error: 'Admin name is required to confirm dryclean.' });
    }

    if (updates && typeof updates.status === 'string') {
      updates.status = updates.status.toLowerCase();
      if (!Object.values(RentalStatus).includes(updates.status)) {
        delete updates.status;
      }
    }
    if (updates.quantity != null) {
      updates.quantity = Math.max(0, Number(updates.quantity) || 1);
    }
    if (updates.lostQuantity != null) {
      updates.lostQuantity = Math.max(0, Number(updates.lostQuantity) || 0);
    }
    const rental = await Rental.findOne({ customId: req.params.id }).populate('item customer');
    if (!rental) return res.status(404).json({ error: 'Rental not found' });
    if (!isMultiBranchRole(userRole) && !isSameBranchValue(rental.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }

    // Bill-Level Security Refund State Machine (never auto-refunds on final return!)
    const effectiveStatus = updates.status || rental.status;
    if (rental.billNo && (effectiveStatus === RentalStatus.RETURNED || explicitSecurityReturned !== undefined || rental.status === RentalStatus.RETURNED)) {
      const siblingScope = combineMongoFilters(buildBranchFilter(rental.branch || 'Shop 1'), { billNo: rental.billNo });
      const billRentals = await Rental.find(siblingScope);

      // Determine total eligible security deposit for the whole bill
      let billSecurityAmount = 0;
      const withBillSec = billRentals.find((r) => (Number(r.billSecurityAmount) || 0) > 0);
      if (withBillSec) {
        billSecurityAmount = Number(withBillSec.billSecurityAmount) || 0;
      } else {
        billSecurityAmount = billRentals.reduce((sum, r) => sum + (Number(r.securityAmount) || 0), 0);
      }

      // Check whether any sibling items under the bill remain unreturned
      const otherPendingRentals = billRentals.filter((r) =>
        String(r._id) !== String(rental._id) && r.status !== RentalStatus.RETURNED
      );
      const allBillItemsReturned = effectiveStatus === RentalStatus.RETURNED && otherPendingRentals.length === 0;

      if (!allBillItemsReturned) {
        // Partial return or non-returned bill: premature refund is strictly prevented
        updates.securityReturned = false;
        updates.securityReturnedAt = null;
        if (billSecurityAmount > 0 && updates.status === RentalStatus.RETURNED) {
          updates.securityAmount = 0;
          updates.billSecurityAmount = billSecurityAmount;
        }
      } else {
        // All bill items are returned (eligible for explicit refund, never auto-refunded!)
        const alreadyRefundedOnOther = billRentals.some((r) =>
          String(r._id) !== String(rental._id) && Boolean(r.securityReturned)
        );

        if (explicitSecurityReturned === true) {
          if (alreadyRefundedOnOther) {
            // Another piece on this bill already holds the refund; block duplicate refund
            updates.securityReturned = false;
            updates.securityReturnedAt = null;
            updates.securityAmount = 0;
            if (billSecurityAmount > 0) {
              updates.billSecurityAmount = billSecurityAmount;
            }
          } else if (billSecurityAmount <= 0) {
            // Cannot refund zero deposit
            updates.securityReturned = false;
            updates.securityReturnedAt = null;
          } else if (rental.securityReturned) {
            // Idempotent repeat call on already-refunded item: preserve original timestamp & single deposit
            updates.securityReturned = true;
            updates.securityReturnedAt = rental.securityReturnedAt || updates.securityReturnedAt || new Date();
            updates.securityAmount = billSecurityAmount;
            updates.billSecurityAmount = billSecurityAmount;
          } else {
            // Explicit first-time refund after final item return
            updates.securityReturned = true;
            updates.securityReturnedAt = updates.securityReturnedAt || new Date();
            updates.securityAmount = billSecurityAmount;
            updates.billSecurityAmount = billSecurityAmount;

            await Rental.updateMany(
              combineMongoFilters(buildBranchFilter(rental.branch || 'Shop 1'), { billNo: rental.billNo, _id: { $ne: rental._id } }),
              { $set: { securityAmount: 0, securityReturned: false, securityReturnedAt: null, billSecurityAmount } }
            );
          }
        } else if (explicitSecurityReturned === false) {
          // Explicit securityReturned=false MUST remain false!
          updates.securityReturned = false;
          updates.securityReturnedAt = null;
          if (billSecurityAmount > 0) {
            updates.billSecurityAmount = billSecurityAmount;
            if (billRentals.length > 1) {
              updates.securityAmount = 0;
            }
          }
        } else {
          // Final return WITHOUT explicit securityReturned flag: DO NOT auto-refund!
          if (!rental.securityReturned && billSecurityAmount > 0) {
            updates.billSecurityAmount = billSecurityAmount;
          }
          delete updates.securityReturned;
          delete updates.securityReturnedAt;
        }
      }
    } else if (explicitSecurityReturned === true && effectiveStatus !== RentalStatus.RETURNED) {
      // Single non-bill or non-returned item cannot refund prematurely
      updates.securityReturned = false;
      updates.securityReturnedAt = null;
    }

    const oldStatus = rental.status;
    const oldPenalty = rental.penalty || 0;
    const oldItemDoc = rental.item;

    // Date normalization
    if (updates.deliveryDate === '' || updates.deliveryDate === null) {
      updates.deliveryDate = null;
    } else if (updates.deliveryDate) {
      updates.deliveryDate = new Date(updates.deliveryDate);
    }
    if (updates.startDate) {
      updates.startDate = new Date(updates.startDate);
    }
    if (updates.endDate) {
      updates.endDate = new Date(updates.endDate);
    }
    if (updates.billMakingDate === '' || updates.billMakingDate === null) {
      updates.billMakingDate = null;
    } else if (updates.billMakingDate) {
      updates.billMakingDate = new Date(updates.billMakingDate);
    }

    // Resolve Item and Customer references in parallel when updated
    const itemNoCode = updates.itemNo ? String(updates.itemNo).trim() : '';
    const itemIdCode = updates.itemId ? String(updates.itemId).trim() : '';

    const resolveItemForUpdate = async () => {
      if (!itemNoCode && !itemIdCode) return null;
      let resolved = null;
      if (itemNoCode) {
        resolved = await Item.findOne({ customId: new RegExp(`^${itemNoCode}$`, 'i') }).lean();
        if (!resolved && mongoose.Types.ObjectId.isValid(itemNoCode)) {
          resolved = await Item.findById(itemNoCode).lean();
        }
        if (!resolved) {
          resolved = await Item.findOne({ barcode: itemNoCode }).lean();
        }
      }
      if (!resolved && itemIdCode) {
        resolved = await Item.findOne({ customId: new RegExp(`^${itemIdCode}$`, 'i') }).lean();
        if (!resolved && mongoose.Types.ObjectId.isValid(itemIdCode)) {
          resolved = await Item.findById(itemIdCode).lean();
        }
      }
      return resolved;
    };

    const resolveCustomerForUpdate = async () => {
      if (!updates.customerId) return null;
      const rawCustCode = String(updates.customerId).trim();
      let resolved = await Customer.findOne({ customId: new RegExp(`^${rawCustCode}$`, 'i') }).lean();
      if (!resolved && mongoose.Types.ObjectId.isValid(rawCustCode)) {
        resolved = await Customer.findById(rawCustCode).lean();
      }
      return resolved;
    };

    const [newItem, newCustomer] = await Promise.all([resolveItemForUpdate(), resolveCustomerForUpdate()]);

    if (newItem) {
      rental.item = newItem._id;
      rental.itemNo = newItem.customId || updates.itemNo;
    } else if (itemNoCode || itemIdCode) {
      return res.status(404).json({ error: `Item "${itemNoCode || itemIdCode}" is not present in inventory. Cannot update rental.` });
    }

    if (newCustomer) {
      rental.customer = newCustomer._id;
    }

    // Remove virtual non-schema keys so Object.assign does not corrupt document
    delete updates.itemId;
    delete updates.customerId;
    delete updates.item;
    delete updates.customer;

    Object.assign(rental, updates);

    // If item was changed to a different item, update availability of old and new item
    if (newItem && oldItemDoc && String(newItem._id) !== String(oldItemDoc._id)) {
      try {
        const otherOpenForOld = await Rental.findOne({
          _id: { $ne: rental._id },
          item: oldItemDoc._id,
          status: { $in: [RentalStatus.ACTIVE, RentalStatus.UPCOMING, RentalStatus.OVERDUE] },
        });
        if (!otherOpenForOld) {
          await Item.findByIdAndUpdate(oldItemDoc._id, { status: ItemStatus.AVAILABLE });
        }
        if ([RentalStatus.ACTIVE, RentalStatus.OVERDUE].includes(rental.status)) {
          await Item.findByIdAndUpdate(newItem._id, { status: ItemStatus.RENTED });
        } else if (rental.status === RentalStatus.UPCOMING) {
          await Item.findByIdAndUpdate(newItem._id, { status: ItemStatus.RESERVED });
        }
      } catch (err) {
        console.error('[rentals] error updating item statuses on item change', err);
      }
    }

    // If an employee marked dryclean completed, set item status to CLEANING only if rental is not returned
    const effectiveRentalStatus = updates.status || rental.status;
    if (updates.drycleanCompleted === true && rental.item && effectiveRentalStatus !== RentalStatus.RETURNED) {
      try {
        await Item.findByIdAndUpdate(rental.item, { status: ItemStatus.CLEANING });
      } catch (err) {
        console.error('[rentals] failed to set item status to CLEANING', err);
      }
    }

    // If admin confirmed dryclean, mark item available
    if (updates.drycleanAdminConfirmed === true && rental.item) {
      try {
        await Item.findByIdAndUpdate(rental.item, { status: ItemStatus.AVAILABLE });
      } catch (err) {
        console.error('[rentals] failed to set item status to AVAILABLE after dryclean confirm', err);
      }
    }

    if (updates.penalty != null && rental.customer) {
      const penaltyDelta = Number(updates.penalty) - Number(oldPenalty);
      if (!Number.isNaN(penaltyDelta) && penaltyDelta !== 0) {
        rental.customer.totalSpent += penaltyDelta;
        await rental.customer.save();
      }
    }

    if (rental.item && (updates.status || effectiveRentalStatus === RentalStatus.RETURNED)) {
      try {
        const itemToUpdate = await Item.findById(rental.item);
        if (itemToUpdate) {
          const currentStatusToCheck = updates.status || rental.status;
          if ([RentalStatus.ACTIVE, RentalStatus.OVERDUE].includes(currentStatusToCheck)) {
            itemToUpdate.status = ItemStatus.RENTED;
          } else if (currentStatusToCheck === RentalStatus.UPCOMING) {
            itemToUpdate.status = ItemStatus.RESERVED;
          } else if (currentStatusToCheck === RentalStatus.RETURNED) {
            const otherOpenRental = await Rental.findOne({
              _id: { $ne: rental._id },
              item: itemToUpdate._id,
              status: { $in: [RentalStatus.ACTIVE, RentalStatus.OVERDUE, RentalStatus.UPCOMING] },
            }).sort({ createdAt: -1 });

            if (otherOpenRental?.status === RentalStatus.ACTIVE || otherOpenRental?.status === RentalStatus.OVERDUE) {
              itemToUpdate.status = ItemStatus.RENTED;
            } else if (otherOpenRental?.status === RentalStatus.UPCOMING) {
              itemToUpdate.status = ItemStatus.RESERVED;
            } else {
              itemToUpdate.status = ItemStatus.AVAILABLE;
            }
          }
          await itemToUpdate.save();
        }
      } catch (err) {
        console.error('[rentals] failed to update item status on rental status change', err);
      }
    }

    await rental.save();
    invalidateItemsCache();
    const populatedRental = await Rental.findById(rental._id).populate('item customer');
    console.info('[rentals] update successful', { id: rental._id, billNo: rental.billNo, status: rental.status });
    res.json(sanitizeRentalForRole(populatedRental, canAccessRentalFinancials(req)));
  } catch (err) {
    console.error('[rentals] update error', { id: req.params.id, error: err.message });
    res.status(400).json({ error: err.message });
  }
};

// DELETE /api/rentals/:id
exports.deleteRental = async (req, res) => {
  try {
    // Find and populate to update counters if needed
    const rental = await Rental.findOne({ customId: req.params.id }).populate('item customer');
    if (!rental) return res.status(404).json({ error: 'Rental not found' });
    if (!isMultiBranchRole(req.user?.role) && !isSameBranchValue(rental.branch, req.user?.branch)) {
      return res.status(403).json({ error: 'Branch access denied' });
    }
    
    // Rollback counters and restore item availability when no open rentals remain.
    if (rental.item) {
      rental.item.timesRented = Math.max(0, rental.item.timesRented - 1);
      const remainingOpenRental = await Rental.findOne({
        _id: { $ne: rental._id },
        item: rental.item._id,
        status: { $in: [RentalStatus.ACTIVE, RentalStatus.UPCOMING] }
      });

      if (!remainingOpenRental) {
        rental.item.status = ItemStatus.AVAILABLE;
      } else if (remainingOpenRental.status === RentalStatus.ACTIVE) {
        rental.item.status = ItemStatus.RENTED;
      } else {
        rental.item.status = ItemStatus.RESERVED;
      }

      await rental.item.save();
    }
    if (rental.customer) {
      rental.customer.rentals = Math.max(0, rental.customer.rentals - 1);
      rental.customer.totalSpent = Math.max(0, rental.customer.totalSpent - rental.total);
      await rental.customer.save();
    }
    
    if (rental.signature) {
      deleteFromCloudinary(rental.signature).catch((e) =>
        console.warn('[Cloudinary] deleteRental signature error:', e.message)
      );
    }
    
    await Rental.findOneAndDelete({ customId: req.params.id });
    invalidateItemsCache();
    res.json({ message: 'Rental deleted' });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
