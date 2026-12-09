const mongoose = require('mongoose');

const sessionSchema = new mongoose.Schema(
  {
    jti: { type: String, required: true, unique: true, index: true },
    csrfToken: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    role: {
      type: String,
      enum: ['admin', 'employee', 'reception', 'superadmin', 'super_admin'],
      required: true,
    },
    branch: { type: String, default: 'Shop 1' },
    isBootstrap: { type: Boolean, default: false },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('Session', sessionSchema);
