const mongoose = require('mongoose');

const bookingSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Buyer',
      required: true,
    },
    providerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Provider',
    },

    // Business bookings: set when the job belongs to a business (the buyer
    // booked the business, and the owner assigns its own staff). Left null for
    // marketplace bookings. `providerId` stays null for business bookings; the
    // assigned people live in `assignedS taff`.
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      default: null,
      index: true,
    },
    assignedStaff: [
      {
        staff: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Staff',
          required: true,
        },
        provider: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Provider',
          default: null,
        },
        assignedAt: { type: Date, default: Date.now },
      },
    ],
    requestedStaffCode: {
      type: String,
      trim: true,
      default: null,
    },
    // Business-facing lifecycle, kept separate from the provider `status` enum
    // below so the two flows don't interfere. Only set on business bookings.
    businessStatus: {
      type: String,
      enum: [
        'booking_created',
        'assigned',
        'staff_assigned',
        'in_progress',
        'completed',
        'cancelled',
      ],
      default: null,
    },
    // Tracks direct fulfillment by the business owner when no qualified staff
    // member is available, so they can complete the same booking later.
    businessOwnerStarted: {
      type: Boolean,
      default: false,
    },

    // Service info
    serviceType: {
      type: String,
      required: true,
    },
    subCategory: {
      type: String,
    },
    serviceDetails: {
      serviceName: String,
      duration: String,
      pricingOption: {
        type: String,
        enum: ['walk_in', 'provider_address', 'customer_address', 'fixedprice'],
      },
      price: Number,
      items: [
        {
          serviceName: String,
          subService: String,
          duration: String,
          pricingOption: {
            type: String,
            enum: [
              'walk_in',
              'provider_address',
              'customer_address',
              'fixedprice',
            ],
          },
          price: Number,
        },
      ],
    },
    title: {
      type: String,
    },
    description: {
      type: String,
    },

    // Location (for regular services)
    location: {
      address: {
        type: String,
        required: false,
      },
      formattedAddress: {
        type: String,
      },
      coordinates: {
        type: {
          type: String,
          enum: ['Point'],
        },
        coordinates: {
          type: [Number], // [lng, lat]
        },
      },
    },

    // Transport / Logistics
    pickupLocation: {
      address: String,
      formattedAddress: String,
      coordinates: {
        type: {
          type: String,
          enum: ['Point'],
        },
        coordinates: {
          type: [Number], // [lng, lat]
        },
      },
    },
    pickupNote: {
      type: String,
    },

    dropoffLocation: {
      address: String,
      formattedAddress: String,
      coordinates: {
        type: {
          type: String,
          enum: ['Point'],
        },
        coordinates: {
          type: [Number], // [lng, lat]
        },
      },
    },
    // Distance (for transport/logistics)
    distance: {
      value: Number, // in kilometers
      unit: {
        type: String,
        default: 'km',
      },
    },
    // Booking schema additions
    providerETA: {
      value: Number,
      unit: { type: String, default: 'minutes' },
    },

    rideDuration: {
      value: Number,
      unit: { type: String, default: 'minutes' },
      isEstimate: { type: Boolean, default: false },
    },

    jobCompletedImages: [
      {
        pictures: [{ type: String }],
        videos: [{ type: String }],
      },
    ],

    jobCompletedNotes: [{ type: String }],

    bookingDuration: {
      value: Number,
      unit: { type: String, default: 'minutes' },
      breakdown: {
        providerToPickup: Number,
        pickupToDropoff: Number,
      },
    },
    providerDistances: [
      {
        providerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
        distanceFromPickup: Number,
        providerETAMinutes: Number,
        vehicleProductionYear: Number,
      },
    ],
    providerPricingOptions: {
      type: [
        {
          providerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' },
          riderPays: Number,
          driverReceives: Number,
          platformEarns: Number,
          breakdown: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
          },
          meta: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
          },
        },
      ],
      default: [],
    },
    estimatedCompletionAt: Date,
    estimatedDuration: {
      value: Number,
      unit: {
        type: String,
        default: 'minutes',
      },
      isEstimate: {
        type: Boolean,
        default: false,
      },
    },
    estimatedArrivalAt: Date,

    // Schedule
    scheduleType: {
      type: String,
      enum: ['immediate', 'scheduled'],
      required: true,
    },
    scheduleDate: Date,
    scheduledTime: String,
    startDate: Date,
    endDate: Date,

    // Pricing
    budget: {
      type: Number,
      required: false,
    },
    agreedPrice: Number,
    calculatedPrice: Number, // Auto-calculated for transport/logistics
    driverReceives: Number,
    serviceFee: Number, // Platform fee (5%)
    providerCommission: Number, // Platform commission from provider (15%)
    providerReceives: Number, // Net amount provider receives from escrow
    platformEarns: Number, // Total platform earnings (user fee + provider commission)
    pricingBreakdown: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    pricingMeta: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    applyRideDiscount: {
      type: Boolean,
      default: false,
    },
    totalAmount: Number,

    // Provider management
    suggestedProviders: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Provider',
      },
    ],
    notifiedProviders: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Provider',
      },
    ],

    providerOffer: Number,
    providerResponse: {
      type: String,
      enum: ['pending', 'accepted', 'declined', 'counter_offer'],
      default: 'pending',
    },

    // Status
    status: {
      type: String,
      enum: [
        'no_provider_available', // No provider available for the service
        'pending_providers', // User created, awaiting provider selection
        'awaiting_provider_acceptance', // Transport: waiting for fastest finger
        'provider_selected', // Provider selected/accepted
        'payment_pending', // Awaiting payment
        'booking_expired', // No provider accepted within the acceptance window
        'paid_escrow',
        'paid_escrow_scheduled', // Paid and scheduled for later
        'start_job_pending',
        'provider_accepted',
        'accept_selection',
        'in_progress',
        'arrived_at_pickup',
        'enroute_to_dropoff',
        'arrived_at_dropoff',
        'completed', // Service completed
        'expired', // Payment window expired before user paid
        'cancelled', // Cancelled
        'cancellation_requested',
        'user_accepted_completion',
        'funds_released', // Payment released to provider
        'disputed', // Dispute raised
      ],
      default: 'pending_providers',
    },

    paymentDeadlineAt: {
      type: Date,
      default: null,
    },
    expiredAt: {
      type: Date,
      default: null,
    },

    payment: {
      paystackRef: String,
      escrowAmount: Number,
      providerReceives: Number,
      discount: {
        code: String,
        percent: Number,
        amount: Number,
        applied: Boolean,
        reason: String,
        maxDiscount: Number,
      },
      escrowStatus: {
        type: String,
        enum: ['held', 'pending', 'released', 'refunded'],
      },
      paidAt: Date,
      releasedAt: Date,
      verifiedAt: Date,
      verifiedBy: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
      },
      verificationMethod: {
        type: String,
        enum: ['paystack', 'admin_manual'],
        default: null,
      },
      verificationNote: {
        type: String,
        default: null,
      },
    },
    modeOfDelivery: {
      type: String,
      enum: ['Car', 'Bike'],
    },
    // Timestamps for tracking
    acceptedAt: Date,
    selectedAt: Date,
    startedAt: Date,
    completedAt: Date,
    lastNotifiedAt: { type: Date },
    scheduledReminder10SentAt: { type: Date, default: null },
    scheduledReminder5SentAt: { type: Date, default: null },
    startJobOverdueNotifiedAt: { type: Date, default: null },

    // Attachments
    attachments: [String],
    packageImage: {
      type: String,
      trim: true,
    },

    // Cancellation
    cancellationReason: String,
    cancellationRequest: {
      status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: null,
      },
      previousStatus: String,
      requestedAt: Date,
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      reviewedAt: Date,
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
      buyerMessage: String,
      providerMessage: String,
      refundAmount: Number,
    },
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: 'cancelledByModel',
    },
    cancelledByModel: {
      type: String,
      enum: ['User', 'Provider', 'Admin'],
    },

    // Ratings
    rating: {
      score: Number,
      review: String,
      ratedAt: Date,
    },
    providerRating: {
      score: Number,
      review: String,
      ratedAt: Date,
    },
    tipAmount: Number,

    // Dispute
    disputeRaisedAt: Date,
    disputeRaisedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ServiceUser',
    },
    disputeReason: String,
    disputeResolution: String,
    disputeResolvedAt: Date,
  },
  {
    timestamps: true,
  },
);

// Indexes
bookingSchema.index({ userId: 1, status: 1 });
bookingSchema.index({ providerId: 1, status: 1 });
bookingSchema.index({ status: 1 });
bookingSchema.index({ 'location.coordinates': '2dsphere' });
bookingSchema.index({ 'pickupLocation.coordinates': '2dsphere' });
bookingSchema.index({ 'dropoffLocation.coordinates': '2dsphere' });

module.exports = mongoose.model('Booking', bookingSchema);
