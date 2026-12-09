const mongoose = require('mongoose');
const { getNextSequence, generateId } = require('../utils/counterModel');
const { RentalStatus } = require('../types');
const Item = require('./Item');
const Customer = require('./Customer');

const rentalSchema = new mongoose.Schema({
  customId: { type: String, required: true, unique: true },
  item: { type: mongoose.Schema.Types.ObjectId, ref: 'Item', required: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
  itemNo: { type: String, default: '' },
  billNo: { type: String, default: '' },
  address: { type: String, default: '' },
  deliveryDate: { type: Date, default: null },
  deliveryTime: { type: String, default: '' },
  deliveryTimePeriod: { type: String, enum: ['Morning', 'Afternoon', 'Evening', 'Night', ''], default: '' },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  endTime: { type: String, default: '' },
  endTimePeriod: { type: String, enum: ['Morning', 'Afternoon', 'Evening', 'Night', ''], default: '' },
  rate: { type: Number, default: 0, min: 0 },
  quantity: { type: Number, default: 1, min: 0 },
  lostQuantity: { type: Number, default: 0, min: 0 },
  discount: { type: Number, default: 0, min: 0 },
  penalty: { type: Number, default: 0, min: 0 },
  remark: { type: String, default: '' },
  remarkCompleted: { type: Boolean, default: false },
  remarkConfirmedBy: { type: String, default: '' },
  fittingCompleted: { type: Boolean, default: false },
  fittingCompletedBy: { type: String, default: '' },
  // Dryclean workflow
  drycleanCompleted: { type: Boolean, default: false },
  drycleanCompletedBy: { type: String, default: '' },
  drycleanAdminConfirmed: { type: Boolean, default: false },
  drycleanAdminConfirmedBy: { type: String, default: '' },
  drycleanAdminConfirmedAt: { type: Date, default: null },
  adminReconfirmed: { type: Boolean, default: false },
  adminReconfirmedBy: { type: String, default: '' },
  adminReconfirmedAt: { type: Date, default: null },
  advance: { type: Number, default: 0, min: 0 },
  securityAmount: { type: Number, default: 0, min: 0 },
  billSecurityAmount: { type: Number, default: 0, min: 0 },
  securityReturned: { type: Boolean, default: false },
  securityReturnedAt: { type: Date, default: null },
  signature: { type: String, default: '' },
  returnedAt: { type: Date, default: null },
  total: { type: Number, required: true, min: 0 },
  status: { 
    type: String, 
    enum: Object.values(RentalStatus),
    default: RentalStatus.UPCOMING 
  },
  ownerNumber: { type: String, default: '' },
  instaId: { type: String, default: '' },
  billMakingDate: { type: Date, default: Date.now },
  confirmationChecked: { type: Boolean, default: false },
  branch: { type: String, default: 'Shop 1', index: true }
}, {
  timestamps: true
});

rentalSchema.index({ branch: 1, createdAt: -1 });
rentalSchema.index({ startDate: 1, endDate: 1 });
rentalSchema.index({ status: 1 });
rentalSchema.index({ billNo: 1, createdAt: 1 });
rentalSchema.index({ item: 1, status: 1 });
rentalSchema.index({ customer: 1 });

rentalSchema.pre('validate', async function(next) {
  if (!this.customId) {
    const seq = await getNextSequence('R');
    this.customId = generateId('R', seq);
  }
  next();
});

module.exports = mongoose.model('Rental', rentalSchema);
