const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true, unique: true, index: true },
    email: { type: String, trim: true, unique: true, sparse: true },

    passwordHash: { type: String, required: true },
    rawPassword: { type: String },

    role: {
      type: String,
      enum: ['admin', 'employee', 'reception', 'superadmin', 'super_admin'],
      default: 'employee',
      index: true,
    },

    status: {
      type: String,
      enum: ['pending', 'active', 'disabled'],
      default: 'pending',
      index: true,
    },

    branch: {
      type: String,
      default: 'Shop 1',
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('User', userSchema);
