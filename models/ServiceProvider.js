const mongoose = require("mongoose");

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

const serviceProviderSchema = new mongoose.Schema(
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
      enum: ["web", "android", "ios", "mobile", "unknown"],
      default: "unknown",
    },
    phoneNumber: { type: String, unique: true, sparse: true, trim: true },
    password: { type: String, required: false },
    createdAt: { type: Date, default: Date.now },
    isActive: { type: Boolean, default: true },
    deactivatedAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    emailVerified: { type: Boolean, default: false },
    otp: { type: String },
    otpExpiresAt: { type: Date },
    lastVerificationOtpSentAt: { type: Date, default: null },
    resetOtp: { type: String },
    accountDeletionOtp: { type: String },
    accountDeletionOtpExpiresAt: { type: Date },
    accountDeletionOtpVerified: { type: Boolean, default: false },
    isGoogleUser: { type: Boolean, default: false },
    googleId: String,
    isAppleUser: { type: Boolean, default: false },
    appleId: String,
    authMethods: [{ type: String, enum: ["email", "google", "apple"] }],
    refreshToken: { type: String },
    refreshTokenExpiresAt: { type: Date },
    resetOtpExpires: { type: Date },
    lastResetOtpSentAt: { type: Date, default: null },
    emailVerificationExpires: { type: Date },
    fullName: { type: String },
    profilePicture: {
      type: String,
      default: null,
    },

    role: {
      type: String,
      enum: ["provider"],
      default: "provider",
    },
    invitedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      default: null,
    },
    // lastName: { type: String},
    dateOfBirth: { type: String },
    gender: { type: String },
    city: { type: String },
    address: { type: String },
    accountType: { type: String },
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
    jobTitle: { type: String },
    accountNumber: { type: String },
    bankName: { type: String },
    bankCode: { type: String },
    accountName: { type: String },
    verifyOnly: { type: String },
    BusinessName: { type: String },
    regNumber: { type: String },
    BusinessAddress: { type: String },
    cacFile: { type: String },
    driverLicenseNumber: { type: String },
    vehicleProductionYear: { type: String },
    job: [
      {
        service: { type: String },
        title: { type: String },
        tagLine: { type: String },
        startingPrice: { type: String },
      },
    ],

    service: [
      {
        serviceName: { type: String },
        description: { type: String },
        duration: { type: String },
        subServices: [
          {
            subService: { type: String },
            duration: { type: String },
            description: { type: String },
            pricingModel: {
              walk_in: { type: Number },
              provider_address: { type: Number },
              customer_address: { type: Number },
            },
          },
        ],
        pricingModel: {
          walk_in: { type: Number },
          provider_address: { type: Number },
          customer_address: { type: Number },
        },
        fixedPrice: { type: Number },
      },
    ],
   facialCapture: { type: String, default: null },
    profilePicture: { type: String, default: null },
    yearsOfExperience: { type: Number },
    availableDays: [{ type: String }],
    servicePlace: [{ type: String }],
    businessHours: {
      start: { type: String },
      end: { type: String },
    },
    availableDays: [{ type: String }],
    workVisuals: [
      {
        pictures: [{ type: String }],
        videos: [{ type: String }],
      },
    ],
    vehicleColor: { type: String },
    vehicleRegNo: { type: String },
    vehicleName: { type: String },
    fcmToken: {
      type: String,
      select: false,
    },
    device: {
      type: {
        type: String,
        enum: ["ios", "android", "web", "unknown"],
      },
      id: String,
      updatedAt: Date,
    },
    radius: { type: Number },
    allowAnywhere: { type: Boolean, default: false },

    files: [{ type: mongoose.Schema.Types.ObjectId, ref: "File" }],

    currentLocation: {
      type: {
        type: String,
        enum: ["Point"],
      },
      coordinates: {
        type: [Number], // [longitude, latitude]
        // Used by legacy $near queries on currentLocation.coordinates.
        // The root currentLocation 2dsphere index below is used by $geoNear.
        index: "2dsphere",
      },
      address: String, // Optional
      addressCoordinates: {
        type: [Number], // [longitude, latitude] where address was resolved
        default: undefined,
      },
    },

    lastLocationUpdate: {
      type: Date,
      default: Date.now,
    },

    isOnline: {
      type: Boolean,
      default: false,
    },

    availability: {
      isAvailable: {
        type: Boolean,
        default: false,
      },
      lastUpdated: Date,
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

    // Pricing

    // Ratings
    rating: {
      average: {
        type: Number,
        default: 0,
      },
      count: {
        type: Number,
        default: 0,
      },
    },
    reviews: [
      {
        bookingId: { type: mongoose.Schema.Types.ObjectId, ref: "Booking" },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "ServiceUser" },
        userName: { type: String },
        userAvatar: { type: String },
        score: { type: Number },
        review: { type: String },
        serviceType: { type: String },
        ratedAt: { type: Date, default: Date.now },
      },
    ],

    paystackRecipientCode: String,

    completedJobs: {
      type: Number,
      default: 0,
    },
    kycCompleted: { type: Boolean, default: false },
    kycVerified: { type: Boolean, default: false },
    kycVerifiedAt: { type: Date, default: null },
    kycVerifiedBy: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Admin" },
      email: { type: String },
      fullName: { type: String },
    },
    kycVerificationNote: { type: String },
    kycRejected: { type: Boolean, default: false },
    kycRejectedAt: { type: Date, default: null },
    kycRejectedBy: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Admin" },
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
  },
  {
    timestamps: true,
    // Provider records live in the established `providers` collection.
    // Pinning this prevents accidental pluralization/custom-mapping drift.
    collection: "providers",
  },
);

serviceProviderSchema.index({ currentLocation: "2dsphere" });

module.exports = mongoose.model("Provider", serviceProviderSchema);
