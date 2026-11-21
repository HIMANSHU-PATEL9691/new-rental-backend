const mongoose = require('mongoose');
const Rental = require('../models/Rental');
const Item = require('../models/Item');
const Customer = require('../models/Customer');
const { RentalStatus, ItemStatus } = require('../types');
const { invalidateItemsCache } = require('./itemController');
const { uploadToCloudinary } = require('../utils/cloudinary');

function canAccessRentalFinancials(req) {
  const role = String(req.get('x-user-role') || req.headers['x-user-role'] || '')
    .trim()
    .toLowerCase();
  return ['admin', 'superadmin', 'super_admin', 'reception', 'employee'].includes(role);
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

// GET /api/rentals
exports.getRentals = async (req, res) => {
  try {
    const targetBranch = req.query.branch || 'Shop 1';
    const filter = {};
    if (targetBranch === 'Shop 1') {
      filter.$or = [{ branch: 'Shop 1' }, { branch: { $exists: false } }, { branch: null }, { branch: '' }];
    } else {
      filter.branch = targetBranch;
    }
    let query = Rental.find(filter)
      .populate('item', 'customId name designer category subcategory size color pricePerDay quantity status image branch')
      .populate('customer', 'customId name phone email tier branch')
      .sort({ createdAt: -1 });

    if (!canAccessRentalFinancials(req)) {
      query = query.select('-rate -discount -penalty -advance -securityAmount -total');
    }

    const rentals = await query.lean();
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
    res.json(rental);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/rentals/bill/:billNo - get all items/pieces belonging to a bill
exports.getRentalsByBill = async (req, res) => {
  try {
    const rawBillNo = String(req.params.billNo || '').trim();
    const cleanBillNo = rawBillNo.replace(/^#+/, '');
    const billRegex = new RegExp(`^#?${cleanBillNo}$`, 'i');
    let query = Rental.find({ billNo: billRegex })
      .populate('item', 'customId name designer category subcategory size color pricePerDay quantity status image branch')
      .populate('customer', 'customId name phone email tier branch')
      .sort({ createdAt: 1, customId: 1 });

    if (!canAccessRentalFinancials(req)) {
      query = query.select('-rate -discount -penalty -advance -securityAmount -total');
    }

    const rentals = await query.lean();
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

    // Frontend sends lowercase statuses; normalize defensively.
    let normalizedStatus = status;
    if (typeof normalizedStatus === 'string') {
      normalizedStatus = normalizedStatus.toLowerCase();
    }
    if (!normalizedStatus || !Object.values(RentalStatus).includes(normalizedStatus)) {
      // Default to UPCOMING if invalid/missing.
      normalizedStatus = RentalStatus.UPCOMING;
    }

    // Validate references
    let item = null;
    const itemCode = (itemNo || itemId || '').toString().trim();
    if (itemCode) {
      item = await Item.findOne({ customId: new RegExp(`^${itemCode}$`, 'i') });
      if (!item && mongoose.Types.ObjectId.isValid(itemCode)) {
        item = await Item.findById(itemCode);
      }
      if (!item) {
        item = await Item.findOne({ barcode: itemCode });
      }
    }
    if (!item && itemId) {
      item = await Item.findOne({ customId: itemId });
      if (!item && mongoose.Types.ObjectId.isValid(itemId)) {
        item = await Item.findById(itemId);
      }
    }
    if (!item) {
      return res.status(404).json({ error: `Item "${itemNo || itemId}" is not present in inventory. Cannot make bill.` });
    }

    const customer = await Customer.findOne({ customId: customerId }) || (mongoose.Types.ObjectId.isValid(customerId) ? await Customer.findById(customerId) : null);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Validate that item is not already booked for overlapping dates & times (unless Safa with stock)
    const isSafa = [item.name, item.category, item.subcategory].filter(Boolean).join(' ').toLowerCase().includes('safa');
    if (!isSafa) {
      const newStartMs = parseDateTimeHelper(deliveryDate || startDate, deliveryTime, 0, 0);
      const newEndMs = parseDateTimeHelper(endDate, endTime, 23, 59);

      const existingRentals = await Rental.find({
        item: item._id,
        status: { $in: [RentalStatus.ACTIVE, RentalStatus.UPCOMING, RentalStatus.OVERDUE] },
      });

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
        branch: branch || 'Shop 1',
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


    // Update item
    item.timesRented += 1;
    if (normalizedStatus === RentalStatus.ACTIVE) item.status = ItemStatus.RENTED;
    else if (normalizedStatus === RentalStatus.UPCOMING) item.status = ItemStatus.RESERVED;
    await item.save();
    invalidateItemsCache();

    // Update customer
    customer.rentals += 1;
    customer.totalSpent += Number(total) || 0;
    await customer.save();

    const populatedRental = await Rental.findById(rental._id).populate('item customer');
    res.status(201).json(sanitizeRentalForRole(populatedRental, canAccessRentalFinancials(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// PATCH /api/rentals/:id
exports.updateRental = async (req, res) => {
  try {
    const userRole = String(req.get('x-user-role') || req.headers['x-user-role'] || '')
      .trim()
      .toLowerCase();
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

    // Bill-Level Refund Logic for multiple items under the same bill
    if (rental.billNo && (updates.status === RentalStatus.RETURNED || (rental.status === RentalStatus.RETURNED && updates.securityReturned != null))) {
      const billRentals = await Rental.find({ billNo: rental.billNo });

      // Determine total eligible security deposit for the whole bill
      let billSecurityAmount = 0;
      const withBillSec = billRentals.find((r) => (Number(r.billSecurityAmount) || 0) > 0);
      if (withBillSec) {
        billSecurityAmount = Number(withBillSec.billSecurityAmount) || 0;
      } else {
        billSecurityAmount = billRentals.reduce((sum, r) => sum + (Number(r.securityAmount) || 0), 0);
      }

      // Check whether any other items under that bill are still pending return
      const otherPendingRentals = billRentals.filter((r) => 
        String(r._id) !== String(rental._id) && r.status !== RentalStatus.RETURNED
      );

      if (otherPendingRentals.length > 0) {
        // Condition 3: If items remain pending, do not process the security refund!
        updates.securityReturned = false;
        updates.securityReturnedAt = null;
        updates.securityAmount = 0;
        if (billSecurityAmount > 0) {
          updates.billSecurityAmount = billSecurityAmount;
        }
      } else {
        // Condition 4: Current return completes the bill's final outstanding item return!
        // Condition 5: Prevent duplicate refund transactions if return action is repeated
        const alreadyRefundedOnOther = billRentals.some((r) => 
          String(r._id) !== String(rental._id) && Boolean(r.securityReturned)
        );

        if (!alreadyRefundedOnOther && !rental.securityReturned) {
          // Process the full eligible security refund exactly once on this final item
          if (billSecurityAmount > 0) {
            updates.securityReturned = true;
            updates.securityReturnedAt = updates.securityReturnedAt || new Date();
            updates.securityAmount = billSecurityAmount;
            updates.billSecurityAmount = billSecurityAmount;

            // Clear security amounts and flags from all other items under this bill
            await Rental.updateMany(
              { billNo: rental.billNo, _id: { $ne: rental._id } },
              { $set: { securityAmount: 0, securityReturned: false, billSecurityAmount: billSecurityAmount } }
            );
          }
        } else if (alreadyRefundedOnOther) {
          // Security was already refunded on another item in this bill; prevent duplicate refund
          updates.securityReturned = false;
          updates.securityAmount = 0;
          if (billSecurityAmount > 0) {
            updates.billSecurityAmount = billSecurityAmount;
          }
        }
      }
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

    // Resolve Item reference when itemId or itemNo is updated
    let newItem = null;
    const itemNoCode = updates.itemNo ? String(updates.itemNo).trim() : '';
    const itemIdCode = updates.itemId ? String(updates.itemId).trim() : '';

    if (itemNoCode) {
      newItem = await Item.findOne({ customId: new RegExp(`^${itemNoCode}$`, 'i') });
      if (!newItem && mongoose.Types.ObjectId.isValid(itemNoCode)) {
        newItem = await Item.findById(itemNoCode);
      }
      if (!newItem) {
        newItem = await Item.findOne({ barcode: itemNoCode });
      }
    }
    if (!newItem && itemIdCode) {
      newItem = await Item.findOne({ customId: new RegExp(`^${itemIdCode}$`, 'i') });
      if (!newItem && mongoose.Types.ObjectId.isValid(itemIdCode)) {
        newItem = await Item.findById(itemIdCode);
      }
    }

    if (newItem) {
      rental.item = newItem._id;
      rental.itemNo = newItem.customId || updates.itemNo;
    } else if (itemNoCode || itemIdCode) {
      return res.status(404).json({ error: `Item "${itemNoCode || itemIdCode}" is not present in inventory. Cannot update rental.` });
    }

    // Resolve Customer reference when customerId is updated
    if (updates.customerId) {
      const rawCustCode = String(updates.customerId).trim();
      let newCustomer = await Customer.findOne({ customId: new RegExp(`^${rawCustCode}$`, 'i') });
      if (!newCustomer && mongoose.Types.ObjectId.isValid(rawCustCode)) {
        newCustomer = await Customer.findById(rawCustCode);
      }
      if (newCustomer) {
        rental.customer = newCustomer._id;
      }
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
