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

const businessSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    signupPlatform: {
      type: String,
      enum: ['web', 'android', 'ios', 'mobile', 'unknown'],
      default: 'unknown',
    },
    phoneNumber: { type: String, unique: true, sparse: true, trim: true },
    password: { type: String, required: false },
    createdAt: { type: Date, default: Date.now },
    isActive: { type: Boolean, default: true },
    deactivatedAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    convertedToIndividual: { type: Boolean, default: false },
    emailVerified: { type: Boolean, default: false },
    otp: { type: String },
    otpExpiresAt: { type: Date },
    resetOtp: { type: String },
    isGoogleUser: { type: Boolean, default: false },
    googleId: String,
    isAppleUser: { type: Boolean, default: false },
    appleId: String,
    accountDeletionOtp: { type: String },
    accountDeletionOtpExpiresAt: { type: Date },
    accountDeletionOtpVerified: { type: Boolean, default: false },
    authMethods: [{ type: String, enum: ['email', 'google', 'apple'] }],
    profilePicture: { type: String, default: null },
    lastVerificationOtpSentAt: { type: Date, default: null },
    refreshToken: { type: String },
    refreshTokenExpiresAt: { type: Date },
    resetOtpExpires: { type: Date },
    lastResetOtpSentAt: { type: Date, default: null },
    emailVerificationExpires: { type: Date },
    fullName: { type: String },
    dateOfBirth: { type: String },
    accountType: {
      type: String,
      enum: ['individual', 'business'],
      required: true,
    },
    BusinessName: { type: String },
    regNumber: { type: String },
    BusinessAddress: { type: String },
    currentLocation: {
      type: {
        type: String,
        enum: ['Point'],
      },
      coordinates: {
        type: [Number],
      },
      address: { type: String },
      addressCoordinates: {
        type: [Number], // [longitude, latitude] where address was resolved
        default: undefined,
      },
    },
    lastLocationUpdate: { type: Date, default: Date.now },
    // Presence for fast-booking search. `isOnline` flips on with every
    // heartbeat (location ping) and off on socket disconnect; `lastSeenAt`
    // covers disconnects that never reach the server.
    isOnline: { type: Boolean, default: false },
    lastSeenAt: { type: Date, default: null },
    availability: {
      isAvailable: { type: Boolean, default: false },
      lastUpdated: { type: Date, default: null },
    },
    rating: {
      average: { type: Number, default: 0 },
      count: { type: Number, default: 0 },
    },
    cacFile: { type: String },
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
    cityOfOperation: { type: String },
    businessCategory: { type: String, required: false, default: null },
    businessPhotos: [{ type: String }],
    service: [
      {
        serviceName: { type: String },
        duration: { type: String },
        pricingModel: {
          walk_in: { type: Number },
          provider_address: { type: Number },
          customer_address: { type: Number },
        },
        fixedPrice: { type: Number },
      },
    ],
    availableDays: [{ type: String }],
    businessHours: {
      start: { type: String },
      end: { type: String },
    },
    availableDays: [{ type: String }],
    servicePlace: [{ type: String }],
    studioImages: [
      {
        pictures: [{ type: String }],
        videos: [{ type: String }],
      },
    ],
    vehicles: [
      {
        name: { type: String },
        plateNumber: { type: String },
        type: { type: String },
        image: { type: String },
      },
    ],
    drivers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Provider',
      },
    ],
    role: {
      type: String,
      enum: ['businessOwner'],
      default: 'businessOwner',
    },
    fcmToken: {
      type: String,
      select: false,
    },
    notificationPreferences: {
      bookings: {
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: true },
        types: { type: [String], default: [] },
      },
      jobCompleted: {
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: true },
        types: { type: [String], default: [] },
      },
      chatMessages: {
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: false },
        types: { type: [String], default: [] },
      },
      walletPayments: {
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: true },
        types: { type: [String], default: [] },
      },
      promotions: {
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: false },
        types: { type: [String], default: [] },
      },
    },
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
    kycBonusAmount: {
      type: Number,
      default: 0,
    },
    kycBonusCreditedAt: {
      type: Date,
      default: null,
    },
    kycLevel: { type: Number, default: 0 },
    currency: { type: String, default: 'NGN' },
    timezone: { type: String, default: 'Africa/Lagos' },
    weekStarts: { type: String, default: 'Monday' },
    payoutAccount: {
      bankName: { type: String },
      bankCode: { type: String },
      accountNumber: { type: String },
      accountName: { type: String },
      paystackRecipientCode: { type: String, default: null },
      taxId: { type: String },
      verified: { type: Boolean, default: false },
    },
    payoutSchedule: {
      automatic: { type: Boolean, default: false },
      day: { type: String, default: 'Friday' },
      minimumThreshold: { type: Number, default: 0 },
    },
  },
  {
    timestamps: true,
  },
);

businessSchema.index({ currentLocation: '2dsphere' });

module.exports = mongoose.model('Business', businessSchema);
