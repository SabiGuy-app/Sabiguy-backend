const mongoose = require('mongoose');

const ninDetailSchema = new mongoose.Schema({
  first_name: String,
  last_name: String,
  middle_name: String,
  phone_number: String,
  date_of_birth: String,
  gender: String,
  photo: String,
  nin: String,
}, { _id: false });

const serviceUserSchema = new mongoose.Schema({
  email: {
    type: String,
    unique: true,
    sparse: true,
    lowercase: true,
    trim: true,
  },
  phoneNumber: { type: String, unique: true, sparse: true, trim: true },
  password: { type: String, required: false },
  createdAt: { type: Date, default: Date.now },
  isActive: { type: Boolean, default: true },
  deactivatedAt: { type: Date, default: null },
  isDeleted: { type: Boolean, default: false },
  deletedAt: { type: Date, default: null },
  emailVerified: { type: Boolean, default: false },
  ninSlip: { type: String },
  nin: { type: String, select: false },
  ninImage: { type: String, default: null },
  ninDetails: { type: [ninDetailSchema], default: [], select: false },
  ninVerificationAttempted: { type: Boolean, default: false, select: false },
  ninVerificationInProgress: { type: Boolean, default: false, select: false },
  ninVerificationStartedAt: { type: Date, default: null, select: false },
  ninReverificationAttempts: { type: Number, default: 0, select: false },
  ninReverificationLocked: { type: Boolean, default: false, select: false },
  ninVerified: { type: Boolean, default: false },
  ninVerifiedAt: { type: Date, default: null },
  facialCapture: { type: String, default: null },
  kycCompleted: { type: Boolean, default: false },
  kycVerified: { type: Boolean, default: false },
  kycVerifiedAt: { type: Date, default: null },
  kycVerifiedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    email: { type: String },
    fullName: { type: String },
  },
  kycVerificationNote: { type: String },
  kycRejected: { type: Boolean, default: false },
  kycRejectedAt: { type: Date, default: null },
  kycRejectedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    email: { type: String },
    fullName: { type: String },
  },
  kycRejectionReason: { type: String },
  kycRejectionNote: { type: String },
  kycLevel: { type: Number, default: 0 },

  otp: { type: String },
  accountDeletionOtp: { type: String },
  accountDeletionOtpExpiresAt: { type: Date },
  accountDeletionOtpVerified: { type: Boolean, default: false },
  otpExpiresAt: {
    type: Date,
  },
  lastVerificationOtpSentAt: {
    type: Date,
    default: null,
  },
  lastResetOtpSentAt: {
    type: Date,
    default: null,
  },
  isGoogleUser: { type: Boolean, default: false },
  googleId: String,
  isAppleUser: { type: Boolean, default: false },
  appleId: String,
  authMethods: [{ type: String, enum: ['email', 'google', 'apple'] }],
  profilePicture: { type: String, default: null },
  rating: {
    average: { type: Number, default: 0 },
    count: { type: Number, default: 0 },
  },
  reviews: [
    {
      bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
      providerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
      providerName: { type: String },
      providerAvatar: { type: String },
      score: { type: Number },
      review: { type: String },
      serviceType: { type: String },
      ratedAt: { type: Date, default: Date.now },
    },
  ],
  refreshToken: { type: String },
  refreshTokenExpiresAt: { type: Date },
  role: {
    type: String,
    enum: ['buyer'],
    default: 'buyer',
  },
  fcmToken: {
    type: String,
    select: false, // Don't return in normal queries for security
  },
  device: {
    type: {
      type: String,
      enum: ['ios', 'android', 'web', 'unknown'],
    },
    id: String,
    updatedAt: Date,
  },
  resetOtp: { type: String },
  resetOtpExpires: { type: Date },
  emailVerificationExpires: { type: Date },
  fullName: { type: String },
  firstRideDiscountUsed: { type: Number, default: 0 },
  isNewUser: { type: Boolean, default: true },
  dateOfBirth: { type: String },
  gender: { type: String },
  city: { type: String },
  files: [{ type: mongoose.Schema.Types.ObjectId, ref: 'File' }],
  allowSystem: {
    type: Boolean,
    default: false,
  },
  currentLocation: {
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point',
    },
    coordinates: {
      type: [Number], // [longitude, latitude]
      index: '2dsphere',
      default: [0, 0],
    },
    address: String, // Optional
    addressCoordinates: {
      type: [Number], // [longitude, latitude] where address was resolved
      default: undefined,

    },
  },

  notificationPreferences: {
    bookings: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: true },
      types: {
        type: [String],
        default: [],
      },
    },
    jobCompleted: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: true },
      types: {
        type: [String],
        default: [],
      },
    },
    chatMessages: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: false },
      types: { type: [String], default: [] },
    },
    walletPayments: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: true },
      types: {
        type: [String],
        default: [],
      },
    },
    promotions: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: false },
      types: { type: [String], default: [] },
    },
  },
});

module.exports = mongoose.model('Buyer', serviceUserSchema);
