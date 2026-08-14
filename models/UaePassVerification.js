const mongoose = require('mongoose');

const uaePassVerificationSchema = new mongoose.Schema(
  {
    emiratesId: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    name: {
      type: String,
      default: '',
      trim: true,
    },
    email: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    phone: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['verified'],
      default: 'verified',
    },
    sourceUrl: {
      type: String,
      default: '',
      trim: true,
    },
    verifiedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    metadata: {
      type: Object,
      default: {},
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('UaePassVerification', uaePassVerificationSchema);
