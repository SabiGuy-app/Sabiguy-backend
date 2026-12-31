const Booking = require("./Bookings.model.js");
const Provider = require("../../../models/ServiceProvider");
const Business = require("../business/business.model");
const Staff = require("../business/staff.model");
const Product = require("../products/product.model");
const businessService = require("../business/business.service");
const staffService = require("../business/staff.service");
const Buyer = require("../../../models/ServiceUser");
const Chat = require("../chat/chat.model");
const Notification = require("../notifications/notification.model");
const mongoose = require("mongoose");
const geolocationService = require("../../services/geolocation.service");
const notificationService = require("../../services/notification.service");
const pricingService = require("../../services/pricing.service");
const paymentService = require("../payment/payment.service");
const discountService = require("../../services/discount.service");
const WalletService = require("../wallet/wallet.service");
const {
  findProviderScheduleConflict,
  getScheduledStartAt,
} = require("./booking-scheduling.service");

const PROVIDER_RADIUS = {
  bike: 4, // km -- ~10-15 mins Lagos traffic
  car: 9, // km -- ~15-20 mins Lagos traffic
  default: 7,
};
const MAX_PROVIDERS_RETURNED = 6;
const STALE_LOCATION_MINUTES = 10;
const SEARCH_MIN_LENGTH = 2; // free-text /bookings/search term
const SEARCH_MAX_LENGTH = 100;
const ELIGIBLE_ACTIVE_STATUSES = [
  "completed",
  "enroute_to_dropoff",
  "funds_released",
  "paid_escrow_scheduled",
  "cancelled",
  "payment_pending",
  "booking_expired",
  "expired",
  "declined",
]; // Bookings that count towards provider activity

const buildSearchRegexes = (search) => {
  const compactSearch = String(search || "").trim().replace(/\s+/g, "");
  if (!compactSearch) return [];

  const terms = new Set([compactSearch]);
  if (compactSearch.endsWith("er") && compactSearch.length >= 6) {
    const stem = compactSearch.slice(0, -2);
    terms.add(`${stem}ing`);
    // Photographer and photography share the "photograph" stem.
    if (compactSearch.endsWith("grapher")) terms.add(`${stem}y`);
  } else if (compactSearch.endsWith("ing") && compactSearch.length >= 7) {
    const stem = compactSearch.slice(0, -3);
    terms.add(`${stem}er`);
  } else if (compactSearch.endsWith("graphy")) {
    terms.add(`${compactSearch.slice(0, -1)}er`);
  }

  return [...terms].map((term) => {
    const escapedCharacters = [...term].map((character) =>
      character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    return new RegExp(escapedCharacters.join("[\\s_-]*"), "i");
  });
};
const DELETABLE_BOOKING_STATUSES = [
  "pending_providers",
  "awaiting_provider_acceptance",
  "provider_selected",
  "payment_pending",
  "cancelled",
  "expired",
];

class BookingController {
  constructor() {
    this.createBooking = this.createBooking.bind(this);
    this.createServiceBooking = this.createServiceBooking.bind(this);
    this.searchProviders = this.searchProviders.bind(this);
    this.searchGeneralProviders = this.searchGeneralProviders.bind(this);
    this.findNearbyProviders = this.findNearbyProviders.bind(this);
    this.isTransportLogistics = this.isTransportLogistics.bind(this);
    this.getAllBookings = this.getAllBookings.bind(this);
    this.getUserBookings = this.getUserBookings.bind(this);
    this.getBookingsByUserId = this.getBookingsByUserId.bind(this);
    this.getBookingsByProviderId = this.getBookingsByProviderId.bind(this);
    this.getBookingById = this.getBookingById.bind(this);
    this.notifyProvidersForFastestFinger =
      this.notifyProvidersForFastestFinger.bind(this);
    this.formatBookingPricing = this.formatBookingPricing.bind(this);
    this.formatBookingPricingSummary =
      this.formatBookingPricingSummary.bind(this);
    this.prepareBookingResponse = this.prepareBookingResponse.bind(this);
    this.selectProvider = this.selectProvider.bind(this);
    this.calculateDistance = this.calculateDistance.bind(this);
    this.mockGeocode = this.mockGeocode.bind(this);
    this.geocodeWithFallback = this.geocodeWithFallback.bind(this);
    this.getDirectionsWithFallback = this.getDirectionsWithFallback.bind(this);
    this.parseDate = this.parseDate.bind(this);
  }

  formatBookingPricing(booking) {
    if (!booking) return null;

    const breakdown = booking.pricingBreakdown ?? null;
    const subtotal =
      breakdown?.subtotal ??
      booking.agreedPrice ??
      booking.totalAmount ??
      booking.budget ??
      null;
    const userPlatformFee =
      breakdown?.platformFee ?? booking.serviceFee ?? null;
    const providerPlatformFee =
      breakdown?.driverCommission ?? booking.providerCommission ?? null;
    const totalPlatformFee =
      breakdown?.platformEarns ?? booking.platformEarns ?? null;
    const providerNet =
      breakdown?.driverReceives ??
      booking.driverReceives ??
      booking.providerReceives ??
      null;
    const riderPays =
      breakdown?.riderPaysFinal ??
      booking.calculatedPrice ??
      booking.totalAmount ??
      booking.agreedPrice ??
      booking.budget ??
      null;

    const directPricing = {
      riderPays,
      subtotal,
      grossEarnings: subtotal,
      userPlatformFee,
      providerPlatformFee,
      totalPlatformFee,
      providerReceives: providerNet,
      driverReceives: providerNet,
      discountAmount:
        breakdown?.discountAmount ?? booking.payment?.discount?.amount ?? null,
      discountApplied:
        breakdown?.discountApplied ??
        booking.payment?.discount?.applied ??
        false,
      discountPercent:
        breakdown?.discountPercent ??
        booking.payment?.discount?.percent ??
        null,
      paymentBreakdown: {
        subtotal,
        grossEarnings: subtotal,
        riderPays,
        userPlatformFee,
        providerPlatformFee,
        totalPlatformFee,
        providerReceives: providerNet,
        discountAmount:
          breakdown?.discountAmount ??
          booking.payment?.discount?.amount ??
          null,
        discountApplied:
          breakdown?.discountApplied ??
          booking.payment?.discount?.applied ??
          false,
        discountPercent:
          breakdown?.discountPercent ??
          booking.payment?.discount?.percent ??
          null,
      },
      breakdown,
      meta: booking.pricingMeta ?? null,
    };

    const hasDirectPricing =
      directPricing.riderPays !== null ||
      directPricing.driverReceives !== null ||
      directPricing.platformEarns !== null ||
      directPricing.breakdown !== null ||
      directPricing.meta !== null;

    if (hasDirectPricing) {
      return directPricing;
    }

    const providerPricingOptions = Array.isArray(booking.providerPricingOptions)
      ? booking.providerPricingOptions
      : [];

    if (providerPricingOptions.length) {
      const firstEstimate = providerPricingOptions[0] || null;

      return {
        riderPays: firstEstimate?.riderPays ?? null,
        providerReceives: firstEstimate?.providerReceives ?? null,
        paymentBreakdown: {
          subtotal: firstEstimate?.subtotal ?? null,
          grossEarnings: firstEstimate?.grossEarnings ?? null,
          riderPays: firstEstimate?.riderPays ?? null,
          userPlatformFee: firstEstimate?.userPlatformFee ?? null,
          providerPlatformFee: firstEstimate?.providerPlatformFee ?? null,
          totalPlatformFee: firstEstimate?.totalPlatformFee ?? null,
          providerReceives: firstEstimate?.providerReceives ?? null,
        },
        breakdown: firstEstimate?.breakdown ?? null,
        meta: firstEstimate?.meta ?? null,
        suggestedProviderPricing: providerPricingOptions,
      };
    }

    const providerDistances = Array.isArray(booking.providerDistances)
      ? booking.providerDistances
      : [];
    const isTransportBooking =
      this.isTransportLogistics(booking.serviceType, booking.subCategory) &&
      booking.distance?.value !== undefined &&
      booking.estimatedDuration?.value !== undefined;

    if (providerDistances.length && isTransportBooking) {
      const isBike =
        String(booking.modeOfDelivery || "").toLowerCase() === "bike";
      const suggestedProviderPricing = providerDistances.map((provider) => {
        const totalDistanceKm =
          Number(booking.distance?.value || 0) +
          Number(provider.distanceFromPickup || 0);
        const totalDurationMinutes =
          Number(booking.estimatedDuration?.value || 0) +
          Number(provider.providerETAMinutes || 0);

        const pricing = pricingService.calculateTransportPrice(
          totalDistanceKm,
          booking.subCategory,
          booking.serviceType,
          totalDurationMinutes,
          provider.vehicleProductionYear,
          isBike,
        );

        return {
          providerId: provider.providerId,
          riderPays: pricing.calculatedPrice,
          providerReceives:
            pricing.breakdown?.driverReceives ?? pricing.driverReceives ?? null,
          paymentBreakdown: {
            subtotal: pricing.breakdown?.subtotal ?? null,
            grossEarnings: pricing.breakdown?.subtotal ?? null,
            riderPays: pricing.calculatedPrice,
            userPlatformFee: pricing.breakdown?.platformFee ?? null,
            providerPlatformFee: pricing.breakdown?.driverCommission ?? null,
            totalPlatformFee: pricing.breakdown?.platformEarns ?? null,
            providerReceives:
              pricing.breakdown?.driverReceives ??
              pricing.driverReceives ??
              null,
          },
          breakdown: pricing.breakdown,
          meta: pricing.meta,
        };
      });

      const firstEstimate = suggestedProviderPricing[0] || null;

      return {
        riderPays: firstEstimate?.riderPays ?? null,
        providerReceives: firstEstimate?.providerReceives ?? null,
        paymentBreakdown: firstEstimate?.paymentBreakdown ?? null,
        breakdown: firstEstimate?.breakdown ?? null,
        meta: firstEstimate?.meta ?? null,
        suggestedProviderPricing,
      };
    }

    return directPricing;
  }

  formatBookingPricingSummary(booking) {
    if (!booking) return null;

    const pricingBreakdown = booking.pricingBreakdown ?? {};
    const baseBreakdown = pricingBreakdown.breakdown ?? pricingBreakdown;
    const pricingMeta = booking.pricingMeta ?? pricingBreakdown.meta ?? {};
    const ratesUsed =
      pricingMeta.ratesUsed ?? pricingBreakdown?.meta?.ratesUsed ?? {};
    const promo =
      pricingBreakdown.launchPromo ?? booking.payment?.discount ?? null;
    const promoApplied = Boolean(
      pricingBreakdown.discountApplied ?? promo?.applied ?? false,
    );
    const discountAmount = Number(
      pricingBreakdown.discountAmount ?? promo?.amount ?? 0,
    );
    const originalTotalAmount = Number(
      pricingBreakdown.originalTotalAmount ??
        pricingBreakdown.riderPaysFinal ??
        booking.calculatedPrice ??
        booking.totalAmount ??
        0,
    );
    const finalTotalAmount = Number(
      pricingBreakdown.discountApplied
        ? (pricingBreakdown.discountedTotalAmount ??
            booking.totalAmount ??
            booking.calculatedPrice ??
            originalTotalAmount)
        : (booking.totalAmount ??
            booking.calculatedPrice ??
            pricingBreakdown.riderPaysFinal ??
            originalTotalAmount),
    );

    return {
      promoApplied,
      fare: {
        baseFare: baseBreakdown.baseFare ?? null,
        distanceCost: baseBreakdown.distanceCost ?? null,
        timeCost: baseBreakdown.timeCost ?? null,
        marketAdjustment: baseBreakdown.marketAdjustment ?? null,
        subtotal: baseBreakdown.subtotal ?? null,
      },
      fees: {
        userPlatformFee:
          baseBreakdown.platformFee ??
          pricingBreakdown.originalServiceFee ??
          null,
        driverCommission:
          baseBreakdown.driverCommission ??
          pricingBreakdown.originalProviderCommission ??
          null,
        providerPlatformFee:
          baseBreakdown.driverCommission ??
          pricingBreakdown.originalProviderCommission ??
          null,
        totalPlatformFee:
          baseBreakdown.platformEarns ??
          pricingBreakdown.originalPlatformEarns ??
          null,
        platformEarns:
          baseBreakdown.platformEarns ??
          pricingBreakdown.originalPlatformEarns ??
          null,
        providerReceives:
          pricingBreakdown.providerReceives ?? booking.providerReceives ?? null,
        driverReceives:
          pricingBreakdown.driverReceives ?? booking.driverReceives ?? null,
      },
      promoFees: promoApplied
        ? {
            userDiscount: discountAmount,
            providerBonusAmount: Math.round(
              Number(baseBreakdown.subtotal ?? 0) * 0.05,
            ),
            totalPlatformFee: Math.max(
              (baseBreakdown.platformFee ??
                pricingBreakdown.originalServiceFee ??
                0) +
                (baseBreakdown.driverCommission ??
                  pricingBreakdown.originalProviderCommission ??
                  0) -
                discountAmount,
              0,
            ),
            platformEarns: Math.max(
              (baseBreakdown.platformEarns ??
                pricingBreakdown.originalPlatformEarns ??
                0) - discountAmount,
              0,
            ),
          }
        : null,
      tax: {
        amount:
          baseBreakdown.tax ??
          pricingBreakdown.tax ??
          pricingBreakdown.taxAmount ??
          null,
        rate: ratesUsed.taxRate ?? null,
      },
      totals: {
        beforeDiscount: originalTotalAmount,
        discountAmount,
        afterDiscount: finalTotalAmount,
        riderPays: finalTotalAmount,
        riderPaysBeforeTax: pricingBreakdown.riderPaysBeforeTax ?? null,
        riderPaysFinal: pricingBreakdown.riderPaysFinal ?? finalTotalAmount,
      },
      promo: promoApplied
        ? {
            applied: true,
            code: promo?.code ?? pricingBreakdown.discountCode ?? null,
            percent: promo?.percent ?? pricingBreakdown.discountPercent ?? null,
            reason: promo?.reason ?? pricingBreakdown.discountReason ?? null,
            amount: discountAmount,
            maxDiscount: promo?.maxDiscount ?? 500,
          }
        : null,
      meta: {
        vehicleCategory: pricingMeta.vehicleCategory ?? null,
        distanceKm: pricingMeta.distanceKm ?? null,
        durationMinutes: pricingMeta.durationMinutes ?? null,
        ratesUsed,
      },
    };
  }

  prepareBookingResponse(booking) {
    if (!booking) return null;

    const bookingObject =
      typeof booking.toObject === "function"
        ? booking.toObject({ versionKey: false })
        : { ...booking };

    if (bookingObject.location) {
      delete bookingObject.location.formattedAddress;
    }
    if (bookingObject.pickupLocation) {
      delete bookingObject.pickupLocation.formattedAddress;
    }
    if (bookingObject.dropoffLocation) {
      delete bookingObject.dropoffLocation.formattedAddress;
    }

    const business = bookingObject.businessId;
    if (business && typeof business === "object") {
      bookingObject.businessId = {
        ...business,
        businessName: business.BusinessName ?? business.businessName ?? null,
        businessAddress:
          business.BusinessAddress ?? business.businessAddress ?? null,
        workVisuals: business.studioImages ?? business.workVisuals ?? [],
      };
      delete bookingObject.businessId.BusinessName;
      delete bookingObject.businessId.BusinessAddress;
    }

    bookingObject.pricing = this.formatBookingPricingSummary(bookingObject);
    delete bookingObject.pricingBreakdown;
    delete bookingObject.pricingMeta;
    delete bookingObject.providerPricingOptions;
    delete bookingObject.providerDistances;

    return bookingObject;
  }

  getNearestProviderPickupSummary(providers = []) {
    if (!Array.isArray(providers) || providers.length === 0) {
      return null;
    }

    const nearestProvider = [...providers].sort((a, b) => {
      const aDistance = Number(a.distanceFromPickup ?? 0);
      const bDistance = Number(b.distanceFromPickup ?? 0);

      if (aDistance !== bDistance) return aDistance - bDistance;
      return (
        Number(a.providerETA?.value ?? 0) - Number(b.providerETA?.value ?? 0)
      );
    })[0];

    const distanceKm = Number(nearestProvider.distanceFromPickup ?? 0);
    const etaMinutes = Number(nearestProvider.providerETA?.value ?? 0);

    return {
      providerId: nearestProvider.id ?? nearestProvider.providerId ?? null,
      distanceFromPickup: {
        value: Number(distanceKm.toFixed(2)),
        unit: "km",
      },
      estimatedMetersAway: Math.round(distanceKm * 1000),
      providerETA: {
        value: etaMinutes,
        unit: "minutes",
      },
      estimatedETA: {
        value: etaMinutes,
        unit: "minutes",
      },
    };
  }

  async createBooking(req, res) {
    try {
      const userId = req.user.id;
      const {
        serviceType,
        subCategory,
        title,
        description,
        address,
        pickupAddress,
        pickupLatitude,
        pickupLongitude,
        dropoffAddress,
        dropoffLatitude,
        dropoffLongitude,
        scheduleType,
        scheduleDate,
        scheduledTime,
        startDate,
        endDate,
        budget,
        attachments,
        packageImage,
        modeOfDelivery: modeOfDeliveryRaw,
        modeOfDelivey,
        applyRideDiscount = false,
      } = req.body;

      const rawModeOfDelivery = modeOfDeliveryRaw ?? modeOfDelivey;
      const normalizeModeOfDelivery = (value) => {
        if (!value) return value;
        const normalized = String(value).trim().toLowerCase();
        if (normalized.includes("car")) return "Car";
        if (normalized.includes("bike")) return "Bike";
        return String(value).trim();
      };
      const formatPricing = (pricing) => ({
        riderPays: pricing.calculatedPrice,
        driverReceives: pricing.driverReceives,
        platformEarns: pricing.platformEarns,
        breakdown: pricing.breakdown,
        meta: pricing.meta,
      });
      const modeOfDelivery = normalizeModeOfDelivery(rawModeOfDelivery);
      const buyer = await Buyer.findById(userId).select("isNewUser").lean();

      /* -----------------------------
       1️⃣ Validation
    ------------------------------*/
      const isTransport = this.isTransportLogistics(serviceType, subCategory);

      if (!serviceType || !scheduleType) {
        return res.status(400).json({
          success: false,
          message: "serviceType and scheduleType are required",
        });
      }

      const serviceBaseFee = Number(budget);
      if (
        !isTransport &&
        (!Number.isFinite(serviceBaseFee) || serviceBaseFee <= 0)
      ) {
        return res.status(400).json({
          success: false,
          message: "budget must be a positive number for service bookings",
        });
      }
      const servicePricing = isTransport
        ? null
        : pricingService.calculateServiceBookingPrice(serviceBaseFee);

      if (scheduleType === "scheduled") {
        const scheduledStart = getScheduledStartAt({
          scheduleType,
          scheduleDate,
          scheduledTime,
          startDate,
        });

        if (!scheduledStart) {
          return res.status(400).json({
            success: false,
            message:
              "A valid startDate or scheduleDate is required for scheduled bookings",
          });
        }

        if (scheduledStart <= new Date()) {
          return res.status(400).json({
            success: false,
            message: "Scheduled bookings must start in the future",
          });
        }
      }

      if (
        isTransport &&
        (!pickupAddress || !dropoffAddress || !modeOfDelivery)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "pickupAddress, dropoffAddress and mode of delivery are required for transport/logistics",
        });
      }

      if (
        isTransport &&
        modeOfDelivery &&
        !["Car", "Bike"].includes(modeOfDelivery)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "modeOfDelivery must be one of: Car or Bike for transport/logistics",
        });
      }

      if (isTransport && pickupAddress === dropoffAddress) {
        return res.status(400).json({
          success: false,
          message: "Pickup and dropoff addresses must be different",
        });
      }

      /* -----------------------------
       2️⃣ Geocode + build bookingData
    ------------------------------*/
      let bookingData = {
        userId,
        serviceType,
        subCategory,
        title,
        description,
        scheduleType,
        scheduleDate,
        scheduledTime,
        startDate,
        endDate,
        budget,
        packageImage,
        modeOfDelivery,
        applyRideDiscount,
        attachments: attachments || [],
      };

      let searchCoordinates;
      let transportEstimates = null;
      let rideDistanceKm = 0;
      let rideDurationMinutes = 0;

      //       if (isTransport) {
      //         const [pickupGeo, dropoffGeo] = await Promise.all([
      //           this.geocodeWithFallback(pickupAddress),
      //           this.geocodeWithFallback(dropoffAddress),
      //         ]);

      //         console.log("📍 Pickup resolved to:", pickupGeo.latitude, pickupGeo.longitude, "-", pickupGeo.formattedAddress);
      // console.log("📍 Dropoff resolved to:", dropoffGeo.latitude, dropoffGeo.longitude, "-", dropoffGeo.formattedAddress);

      //         bookingData.pickupLocation = {
      //           address: pickupAddress,
      //           formattedAddress: pickupGeo.formattedAddress,
      //           coordinates: {
      //             type: "Point",
      //             coordinates: [pickupGeo.longitude, pickupGeo.latitude],
      //           },
      //         };

      //         bookingData.dropoffLocation = {
      //           address: dropoffAddress,
      //           formattedAddress: dropoffGeo.formattedAddress,
      //           coordinates: {
      //             type: "Point",
      //             coordinates: [dropoffGeo.longitude, dropoffGeo.latitude],
      //           },
      //         };

      //         const directions = await this.getDirectionsWithFallback(
      //           [pickupGeo.longitude, pickupGeo.latitude],
      //           [dropoffGeo.longitude, dropoffGeo.latitude],
      //         );

      //         // Assign to scoped variables — used throughout the rest of the function
      //         rideDistanceKm = parseFloat(directions.distance.value);
      //         rideDurationMinutes =
      //           Number(directions?.duration?.value) || Math.ceil(rideDistanceKm * 2);

      //         bookingData.distance = {
      //           value: rideDistanceKm,
      //           unit: "km",
      //         };

      //         const etaBaseTime = scheduleDate
      //           ? new Date(scheduleDate)
      //           : startDate
      //             ? new Date(startDate)
      //             : new Date();
      //         const hasValidEtaBaseTime = !Number.isNaN(etaBaseTime.getTime());

      //         transportEstimates = {
      //           estimatedDuration: {
      //             value: rideDurationMinutes,
      //             unit: directions?.duration?.unit || "minutes",
      //             isEstimate: Boolean(directions?.isEstimate),
      //           },
      //           estimatedArrivalAt: hasValidEtaBaseTime
      //             ? new Date(etaBaseTime.getTime() + rideDurationMinutes * 60 * 1000)
      //             : null,
      //         };

      //         bookingData.estimatedDuration = transportEstimates.estimatedDuration;
      //         bookingData.estimatedArrivalAt = transportEstimates.estimatedArrivalAt;

      //         console.log("📦 Transport Booking Distance:", bookingData.distance);

      //         searchCoordinates = {
      //           latitude: pickupGeo.latitude,
      //           longitude: pickupGeo.longitude,
      //         };
      //       } else {
      //         const geo = await this.geocodeWithFallback(address);

      //         bookingData.location = {
      //           address,
      //           formattedAddress: geo.formattedAddress,
      //           coordinates: {
      //             type: "Point",
      //             coordinates: [geo.longitude, geo.latitude],
      //           },
      //         };

      //         bookingData.agreedPrice = budget;
      //         bookingData.totalAmount = budget;

      //         searchCoordinates = {
      //           latitude: geo.latitude,
      //           longitude: geo.longitude,
      //         };
      //       }

      if (isTransport) {
        const {
          pickupLatitude,
          pickupLongitude,
          dropoffLatitude,
          dropoffLongitude,
        } = req.body; // destructure these alongside your existing fields at the top

        let pickupGeo, dropoffGeo;

        // ── Pickup: use frontend coordinates if provided (from Places Autocomplete) ──
        if (pickupLatitude && pickupLongitude) {
          pickupGeo = {
            latitude: pickupLatitude,
            longitude: pickupLongitude,
            formattedAddress: pickupAddress, // trust the autocomplete-selected text
          };
          console.log(
            "📍 Pickup — using frontend address and coordinates:",
            pickupAddress,
            pickupLatitude,
            pickupLongitude,
          );
        } else {
          // Fallback — only geocode if frontend didn't send coordinates
          pickupGeo = await this.geocodeWithFallback(pickupAddress);
          console.log(
            "📍 Pickup — geocoded fallback:",
            pickupGeo.latitude,
            pickupGeo.longitude,
            "-",
            pickupGeo.formattedAddress,
          );
        }

        // ── Dropoff: same logic ───────────────────────────────────────────────────
        if (dropoffLatitude && dropoffLongitude) {
          dropoffGeo = {
            latitude: dropoffLatitude,
            longitude: dropoffLongitude,
            formattedAddress: dropoffAddress,
          };
          console.log(
            "📍 Dropoff — using frontend address and coordinates:",
            dropoffAddress,
            dropoffLatitude,
            dropoffLongitude,
          );
        } else {
          dropoffGeo = await this.geocodeWithFallback(dropoffAddress);
          console.log(
            "📍 Dropoff — geocoded fallback:",
            dropoffGeo.latitude,
            dropoffGeo.longitude,
            "-",
            dropoffGeo.formattedAddress,
          );
        }

        bookingData.pickupLocation = {
          address: pickupAddress,
          formattedAddress: pickupGeo.formattedAddress,
          coordinates: {
            type: "Point",
            coordinates: [pickupGeo.longitude, pickupGeo.latitude],
          },
        };

        bookingData.dropoffLocation = {
          address: dropoffAddress,
          formattedAddress: dropoffGeo.formattedAddress,
          coordinates: {
            type: "Point",
            coordinates: [dropoffGeo.longitude, dropoffGeo.latitude],
          },
        };

        const directions = await this.getDirectionsWithFallback(
          [pickupGeo.longitude, pickupGeo.latitude],
          [dropoffGeo.longitude, dropoffGeo.latitude],
        );

        rideDistanceKm = parseFloat(directions.distance.value);
        rideDurationMinutes =
          Number(directions?.duration?.value) || Math.ceil(rideDistanceKm * 2);

        bookingData.distance = {
          value: rideDistanceKm,
          unit: "km",
        };

        const etaBaseTime = scheduleDate
          ? new Date(scheduleDate)
          : startDate
            ? new Date(startDate)
            : new Date();
        const hasValidEtaBaseTime = !Number.isNaN(etaBaseTime.getTime());

        transportEstimates = {
          estimatedDuration: {
            value: rideDurationMinutes,
            unit: directions?.duration?.unit || "minutes",
            isEstimate: Boolean(directions?.isEstimate),
          },
          estimatedArrivalAt: hasValidEtaBaseTime
            ? new Date(etaBaseTime.getTime() + rideDurationMinutes * 60 * 1000)
            : null,
        };

        bookingData.estimatedDuration = transportEstimates.estimatedDuration;
        bookingData.estimatedArrivalAt = transportEstimates.estimatedArrivalAt;

        console.log("📦 Transport Booking Distance:", bookingData.distance);

        searchCoordinates = {
          latitude: pickupGeo.latitude,
          longitude: pickupGeo.longitude,
        };
      } else {
        const { latitude, longitude } = req.body; // same pattern for regular services

        let geo;
        if (latitude && longitude) {
          geo = { latitude, longitude, formattedAddress: address };
        } else {
          geo = await this.geocodeWithFallback(address);
        }

        bookingData.location = {
          address,
          formattedAddress: geo.formattedAddress,
          coordinates: {
            type: "Point",
            coordinates: [geo.longitude, geo.latitude],
          },
        };

        bookingData.agreedPrice = serviceBaseFee;
        bookingData.calculatedPrice = servicePricing.calculatedPrice;
        bookingData.totalAmount = servicePricing.calculatedPrice;
        bookingData.serviceFee = servicePricing.serviceFee;
        bookingData.providerCommission = servicePricing.providerCommission;
        bookingData.driverReceives = servicePricing.providerReceives;
        bookingData.providerReceives = servicePricing.providerReceives;
        bookingData.platformEarns = servicePricing.platformEarns;
        bookingData.pricingBreakdown = {
          ...servicePricing.breakdown,
          pricingModel: servicePricing.meta.pricingModel,
        };
        bookingData.pricingMeta = servicePricing.meta;

        searchCoordinates = {
          latitude: geo.latitude,
          longitude: geo.longitude,
        };
      }
      /* -----------------------------
       3️⃣ Set initial status
    ------------------------------*/
      bookingData.status = isTransport
        ? "awaiting_provider_acceptance"
        : "pending_providers";

      /* -----------------------------
       4️⃣ Create booking
    ------------------------------*/
      const booking = await Booking.create(bookingData);

      /* -----------------------------
       4️⃣b Check user allowSystem flag
    ------------------------------*/
      let userAllowSystem = false;
      if (isTransport) {
        const user = await Buyer.findById(userId).select("allowSystem").lean();
        userAllowSystem = user?.allowSystem || false;
        console.log("🔔 User allowSystem:", userAllowSystem);
      }

      /* -----------------------------
       5️⃣ Find nearby providers
    ------------------------------*/
      const nearbyProviders = await this.findNearbyProviders(
        searchCoordinates,
        serviceType,
        subCategory,
        isTransport ? modeOfDelivery : null,
      );

      if (!nearbyProviders.length) {
        if (isTransport) {
          booking.status = "no_provider_available";
          await booking.save();
        }
        const bookingResponse = this.prepareBookingResponse(booking);
        return res.status(201).json({
          success: true,
          message: "Booking created but no providers available nearby",
          data: {
            booking: bookingResponse,
            pricing: bookingResponse.pricing,
            providers: [],
            ...(isTransport && transportEstimates
              ? {
                  distance: booking.distance,
                  estimatedDuration: transportEstimates.estimatedDuration,
                  estimatedArrivalAt: transportEstimates.estimatedArrivalAt,
                  providerToPickup: null,
                }
              : {}),
            note: "No providers found matching this service type",
          },
        });
      }

      /* -----------------------------
       5️⃣b Enrich providers with per-provider pricing + ETA
    ------------------------------*/
      const enrichedProviders = nearbyProviders.map((p) => {
        const isBike = p.services?.some((j) => j.title === "motorbike_rider");

        const totalDistanceKm = rideDistanceKm + p.distanceFromPickup;
        const totalDurationMinutes = rideDurationMinutes + p.providerETA.value;

        const pricing = isTransport
          ? pricingService.calculateTransportPrice(
              totalDistanceKm,
              subCategory,
              serviceType,
              totalDurationMinutes,
              p.vehicleProductionYear,
              isBike,
            )
          : servicePricing;

        return {
          id: p.id,
          fullName: p.fullName,
          email: p.email,
          profilePicture: p.profilePicture,
          rating: p.rating,
          completedJobs: p.completedJobs,
          startingPrice: p.startingPrice,
          services: p.services,
          distanceFromPickup: p.distanceFromPickup,
          locationFresh: p.locationFresh,
          providerETA: p.providerETA,
          vehicleProductionYear: p.vehicleProductionYear,
          rideDuration: {
            value: rideDurationMinutes,
            unit: "minutes",
          },
          bookingDuration: {
            value: totalDurationMinutes,
            unit: "minutes",
            breakdown: {
              providerToPickup: p.providerETA.value,
              pickupToDropoff: rideDurationMinutes,
            },
          },
          estimatedCompletionAt: new Date(
            Date.now() + totalDurationMinutes * 60 * 1000,
          ),
          pricing: {
            riderPays: pricing.calculatedPrice,
            driverReceives: pricing.driverReceives,
            platformEarns: pricing.platformEarns,
            breakdown: pricing.breakdown,
            meta: pricing.meta,
          },
        };
      });

      const providerPricingOptions = enrichedProviders.map((p) => ({
        providerId: p.id,
        riderPays: p.pricing.riderPays,
        driverReceives: p.pricing.driverReceives,
        platformEarns: p.pricing.platformEarns,
        breakdown: p.pricing.breakdown,
        meta: p.pricing.meta,
      }));

      // Store provider distances for later use in confirmProvider
      booking.providerDistances = enrichedProviders.map((p) => ({
        providerId: p.id,
        distanceFromPickup: p.distanceFromPickup,
        providerETAMinutes: p.providerETA.value,
        vehicleProductionYear: p.vehicleProductionYear,
      }));
      booking.providerPricingOptions = providerPricingOptions;

      /* -----------------------------
       6️⃣ Transport flow
    ------------------------------*/
      if (isTransport) {
        if (userAllowSystem) {
          // ⚡ Fastest finger — single fixed price, notify all providers
          const pricing = pricingService.calculateTransportPrice(
            rideDistanceKm,
            subCategory,
            serviceType,
            rideDurationMinutes,
            null, // no specific provider — uses averaged car category
            modeOfDelivery === "Bike",
          );

          const launchPromo = discountService.buildLaunchPromoBreakdown({
            user: buyer,
            booking,
            pricingBreakdown: pricing.breakdown,
            applyDiscount: applyRideDiscount,
          });

          booking.calculatedPrice = launchPromo.totalAmount;
          booking.agreedPrice = launchPromo.agreedPrice;
          booking.totalAmount = launchPromo.totalAmount;
          booking.serviceFee = launchPromo.serviceFee;
          booking.providerCommission = launchPromo.providerCommission;
          booking.driverReceives = launchPromo.providerReceives;
          booking.providerReceives = launchPromo.providerReceives;
          booking.platformEarns = launchPromo.platformEarns;
          booking.pricingBreakdown = {
            breakdown: pricing.breakdown,
            ...launchPromo,
            riderPaysFinal: launchPromo.totalAmount,
            meta: pricing.meta,
          };
          booking.pricingMeta = {
            ...pricing.meta,
          };
          booking.payment = {
            ...(booking.payment || {}),
            discount: {
              code: launchPromo.discountCode,
              percent: launchPromo.discountPercent,
              amount: launchPromo.discountAmount,
              applied: launchPromo.discountApplied,
              reason: launchPromo.discountReason,
            },
          };
          booking.applyRideDiscount = applyRideDiscount;
          booking.selectedAt = new Date();
          booking.notifiedProviders = enrichedProviders.map((p) => p.id);
          booking.status = "awaiting_provider_acceptance";
          await booking.save();

          this.notifyProvidersForFastestFinger(booking, enrichedProviders);
          const bookingResponse = this.prepareBookingResponse(booking);

          const providerPickupSummary =
            this.getNearestProviderPickupSummary(enrichedProviders);

          return res.status(201).json({
            success: true,
            message: "Booking created. Looking for a provider near you.",
            data: {
              booking: bookingResponse,
              pricing: bookingResponse.pricing,
              notifiedProvidersCount: enrichedProviders.length,
              calculatedPrice: booking.calculatedPrice,
              originalPricing: formatPricing(pricing),
              distance: booking.distance,
              estimatedDuration: transportEstimates.estimatedDuration,
              estimatedArrivalAt: transportEstimates.estimatedArrivalAt,
              providerToPickup: providerPickupSummary,
              flowType: "fastest_finger",
            },
          });
        } else {
          // 👤 User selection — return enriched providers with individual pricing
          booking.suggestedProviders = enrichedProviders.map((p) => p.id);
          booking.status = "awaiting_provider_acceptance";
          await booking.save();
          const bookingResponse = this.prepareBookingResponse(booking);

          const providerPickupSummary =
            this.getNearestProviderPickupSummary(enrichedProviders);

          return res.status(201).json({
            success: true,
            message: "Booking created successfully",
            data: {
              booking: bookingResponse,
              pricing: bookingResponse.pricing,
              providers: enrichedProviders,
              distance: booking.distance,
              estimatedDuration: transportEstimates.estimatedDuration,
              estimatedArrivalAt: transportEstimates.estimatedArrivalAt,
              providerToPickup: providerPickupSummary,
              flowType: "user_selection",
            },
          });
        }
      }

      /* -----------------------------
       7️⃣ Regular services flow
    ------------------------------*/
      booking.suggestedProviders = enrichedProviders.map((p) => p.id);
      booking.applyRideDiscount = applyRideDiscount;
      await booking.save();
      const bookingResponse = this.prepareBookingResponse(booking);

      return res.status(201).json({
        success: true,
        message: "Booking created successfully",
        data: {
          booking: bookingResponse,
          pricing: bookingResponse.pricing,
          providers: enrichedProviders,
        },
      });
    } catch (error) {
      console.error("Create booking error:", error);
      return res.status(500).json({
        success: false,
        message: "Error creating booking",
        error: error.message,
      });
    }
  }

  /* -----------------------------
     Geocoding with Fallback
  ------------------------------*/
  async geocodeWithFallback(address) {
    try {
      console.log("🗺️ Attempting real geocoding for:", address);
      const result = await geolocationService.geocodeAddress(address);
      console.log("✅ Real geocoding successful");
      return result;
    } catch (error) {
      console.warn("⚠️ Real geocoding failed, using mock:", error.message);
      return await this.mockGeocode(address);
    }
  }

  async createServiceBooking(req, res) {
    try {
      const {
        category,
        date,
        time,
        location,
        providerId,
        businessId,
        staffCode,
      } = req.body || {};
      const isBusinessBooking = Boolean(businessId);
      const targetId = isBusinessBooking ? businessId : providerId;
      const normalizedStaffCode =
        typeof staffCode === "string" ? staffCode.trim().toUpperCase() : "";
      if (
        staffCode !== undefined &&
        staffCode !== null &&
        typeof staffCode !== "string"
      ) {
        return res.status(400).json({
          success: false,
          message: "staffCode must be a string",
        });
      }
      const serviceInput = req.body?.service;
      const requestedServices = Array.isArray(serviceInput)
        ? serviceInput
        : serviceInput
          ? [serviceInput]
          : req.body?.serviceName
            ? [{ serviceName: req.body.serviceName }]
            : [];
      const normalizedServices = requestedServices.map((item) => ({
        serviceName: String(item?.serviceName || "").trim(),
        subService: String(item?.subService || "").trim(),
        pricingOption: String(
          item?.pricingOption ?? req.body?.pricingOption ?? "",
        )
          .trim()
          .toLowerCase(),
      }));
      const serviceNames = normalizedServices.map((item) => item.serviceName);
      const serviceName = serviceNames.join(", ");
      const normalizedCategory = String(category || "").trim();
      const pricingOption = normalizedServices[0]?.pricingOption || "";

      if (
        !normalizedCategory ||
        normalizedServices.length === 0 ||
        normalizedServices.some(
          (item) => !item.serviceName || !item.pricingOption,
        ) ||
        !date ||
        !time ||
        !location ||
        !targetId ||
        (providerId && businessId) ||
        (staffCode && !isBusinessBooking) ||
        !pricingOption
      ) {
        return res.status(400).json({
          success: false,
          message:
            "category, at least one service.serviceName and pricingOption, date, time, location, and exactly one of providerId or businessId are required; staffCode can only be used with businessId",
        });
      }

      if (!mongoose.Types.ObjectId.isValid(targetId)) {
        return res.status(400).json({
          success: false,
          message: `Invalid ${isBusinessBooking ? "businessId" : "providerId"}`,
        });
      }

      const timeMatch = String(time)
        .trim()
        .match(/^(\d{1,2}):([0-5]\d)(?:\s*(AM|PM))?$/i);
      const timeHour = Number(timeMatch?.[1]);
      const hasMeridiem = Boolean(timeMatch?.[3]);
      if (
        !timeMatch ||
        timeHour < (hasMeridiem ? 1 : 0) ||
        timeHour > (hasMeridiem ? 12 : 23)
      ) {
        return res.status(400).json({
          success: false,
          message: "time must use HH:mm or h:mm AM/PM format",
        });
      }

      const scheduleDate = new Date(date);
      const scheduledStart = getScheduledStartAt({
        scheduleDate,
        scheduledTime: String(time).trim(),
      });
      if (
        Number.isNaN(scheduleDate.getTime()) ||
        !scheduledStart ||
        scheduledStart <= new Date()
      ) {
        return res.status(400).json({
          success: false,
          message: "date and time must specify a valid future appointment",
        });
      }

      let provider = null;
      let business = null;
      if (isBusinessBooking) {
        business = await Business.findOne({
          _id: businessId,
          isActive: true,
          isDeleted: { $ne: true },
        }).select("fullName BusinessName businessCategory service availability");

        if (!business) {
          return res.status(404).json({
            success: false,
            message: "Business not found",
          });
        }

        if (!business.availability?.isAvailable) {
          return res.status(409).json({
            success: false,
            message: "Business is currently unavailable",
          });
        }

        if (
          business.businessCategory &&
          business.businessCategory.trim().toLowerCase() !==
            normalizedCategory.toLowerCase()
        ) {
          return res.status(400).json({
            success: false,
            message: "Business does not offer this category",
          });
        }

        if (normalizedStaffCode) {
          const requestedStaff = await Staff.exists({
            business: businessId,
            staffCode: normalizedStaffCode,
            status: "ACTIVE",
          });
          if (!requestedStaff) {
            return res.status(400).json({
              success: false,
              message: "staffCode does not belong to an active staff member of this business",
            });
          }
        }
      } else {
        provider = await Provider.findOne({
          _id: providerId,
          isActive: true,
          isDeleted: { $ne: true },
        }).select("fullName job service availability");

        if (!provider) {
          return res.status(404).json({
            success: false,
            message: "Provider not found",
          });
        }

        if (!provider.availability?.isAvailable) {
          return res.status(409).json({
            success: false,
            message: "Provider is currently unavailable",
          });
        }

        const categoryMatches = provider.job?.some(
          (job) =>
            String(job.service || "")
              .trim()
              .toLowerCase() === normalizedCategory.toLowerCase(),
        );
        if (!categoryMatches) {
          return res.status(400).json({
            success: false,
            message: "Provider does not offer this category",
          });
        }
      }

      const pricingOptions = [
        "walk_in",
        "provider_address",
        "customer_address",
        "fixedprice",
      ];
      const invalidPricingOption = normalizedServices.find(
        (item) => !pricingOptions.includes(item.pricingOption),
      );
      if (invalidPricingOption) {
        return res.status(400).json({
          success: false,
          message: `pricingOption for ${invalidPricingOption.serviceName} must be one of: ${pricingOptions.join(", ")}`,
        });
      }

      const serviceItems = [];
      for (const requested of normalizedServices) {
        const catalog = isBusinessBooking ? business.service : provider.service;
        const selectedService = catalog?.find(
          (item) =>
            String(item.serviceName || "")
              .trim()
              .toLowerCase() === requested.serviceName.toLowerCase(),
        );
        if (!selectedService) {
          return res
            .status(400)
            .json({
              success: false,
              message: `${isBusinessBooking ? "Business" : "Provider"} does not offer ${requested.serviceName}`,
            });
        }
        const selectedSubService = requested.subService
          ? selectedService.subServices?.find(
              (item) =>
                String(item.subService || "")
                  .trim()
                  .toLowerCase() === requested.subService.toLowerCase(),
            )
          : null;
        if (requested.subService && !selectedSubService) {
          return res.status(400).json({
            success: false,
            message: `${isBusinessBooking ? "Business" : "Provider"} does not offer ${requested.subService} under ${requested.serviceName}`,
          });
        }
        const pricedService = selectedSubService || selectedService;
        const price = Number(
          requested.pricingOption === "fixedprice"
            ? pricedService.fixedPrice
            : pricedService.pricingModel?.[requested.pricingOption],
        );
        if (!Number.isFinite(price) || price <= 0) {
          return res
            .status(400)
            .json({
              success: false,
              message: `The selected pricing option for ${requested.serviceName} has no valid ${isBusinessBooking ? "business" : "provider"} price`,
            });
        }
        serviceItems.push({
          serviceName: requested.serviceName,
          ...(selectedSubService
            ? { subService: selectedSubService.subService }
            : {}),
          duration: pricedService.duration || null,
          pricingOption: requested.pricingOption,
          price,
        });
      }
      const servicePrice = serviceItems.reduce(
        (total, item) => total + item.price,
        0,
      );

      if (
        serviceNames.some((name) =>
          this.isTransportLogistics(normalizedCategory, name),
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Transport and logistics bookings must use the transport booking endpoint",
        });
      }

      const pricing = pricingService.calculateServiceBookingPrice(servicePrice);

      let address =
        typeof location === "string"
          ? location.trim()
          : String(location.address || location.formattedAddress || "").trim();
      const coordinates = Array.isArray(location?.coordinates)
        ? location.coordinates
        : location?.coordinates?.coordinates;
      let latitude = Number(location?.latitude ?? coordinates?.[1]);
      let longitude = Number(location?.longitude ?? coordinates?.[0]);

      if (
        (!Number.isFinite(latitude) || !Number.isFinite(longitude)) &&
        address
      ) {
        const geocodedLocation = await this.geocodeWithFallback(address);
        latitude = Number(geocodedLocation.latitude);
        longitude = Number(geocodedLocation.longitude);
        address = geocodedLocation.formattedAddress || address;
      }

      if (
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
      ) {
        return res.status(400).json({
          success: false,
          message: "location must contain a valid address or coordinates",
        });
      }

      const durationMinutes = serviceItems.reduce((total, item) => {
        const durationMatch = String(item.duration || "")
          .trim()
          .match(/^(\d+(?:\.\d+)?)\s*(min(?:ute)?s?|m|h(?:ou)?rs?)?$/i);
        const durationValue = Number(durationMatch?.[1]);
        const durationUnit = durationMatch?.[2]?.toLowerCase() || "min";
        return (
          total +
          (Number.isFinite(durationValue)
            ? Math.ceil(durationValue * (durationUnit.startsWith("h") ? 60 : 1))
            : 60)
        );
      }, 0);

      if (!isBusinessBooking) {
        const scheduleConflict = await findProviderScheduleConflict(
          providerId,
          {
            scheduleType: "scheduled",
            scheduleDate,
            scheduledTime: String(time).trim(),
            estimatedDuration: {
              value: durationMinutes,
              unit: "minutes",
            },
          },
        );
        if (scheduleConflict) {
          return res.status(409).json({
            success: false,
            message: "This provider already has a booking during that time",
            conflictingBookingId: scheduleConflict._id,
          });
        }
      }

      const booking = await Booking.create({
        userId: req.user.id,
        providerId: isBusinessBooking ? null : providerId,
        businessId: isBusinessBooking ? businessId : null,
        requestedStaffCode: isBusinessBooking
          ? normalizedStaffCode || null
          : null,
        businessStatus: isBusinessBooking ? "booking_created" : null,
        serviceType: normalizedCategory,
        subCategory: serviceName,
        title: serviceName,
        serviceDetails: {
          serviceName: serviceItems[0].serviceName,
          duration:
            serviceItems
              .map((item) => item.duration)
              .filter(Boolean)
              .join(" + ") || null,
          pricingOption,
          price: servicePrice,
          items: serviceItems,
        },
        location: {
          address: address || `${latitude}, ${longitude}`,
          formattedAddress: address || undefined,
          coordinates: {
            type: "Point",
            coordinates: [longitude, latitude],
          },
        },
        scheduleType: "scheduled",
        scheduleDate,
        scheduledTime: String(time).trim(),
        estimatedDuration: {
          value: durationMinutes,
          unit: "minutes",
        },
        budget: servicePrice,
        agreedPrice: servicePrice,
        calculatedPrice: pricing.calculatedPrice,
        totalAmount: pricing.calculatedPrice,
        serviceFee: pricing.serviceFee,
        providerCommission: pricing.providerCommission,
        driverReceives: pricing.providerReceives,
        providerReceives: pricing.providerReceives,
        platformEarns: pricing.platformEarns,
        pricingBreakdown: {
          ...pricing.breakdown,
          pricingModel: pricing.meta.pricingModel,
        },
        pricingMeta: pricing.meta,
        status: "awaiting_provider_acceptance",
      });

      let recipientNotified = true;
      try {
        const notificationData = {
          type: "new_booking_request",
          title: "New Service Booking Request",
          message: isBusinessBooking
            ? `A customer requested ${serviceName} service for ${String(date)} at ${String(time)}.${normalizedStaffCode ? ` They requested staff ${normalizedStaffCode}; please assign staff to the booking.` : " Please assign staff to the booking."}`
            : `A customer requested ${serviceName} service for ${String(date)} at ${String(time)}. Please review and respond.`,
          bookingId: booking._id,
          userId: req.user.id,
          serviceType: normalizedCategory,
          serviceName,
          pricingOption,
          amount: pricing.calculatedPrice,
          budget: servicePrice,
          providerReceives: pricing.providerReceives,
          scheduleDate,
          scheduledTime: String(time).trim(),
          address,
          ...(normalizedStaffCode ? { staffCode: normalizedStaffCode } : {}),
        };
        if (isBusinessBooking) {
          await notificationService.notifyBusiness(businessId, notificationData);
        } else {
          await notificationService.notifyProvider(providerId, notificationData);
        }
      } catch (notificationError) {
        recipientNotified = false;
        console.error(
          `Notify ${isBusinessBooking ? "business" : "provider"} about service booking error:`,
          notificationError,
        );
      }

      return res.status(201).json({
        success: true,
        message: isBusinessBooking
          ? "Service booking created and sent to business for staff assignment"
          : "Service booking created and sent to provider",
        ...(isBusinessBooking
          ? { businessNotified: recipientNotified }
          : { providerNotified: recipientNotified }),
        data: this.prepareBookingResponse(booking),
      });
    } catch (error) {
      console.error("Create service booking error:", error);
      return res.status(500).json({
        success: false,
        message: "Error creating service booking",
        error: error.message,
      });
    }
  }

  async getDirectionsWithFallback(origin, destination) {
    try {
      console.log("🗺️ Attempting real directions API");
      const result = await geolocationService.getDirections(
        origin,
        destination,
        "driving",
      );
      console.log("✅ Real directions successful");
      return result;
    } catch (error) {
      console.warn(
        "⚠️ Directions API failed, using Haversine estimate:",
        error.message,
      );

      // Fallback: Calculate straight-line distance
      const distance = this.calculateDistance(
        origin[1],
        origin[0], // latitude, longitude
        destination[1],
        destination[0],
      );

      // Ensure minimum distance of 0.5km to avoid 0 pricing
      const finalDistance = distance < 0.5 ? 0.5 : distance;

      console.log(
        "📍 Calculated distance:",
        distance,
        "km -> Using:",
        finalDistance,
        "km",
      );

      return {
        distance: {
          value: finalDistance.toFixed(2),
          unit: "km",
        },
        duration: {
          value: Math.ceil(finalDistance * 2), // Estimate: 2 min per km
          unit: "minutes",
        },
        isEstimate: true,
      };
    }
  }

  async searchProviders(req, res) {
    try {
      const { location } = req.body || {};
      const normalizedServiceName = String(
        req.body?.serviceName ?? req.body?.service?.serviceName ?? "",
      ).trim();
      const normalizedJobService = String(
        req.body?.jobService ??
          req.body?.["job.service"] ??
          req.body?.job?.service ??
          "",
      ).trim();
      const normalizedBusinessName = String(
        req.body?.businessName ?? req.body?.BusinessName ?? "",
      ).trim();
      const normalizedSearch = String(req.body?.search ?? "").trim();
      const fixedPrice =
        req.body?.fixedPrice ?? req.body?.serviceName?.fixedPrice;
      const minimumRating = req.body?.rating;

      if (
        normalizedSearch &&
        (normalizedSearch.length < SEARCH_MIN_LENGTH ||
          normalizedSearch.length > SEARCH_MAX_LENGTH)
      ) {
        return res.status(400).json({
          success: false,
          message: `search must be between ${SEARCH_MIN_LENGTH} and ${SEARCH_MAX_LENGTH} characters`,
        });
      }

      const parsedFixedPrice =
        fixedPrice === undefined || fixedPrice === ""
          ? undefined
          : Number(fixedPrice);
      const parsedMinimumRating =
        minimumRating === undefined || minimumRating === ""
          ? undefined
          : Number(minimumRating);

      if (
        parsedFixedPrice !== undefined &&
        (!Number.isFinite(parsedFixedPrice) || parsedFixedPrice < 0)
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message: "fixedPrice must be a non-negative number",
          });
      }
      if (
        parsedMinimumRating !== undefined &&
        (!Number.isFinite(parsedMinimumRating) ||
          parsedMinimumRating < 0 ||
          parsedMinimumRating > 5)
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message: "rating must be a number between 0 and 5",
          });
      }

      if (
        !normalizedSearch &&
        !normalizedServiceName &&
        !normalizedJobService &&
        !normalizedBusinessName
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Provide search, serviceName, jobService, businessName, or a combination",
        });
      }

      let latitude;
      let longitude;
      if (typeof location === "string" && location.trim()) {
        const geocodedLocation = await this.geocodeWithFallback(
          location.trim(),
        );
        latitude = Number(geocodedLocation.latitude);
        longitude = Number(geocodedLocation.longitude);
      } else {
        latitude = Number(
          location?.latitude ??
            location?.coordinates?.[1] ??
            req.body?.latitude,
        );
        longitude = Number(
          location?.longitude ??
            location?.coordinates?.[0] ??
            req.body?.longitude,
        );
      }

      if (
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
      ) {
        return res.status(400).json({
          success: false,
          message:
            "location must include valid latitude and longitude, or be an address string",
        });
      }

      const providers = await this.findNearbyProviders(
        { latitude, longitude },
        null,
        null,
        null,
        normalizedServiceName || null,
        normalizedJobService || null,
        parsedFixedPrice,
        parsedMinimumRating,
        normalizedBusinessName || null,
        true,
        normalizedSearch || null,
      );
      const nearbyProviders = providers.map(
        ({ _raw, ...provider }) => provider,
      );

      return res.status(200).json({
        success: true,
        search: normalizedSearch || undefined,
        serviceName: normalizedServiceName || undefined,
        jobService: normalizedJobService || undefined,
        businessName: normalizedBusinessName || undefined,
        fixedPrice: parsedFixedPrice,
        rating: parsedMinimumRating,
        location: { latitude, longitude },
        count: nearbyProviders.length,
        nearbyProviders,
      });
    } catch (error) {
      console.error("Search nearby providers error:", error);
      return res.status(500).json({
        success: false,
        message: "Error searching nearby providers",
        error: error.message,
      });
    }
  }

  async searchGeneralProviders(req, res) {
    try {
      const normalizedServiceName = String(
        req.body?.serviceName ?? req.body?.service?.serviceName ?? "",
      ).trim();
      const normalizedJobService = String(
        req.body?.jobService ??
          req.body?.["job.service"] ??
          req.body?.job?.service ??
          "",
      ).trim();
      const normalizedBusinessName = String(
        req.body?.businessName ?? req.body?.BusinessName ?? "",
      ).trim();
      const normalizedSearch = String(req.body?.search ?? "").trim();
      const fixedPrice =
        req.body?.fixedPrice ?? req.body?.serviceName?.fixedPrice;
      const minimumRating = req.body?.rating;

      if (
        normalizedSearch &&
        (normalizedSearch.length < SEARCH_MIN_LENGTH ||
          normalizedSearch.length > SEARCH_MAX_LENGTH)
      ) {
        return res.status(400).json({
          success: false,
          message: `search must be between ${SEARCH_MIN_LENGTH} and ${SEARCH_MAX_LENGTH} characters`,
        });
      }

      const parsedFixedPrice =
        fixedPrice === undefined || fixedPrice === ""
          ? undefined
          : Number(fixedPrice);
      const parsedMinimumRating =
        minimumRating === undefined || minimumRating === ""
          ? undefined
          : Number(minimumRating);

      if (
        parsedFixedPrice !== undefined &&
        (!Number.isFinite(parsedFixedPrice) || parsedFixedPrice < 0)
      ) {
        return res.status(400).json({
          success: false,
          message: "fixedPrice must be a non-negative number",
        });
      }
      if (
        parsedMinimumRating !== undefined &&
        (!Number.isFinite(parsedMinimumRating) ||
          parsedMinimumRating < 0 ||
          parsedMinimumRating > 5)
      ) {
        return res.status(400).json({
          success: false,
          message: "rating must be a number between 0 and 5",
        });
      }

      if (
        !normalizedSearch &&
        !normalizedServiceName &&
        !normalizedJobService &&
        !normalizedBusinessName
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Provide search, serviceName, jobService, businessName, or a combination",
        });
      }

      const escapeRegex = (value) =>
        value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const serviceNameRegex = normalizedServiceName
        ? new RegExp(`^${escapeRegex(normalizedServiceName)}$`, "i")
        : null;
      const businessNameRegex = normalizedBusinessName
        ? new RegExp(escapeRegex(normalizedBusinessName), "i")
        : null;
      const searchRegexes = buildSearchRegexes(normalizedSearch);

      const productMatches = searchRegexes.length
        ? await Product.find({
            status: "approved",
            $or: searchRegexes.flatMap((regex) => [
              { name: regex },
              { description: regex },
            ]),
          })
            .select("owner ownerModel ownerType name description productImage price quantity currency")
            .populate("owner", "fullName BusinessName profilePicture")
            .sort({ createdAt: -1 })
            .limit(100)
            .lean()
        : [];
      const getProductOwnerId = (owner) => owner?._id || owner;
      const productProviderIds = productMatches
        .filter((product) => product.ownerType === "provider")
        .map((product) => getProductOwnerId(product.owner));
      const productBusinessIds = productMatches
        .filter((product) => product.ownerType === "business")
        .map((product) => getProductOwnerId(product.owner));

      const clockedInProviderIds = await Staff.distinct("provider", {
        status: "ACTIVE",
        "onDuty.active": true,
        provider: { $ne: null },
      });

      const providerServiceFilters = [];
      if (normalizedJobService) {
        providerServiceFilters.push({
          job: { $elemMatch: { service: normalizedJobService } },
        });
      }
      if (serviceNameRegex || parsedFixedPrice !== undefined) {
        providerServiceFilters.push({
          service: {
            $elemMatch: {
              ...(serviceNameRegex ? { serviceName: serviceNameRegex } : {}),
              ...(parsedFixedPrice !== undefined
                ? { fixedPrice: parsedFixedPrice }
                : {}),
            },
          },
        });
      }

      const providerQuery = {
        ...(clockedInProviderIds.length
          ? { _id: { $nin: clockedInProviderIds } }
          : {}),
        isActive: true,
        isDeleted: { $ne: true },
        kycVerified: true,
        ...(parsedMinimumRating !== undefined
          ? { "rating.average": { $gte: parsedMinimumRating } }
          : {}),
        ...(businessNameRegex ? { BusinessName: businessNameRegex } : {}),
        ...(providerServiceFilters.length === 1
          ? providerServiceFilters[0]
          : providerServiceFilters.length > 1
            ? { $and: providerServiceFilters }
            : {}),
      };
      const providerSearchQuery = searchRegexes.length
        ? {
            $and: [
              providerQuery,
              {
                $or: searchRegexes.flatMap((regex) => [
                  { fullName: regex },
                  { BusinessName: regex },
                  { "service.serviceName": regex },
                  { "job.service": regex },
                  { "job.title": regex },
                  ...(productProviderIds.length
                    ? [{ _id: { $in: productProviderIds } }]
                    : []),
                ]),
              },
            ],
          }
        : providerQuery;

      let rawProviders = await Provider.find(providerSearchQuery)
        .select(
          "fullName email profilePicture BusinessName accountType service job rating completedJobs startingPrice currentLocation lastLocationUpdate vehicleProductionYear availability isOnline kycVerified",
        )
        .lean()
        .limit(MAX_PROVIDERS_RETURNED);

      const providerIds = rawProviders.map((provider) => provider._id);
      const disqualified = providerIds.length
        ? await Booking.distinct("providerId", {
            providerId: { $in: providerIds },
            status: { $nin: ELIGIBLE_ACTIVE_STATUSES },
          })
        : [];
      const disqualifiedSet = new Set(disqualified.map(String));
      rawProviders = rawProviders.filter(
        (provider) => !disqualifiedSet.has(String(provider._id)),
      );
      const sellerProductFilters = [];
      if (productProviderIds.length) {
        sellerProductFilters.push({
          ownerType: "provider",
          owner: { $in: productProviderIds },
        });
      }
      if (productBusinessIds.length) {
        sellerProductFilters.push({
          ownerType: "business",
          owner: { $in: productBusinessIds },
        });
      }
      const sellerProducts = sellerProductFilters.length
        ? await Product.find({
            status: "approved",
            $or: sellerProductFilters,
          })
            .select("owner ownerType name description productImage price quantity currency")
            .lean()
        : [];
      const productsByOwner = new Map();
      for (const product of sellerProducts) {
        const ownerKey = `${product.ownerType}:${String(getProductOwnerId(product.owner))}`;
        if (!productsByOwner.has(ownerKey)) productsByOwner.set(ownerKey, []);
        productsByOwner.get(ownerKey).push({
          _id: product._id,
          name: product.name,
          description: product.description,
          productImage: product.productImage,
          price: product.price,
          quantity: product.quantity,
          currency: product.currency,
        });
      }

      const businessServiceFilters = [];
      if (normalizedServiceName || parsedFixedPrice !== undefined) {
        businessServiceFilters.push({
          service: {
            $elemMatch: {
              ...(serviceNameRegex ? { serviceName: serviceNameRegex } : {}),
              ...(parsedFixedPrice !== undefined
                ? { fixedPrice: parsedFixedPrice }
                : {}),
            },
          },
        });
      }
      if (normalizedJobService) {
        const jobServiceRegex = new RegExp(
          `^${escapeRegex(normalizedJobService)}$`,
          "i",
        );
        businessServiceFilters.push({
          $or: [
            { businessCategory: jobServiceRegex },
            { service: { $elemMatch: { serviceName: jobServiceRegex } } },
          ],
        });
      }

      const businessQuery = {
        isActive: true,
        isDeleted: { $ne: true },
        kycVerified: true,
        ...(parsedMinimumRating !== undefined
          ? { "rating.average": { $gte: parsedMinimumRating } }
          : {}),
        ...(businessNameRegex ? { BusinessName: businessNameRegex } : {}),
        ...(businessServiceFilters.length === 1
          ? businessServiceFilters[0]
          : businessServiceFilters.length > 1
            ? { $and: businessServiceFilters }
            : {}),
      };
      const businessSearchQuery = searchRegexes.length
        ? {
            $and: [
              businessQuery,
              {
                $or: searchRegexes.flatMap((regex) => [
                  { BusinessName: regex },
                  { fullName: regex },
                  { "service.serviceName": regex },
                  { businessCategory: regex },
                  ...(productBusinessIds.length
                    ? [{ _id: { $in: productBusinessIds } }]
                    : []),
                ]),
              },
            ],
          }
        : businessQuery;

      const rawBusinesses = await Business.find(businessSearchQuery)
        .select(
          "fullName BusinessName email profilePicture service businessCategory rating currentLocation lastLocationUpdate lastSeenAt availability isOnline kycVerified availableDays businessHours timezone",
        )
        .lean()
        .limit(MAX_PROVIDERS_RETURNED);

      const onlineThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );
      const hasFreshLocation = (account) =>
        Boolean(
          account.currentLocation?.coordinates?.length &&
            account.lastLocationUpdate &&
            new Date(account.lastLocationUpdate) >= onlineThreshold,
        );

      const providers = rawProviders.map((provider) => ({
        id: provider._id,
        accountType: "provider",
        providerAccountType: provider.accountType,
        fullName: provider.fullName,
        BusinessName: provider.BusinessName,
        email: provider.email,
        profilePicture: provider.profilePicture,
        rating: provider.rating,
        completedJobs: provider.completedJobs,
        startingPrice: provider.startingPrice,
        currentLocation: provider.currentLocation,
        kycVerified: provider.kycVerified === true,
        products: productsByOwner.get(`provider:${String(provider._id)}`) || [],
        online:
          provider.availability?.isAvailable === true &&
          hasFreshLocation(provider),
        services: serviceNameRegex
          ? (provider.service || []).filter((item) =>
              serviceNameRegex.test(item.serviceName || ""),
            )
          : provider.service,
        jobs: normalizedJobService
          ? (provider.job || []).filter(
              (item) => item.service === normalizedJobService,
            )
          : undefined,
      }));

      const businesses = rawBusinesses.map((business) => ({
        id: business._id,
        accountType: "business",
        fullName: business.fullName || business.BusinessName,
        BusinessName: business.BusinessName,
        email: business.email,
        profilePicture: business.profilePicture,
        rating: business.rating,
        currentLocation: business.currentLocation,
        lastLocationUpdate: business.lastLocationUpdate,
        kycVerified: business.kycVerified === true,
        products: productsByOwner.get(`business:${String(business._id)}`) || [],
        online: hasFreshLocation(business),
        services: serviceNameRegex
          ? (business.service || []).filter((item) =>
              serviceNameRegex.test(item.serviceName || ""),
            )
          : business.service,
        jobs: undefined,
      }));

      const accounts = [...providers, ...businesses]
        .sort(
          (a, b) =>
            (b.rating?.average ?? 0) - (a.rating?.average ?? 0),
        )
        .slice(0, MAX_PROVIDERS_RETURNED);

      return res.status(200).json({
        success: true,
        search: normalizedSearch || undefined,
        serviceName: normalizedServiceName || undefined,
        jobService: normalizedJobService || undefined,
        businessName: normalizedBusinessName || undefined,
        fixedPrice: parsedFixedPrice,
        rating: parsedMinimumRating,
        count: accounts.length,
        providers: accounts,
        productCount: productMatches.length,
        products: productMatches,
      });
    } catch (error) {
      console.error("Search general providers error:", error);
      return res.status(500).json({
        success: false,
        message: "Error searching general providers",
        error: error.message,
      });
    }
  }

  async findNearbyProviders(
    coordinates,
    serviceType,
    subCategory,
    modeOfDelivery = null,
    serviceName = null,
    jobService = null,
    fixedPrice = undefined,
    minimumRating = undefined,
    businessName = null,
    includeBusinesses = false,
    search = null,
  ) {
    try {
      const modeOfDeliveryMap = {
        car: "car_driver",
        bike: "motorbike_rider",
        bicycle: "bicycle_courier",
        walking: "running_errands",
        truck: "truck_driver",
      };

      const normalizedModeOfDelivery = modeOfDelivery
        ? String(modeOfDelivery).trim().toLowerCase()
        : null;

      const radiusKm = normalizedModeOfDelivery
        ? (PROVIDER_RADIUS[normalizedModeOfDelivery] ?? PROVIDER_RADIUS.default)
        : PROVIDER_RADIUS.default;

      // Stale location cutoff
      const staleThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );

      const normalizedJobService = jobService
        ? String(jobService).trim()
        : serviceType;
      const jobQuery = normalizedModeOfDelivery
        ? {
            $elemMatch: {
              title: modeOfDeliveryMap[normalizedModeOfDelivery],
            },
          }
        : subCategory
          ? {
              $elemMatch: { service: normalizedJobService, title: subCategory },
            }
          : normalizedJobService
            ? { $elemMatch: { service: normalizedJobService } }
            : null;
      const normalizedServiceName = serviceName
        ? String(serviceName).trim()
        : null;
      const normalizedBusinessName = businessName
        ? String(businessName).trim()
        : null;
      const serviceNameRegex = normalizedServiceName
        ? new RegExp(
            `^${normalizedServiceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
            "i",
          )
        : null;
      const businessNameRegex = normalizedBusinessName
        ? new RegExp(
            normalizedBusinessName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
            "i",
          )
        : null;
      // Free-text search: partial, case-insensitive, OR across names and
      // services. ANDed onto the rest of the query (which may have its own $or).
      const normalizedSearch = search ? String(search).trim() : null;
      const searchRegexes = buildSearchRegexes(normalizedSearch);
      // When searching providers and businesses together, don't surface a
      // provider as an independent option while they're clocked in as staff.
      // Their business remains discoverable through the business results.
      const clockedInProviderIds = includeBusinesses
        ? await Staff.distinct("provider", {
            status: "ACTIVE",
            "onDuty.active": true,
            provider: { $ne: null },
          })
        : [];
      const providerServiceFilters = [
        ...(jobQuery ? [{ job: jobQuery }] : []),
        ...(serviceNameRegex || fixedPrice !== undefined
          ? [
              {
                service: {
                  $elemMatch: {
                    ...(serviceNameRegex
                      ? { serviceName: serviceNameRegex }
                      : {}),
                    ...(fixedPrice !== undefined ? { fixedPrice } : {}),
                  },
                },
              },
            ]
          : []),
      ];
      const providerServiceQuery =
        fixedPrice !== undefined
          ? {
              $and: [
                ...(jobQuery ? [{ job: jobQuery }] : []),
                {
                  service: {
                    $elemMatch: {
                      ...(serviceNameRegex
                        ? { serviceName: serviceNameRegex }
                        : {}),
                      fixedPrice,
                    },
                  },
                },
              ],
            }
          : providerServiceFilters.length === 1
            ? providerServiceFilters[0]
            : providerServiceFilters.length > 1
              ? { $or: providerServiceFilters }
              : {};

      const baseQuery = {
        ...(clockedInProviderIds.length
          ? { _id: { $nin: clockedInProviderIds } }
          : {}),
        isActive: true,
        isDeleted: { $ne: true },
        "availability.isAvailable": true,
        "currentLocation.coordinates": { $exists: true, $ne: [] },
        lastLocationUpdate: { $gte: staleThreshold }, // Fresh location only
        ...(minimumRating !== undefined
          ? { "rating.average": { $gte: minimumRating } }
          : {}),
        ...(businessNameRegex ? { BusinessName: businessNameRegex } : {}),
        ...providerServiceQuery,
      };
      const providerQuery = searchRegexes.length
        ? {
            $and: [
              baseQuery,
              {
                $or: searchRegexes.flatMap((regex) => [
                  { fullName: regex },
                  { BusinessName: regex },
                  { "service.serviceName": regex },
                ]),
              },
            ],
          }
        : baseQuery;

      // ── Geo query ──────────────────────────────────────────────────────────────
      let rawProviders = await Provider.aggregate([
        {
          $geoNear: {
            // The providers collection may have other geospatial indexes.
            // Select the GeoJSON location index explicitly so MongoDB does not
            // have to infer which 2dsphere index to use.
            key: "currentLocation",
            near: {
              type: "Point",
              coordinates: [coordinates.longitude, coordinates.latitude],
            },
            distanceField: "distanceFromPickup", // meters
            maxDistance: radiusKm * 1000,
            spherical: true,
            query: providerQuery,
          },
        },
        {
          $project: {
            fullName: 1,
            email: 1,
            profilePicture: 1,
            BusinessName: 1,
            accountType: 1,
            service: 1,
            job: 1,
            rating: 1,
            completedJobs: 1,
            startingPrice: 1,
            currentLocation: 1,
            lastLocationUpdate: 1,
            distanceFromPickup: 1,
            vehicleProductionYear: 1,
          },
        },
        { $limit: 30 }, // fetch more, filter down after booking check
      ]);

      const businessServiceFilters = [];
      if (normalizedServiceName || fixedPrice !== undefined) {
        businessServiceFilters.push({
          service: {
            $elemMatch: {
              ...(serviceNameRegex ? { serviceName: serviceNameRegex } : {}),
              ...(fixedPrice !== undefined ? { fixedPrice } : {}),
            },
          },
        });
      }
      if (normalizedJobService) {
        const jobServiceRegex = new RegExp(
          `^${normalizedJobService.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
          "i",
        );
        businessServiceFilters.push({
          $or: [
            { businessCategory: jobServiceRegex },
            { service: { $elemMatch: { serviceName: jobServiceRegex } } },
          ],
        });
      }
      const businessQuery = {
        isActive: true,
        isDeleted: { $ne: true },
        "currentLocation.coordinates": { $exists: true, $ne: [] },
        // Online = toggled available + socket/heartbeat says online + a
        // heartbeat recently enough to cover disconnects we never saw.
        "availability.isAvailable": true,
        isOnline: true,
        lastSeenAt: { $gte: staleThreshold },
        ...(minimumRating !== undefined
          ? { "rating.average": { $gte: minimumRating } }
          : {}),
        ...(businessNameRegex ? { BusinessName: businessNameRegex } : {}),
        ...(businessServiceFilters.length === 1
          ? businessServiceFilters[0]
          : businessServiceFilters.length > 1
            ? fixedPrice !== undefined
              ? { $and: businessServiceFilters }
              : { $or: businessServiceFilters }
            : {}),
      };

      let rawBusinesses = [];
      if (includeBusinesses) {
        rawBusinesses = await Business.aggregate([
          {
            $geoNear: {
              key: "currentLocation",
              near: {
                type: "Point",
                coordinates: [coordinates.longitude, coordinates.latitude],
              },
              distanceField: "distanceFromPickup",
              maxDistance: radiusKm * 1000,
              spherical: true,
              query: searchRegexes.length
                ? {
                    $and: [
                      businessQuery,
                      {
                        $or: searchRegexes.flatMap((regex) => [
                          { BusinessName: regex },
                          { fullName: regex },
                          { "service.serviceName": regex },
                          { businessCategory: regex },
                        ]),
                      },
                    ],
                  }
                : businessQuery,
            },
          },
          {
            $project: {
              fullName: 1,
              BusinessName: 1,
              email: 1,
              profilePicture: 1,
              service: 1,
              businessCategory: 1,
              rating: 1,
              currentLocation: 1,
              lastLocationUpdate: 1,
              lastSeenAt: 1,
              availableDays: 1,
              businessHours: 1,
              timezone: 1,
              distanceFromPickup: 1,
            },
          },
          { $limit: 30 },
        ]);

        // ── Keep only open businesses; staff is informational, not eligibility ──
        const now = new Date();
        rawBusinesses = rawBusinesses.filter((business) =>
          businessService.isWithinBusinessHours(business, now),
        );
        const onDutyCounts = await staffService.countOnDutyStaffByBusiness(
          rawBusinesses.map((business) => business._id),
        );
        rawBusinesses = rawBusinesses
          .map((business) => ({
            ...business,
            onDutyStaffCount: onDutyCounts.get(String(business._id)) || 0,
          }));
      }

      // ── Filter out providers with disqualifying active bookings ────────────────
      const providerIds = rawProviders.map((p) => p._id);

      // Find any provider who has an active booking NOT in the eligible set
      const disqualified = providerIds.length
        ? await Booking.distinct("providerId", {
            providerId: { $in: providerIds },
            status: { $nin: ELIGIBLE_ACTIVE_STATUSES },
          })
        : [];

      const disqualifiedSet = new Set(disqualified.map(String));

      rawProviders = rawProviders.filter(
        (p) => !disqualifiedSet.has(String(p._id)),
      );

      // ── Build per-provider ETA + distances ─────────────────────────────────────
      const providers = rawProviders
        .map((p) => {
          const distanceFromPickupKm = parseFloat(
            (p.distanceFromPickup / 1000).toFixed(2),
          );

          // ETA: estimate provider travel time to pickup
          // Bike avg ~15 km/h in Lagos traffic, Car avg ~20 km/h
          const avgSpeedKmh = normalizedModeOfDelivery === "bike" ? 15 : 20;
          const providerETAMinutes = Math.ceil(
            (distanceFromPickupKm / avgSpeedKmh) * 60,
          );

          const isStale =
            !p.lastLocationUpdate ||
            new Date(p.lastLocationUpdate) < staleThreshold;

          return {
            id: p._id,
            accountType: "provider",
            providerAccountType: p.accountType,
            fullName: p.fullName,
            BusinessName: p.BusinessName,
            email: p.email,
            profilePicture: p.profilePicture,
            rating: p.rating,
            completedJobs: p.completedJobs,
            startingPrice: p.startingPrice,
            currentLocation: p.currentLocation,
            services: serviceNameRegex
              ? (p.service || []).filter((item) =>
                  serviceNameRegex.test(item.serviceName || ""),
                )
              : p.service,
            jobs: normalizedJobService
              ? (p.job || []).filter(
                  (item) => item.service === normalizedJobService,
                )
              : undefined,
            distanceFromPickup: distanceFromPickupKm, // km
            providerETA: {
              value: providerETAMinutes,
              unit: "minutes",
            },
            locationFresh: !isStale,
            _raw: p, // used internally, stripped before response
          };
        });
      const businesses = rawBusinesses.map((business) => {
        const distanceFromPickupKm = parseFloat(
          (business.distanceFromPickup / 1000).toFixed(2),
        );
        const providerETAMinutes = Math.ceil(
          (distanceFromPickupKm / 20) * 60,
        );

        return {
          id: business._id,
          accountType: "business",
          fullName: business.fullName || business.BusinessName,
          BusinessName: business.BusinessName,
          email: business.email,
          profilePicture: business.profilePicture,
          rating: business.rating,
          currentLocation: business.currentLocation,
          lastLocationUpdate: business.lastLocationUpdate,
          onDutyStaffCount: business.onDutyStaffCount,
          services: serviceNameRegex
            ? (business.service || []).filter((item) =>
                serviceNameRegex.test(item.serviceName || ""),
              )
            : business.service,
          jobs: undefined,
          distanceFromPickup: distanceFromPickupKm,
          providerETA: {
            value: providerETAMinutes,
            unit: "minutes",
          },
          locationFresh: true,
          _raw: business,
        };
      });
      const nearbyAccounts = [...providers, ...businesses]
        // Sort: fresh location first, then by proximity, then rating as tiebreak
        .sort((a, b) => {
          if (a.locationFresh !== b.locationFresh)
            return a.locationFresh ? -1 : 1;
          if (a.distanceFromPickup !== b.distanceFromPickup)
            return a.distanceFromPickup - b.distanceFromPickup;
          return (b.rating?.average ?? 0) - (a.rating?.average ?? 0);
        })
        .slice(0, MAX_PROVIDERS_RETURNED);

      console.log(
        `✅ ${nearbyAccounts.length} eligible accounts within ${radiusKm}km (${normalizedModeOfDelivery ?? serviceType})`,
      );
      return nearbyAccounts;
    } catch (error) {
      console.error("❌ findNearbyProviders error:", error);
      return [];
    }
  }
  /* -----------------------------
     Helper Methods
  ------------------------------*/
  isTransportLogistics(serviceType, subCategory = null) {
    const transportKeywords = [
      "transport",
      "logistics",
      "delivery",
      "courier",
      "moving",
      "taxi",
      "ride",
    ];

    const normalizedServiceType = serviceType
      ? String(serviceType).toLowerCase()
      : "";
    const normalizedSubCategory = subCategory
      ? String(subCategory).toLowerCase()
      : "";

    if (!normalizedServiceType && !normalizedSubCategory) return false;

    return transportKeywords.some(
      (keyword) =>
        normalizedServiceType.includes(keyword) ||
        normalizedSubCategory.includes(keyword),
    );
  }

  calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Earth radius in km
    const dLat = this.toRad(lat2 - lat1);
    const dLon = this.toRad(lon2 - lon1);

    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.toRad(lat1)) *
        Math.cos(this.toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const distance = R * c;

    return Math.round(distance * 100) / 100;
  }

  toRad(degrees) {
    return degrees * (Math.PI / 180);
  }

  async mockGeocode(address) {
    // Mock Lagos coordinates with address-based variation
    const baseLat = 6.5244;
    const baseLng = 3.3792;

    // Simple hash function for address-based seeding
    let hash = 0;
    for (let i = 0; i < address.length; i++) {
      const char = address.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }

    // Use hash to generate consistent but varied offsets
    const seed = Math.abs(hash % 1000) / 1000;
    const latOffset = (seed - 0.5) * 0.3; // ±17km variation based on address
    const lngOffset = (((seed * 7) % 1) - 0.5) * 0.3; // Different seed for longitude

    return {
      latitude: baseLat + latOffset,
      longitude: baseLng + lngOffset,
      formattedAddress: address,
    };
  }

  async notifyProvidersForFastestFinger(booking, providers) {
    // Notify all providers in parallel, don't block response
    Promise.all(
      providers.map((provider) =>
        notificationService
          .notifyProvider(provider.id, {
            type: "new_booking_request",
            title: "🔔 New Booking Request",
            message: `New ${booking.serviceType} booking nearby - ${booking.distance?.value || "N/A"} km away. Please respond within 2 minutes to accept.`,
            bookingId: booking._id,
            scheduleDate: booking.scheduleDate,
            serviceType: booking.serviceType,
            pickupAddress: booking.pickupLocation?.address,
            dropoffAddress: booking.dropoffLocation?.address,
            distance: booking.distance?.value,
            packageImage: booking.packageImage,
            calculatedPrice: booking.driverReceives,
            urgency: "high",
          })
          .catch((err) => {
            console.error(
              `❌ Failed to notify provider ${provider.id}:`,
              err.message,
            );
          }),
      ),
    ).catch((err) => {
      console.error("❌ Error notifying providers:", err.message);
    });
  }
  async acceptJobCompleted(req, res) {
    try {
      const bookingId = req.params.id;
      const userId = req.user.id;
      const { score, review, tipAmount } = req.body;
      const numericScore =
        score !== undefined && score !== null ? Number(score) : undefined;

      if (
        numericScore !== undefined &&
        (!Number.isFinite(numericScore) || numericScore < 1 || numericScore > 5)
      ) {
        return res.status(400).json({
          success: false,
          message: "Rating score must be between 1 and 5",
        });
      }

      if (tipAmount !== undefined) {
        const normalizedTip = Number(tipAmount);
        if (!Number.isFinite(normalizedTip) || normalizedTip <= 0) {
          return res.status(400).json({
            success: false,
            message: "tipAmount must be a positive number",
          });
        }
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        status: {
          $in: ["completed", "user_accepted_completion", "funds_released"],
        },
        userId,
      })
        .populate("providerId", "fullName rating reviews")
        .populate("userId", "fullName profilePicture");

      if (!booking) {
        return res.status(400).json({
          success: false,
          message: "Booking not marked completed by provider",
        });
      }

      if (
        ["user_accepted_completion", "funds_released"].includes(booking.status)
      ) {
        return res.status(409).json({
          success: false,
          message: "Job completion already accepted",
        });
      }

      const providerId = booking.providerId?._id || booking.providerId;

      if (tipAmount !== undefined && booking.tipAmount) {
        return res.status(409).json({
          success: false,
          message: "Tip already added for this booking",
        });
      }

      booking.status = "user_accepted_completion";

      if (numericScore !== undefined || review) {
        booking.rating = {
          score: numericScore,
          review,
          ratedAt: new Date(),
        };
      }

      await booking.save();

      if (providerId && numericScore !== undefined) {
        const providerDoc =
          await Provider.findById(providerId).select("rating reviews");

        if (providerDoc) {
          const currentAverage = providerDoc.rating?.average || 0;
          const currentCount = providerDoc.rating?.count || 0;
          const nextCount = currentCount + 1;
          const nextAverage =
            (currentAverage * currentCount + numericScore) / nextCount;

          providerDoc.rating.average = Math.round(nextAverage * 100) / 100;
          providerDoc.rating.count = nextCount;

          providerDoc.reviews.push({
            bookingId: booking._id,
            userId: booking.userId?._id || booking.userId,
            userName: booking.userId?.fullName,
            userAvatar: booking.userId?.profilePicture,
            score: numericScore,
            review,
            serviceType: booking.serviceType,
            ratedAt: new Date(),
          });

          await providerDoc.save();
        }
      }

      // 💰 Release escrow to provider
      let escrowReleased = false;
      try {
        await paymentService.releaseEscrow(bookingId, userId);
        escrowReleased = true;
        console.log(`✅ Escrow released for booking ${bookingId}`);
      } catch (escrowErr) {
        console.error(
          `❌ Failed to release escrow for booking ${bookingId}:`,
          escrowErr.message,
        );
        // Don't fail the entire request if escrow release fails
      }

      let tipResult = null;
      if (tipAmount !== undefined) {
        tipResult = await WalletService.tipProviderFromWallet(
          userId,
          providerId,
          tipAmount,
          booking._id,
          notificationService,
        );
        booking.tipAmount = Number(tipAmount);
      }

      await booking.save();

      if (booking.businessId) {
        await notificationService.notifyBusiness(booking.businessId, {
          type: "job_completed_confirmed",
          title: "Business Booking Completed",
          message: escrowReleased
            ? `The customer confirmed completion of the ${booking.subCategory} service. The payout has been released to your business wallet.`
            : `The customer confirmed completion of the ${booking.subCategory} service, but the payout could not be released. Please contact support.`,
          bookingId: booking._id,
          userId,
        });
        const assignedProviderIds = [
          ...new Set(
            (booking.assignedStaff || [])
              .map((assignment) => assignment.provider?._id || assignment.provider)
              .filter(Boolean)
              .map(String),
          ),
        ];
        await Promise.all(
          assignedProviderIds.map((assignedProviderId) =>
            notificationService.notifyProvider(assignedProviderId, {
              type: "job_completed_confirmed",
              title: "Job Completion Confirmed",
              message: escrowReleased
                ? `The customer confirmed completion of the ${booking.subCategory || "service"} service. The payout has been released to the business.`
                : `The customer confirmed completion of the ${booking.subCategory || "service"} service, but the payout could not be released. Please contact the business or support.`,
              bookingId: booking._id,
              userId,
            }),
          ),
        );
      } else if (providerId) {
        await notificationService.notifyProvider(providerId, {
          type: "job_completed_confirmed",
          title: "Job Completion Confirmed.🥳",
          message: `Your customer confirmed completion of the ${booking.subCategory} service. Your payment has been released. Note that you will be able to withdraw the payment after 24 hours. Check your transaction history for details.`,
          bookingId: booking._id,
          userId,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Job completed accepted successfully",
        data: {
          booking,
          escrowReleased,
          tip: tipResult ? tipResult.transaction : null,
        },
      });
    } catch (error) {
      console.error("Accept job completion error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to accept job completion",
        error: error.message,
      });
    }
  }

  async disputeJobCompleted(req, res) {
    try {
      const bookingId = req.params.id;
      const userId = req.user.id;
      const { reason } = req.body;

      if (!reason || String(reason).trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: "reason is required",
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        status: {
          $in: ["completed", "user_accepted_completion", "funds_released"],
        },
        userId,
      })
        .populate("providerId", "fullName email")
        .populate("userId", "fullName profilePicture");

      if (!booking) {
        return res.status(400).json({
          success: false,
          message: "Booking not found or not eligible for dispute",
        });
      }

      const providerId = booking.providerId?._id || booking.providerId;

      // Mark booking as disputed
      booking.status = "disputed";
      booking.disputeRaisedAt = new Date();
      booking.disputeRaisedBy = userId;
      booking.disputeReason = reason;

      await booking.save();

      try {
        await Promise.all([
          notificationService.notifyProvider(providerId, {
            type: "booking_disputed",
            title: "⚠️ Dispute Raised",
            message: `A customer has raised a dispute regarding the ${booking.serviceType} booking. Our team will review and contact you shortly.`,
            bookingId: booking._id,
            userId,
            reason,
            additionalInfo: {
              reason,
              service: booking.serviceType,
              note: "Our team will investigate this matter and send you feedback within 48 hours.",
            },
          }),
          notificationService.notifyUser(userId, {
            type: "booking_disputed",
            title: "⚠️ Dispute Submitted",
            message: `Your dispute for the ${booking.serviceType} booking has been submitted successfully. Our team will review it and contact you shortly.`,
            bookingId: booking._id,
            providerId,
            reason,
            additionalInfo: {
              reason,
              service: booking.serviceType,
              note: "Our team will investigate this matter and send you feedback within 48 hours.",
            },
          }),
        ]);
      } catch (notificationErr) {
        console.error(
          `❌ Failed to notify provider about dispute:`,
          notificationErr,
        );
        // Don't fail the entire request if notification fails
      }

      return res.status(200).json({
        success: true,
        message:
          "Dispute raised successfully. Our team will review and contact both parties.",
        data: {
          bookingId: booking._id,
          status: booking.status,
          disputeRaisedAt: booking.disputeRaisedAt,
          reason: booking.disputeReason,
          note: "Our support team will investigate this matter and send feedback within 48 hours.",
        },
      });
    } catch (error) {
      console.error("Dispute job completion error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to raise dispute",
        error: error.message,
      });
    }
  }

  async selectProvider(req, res) {
    try {
      const bookingId = req.params.id;
      const userId = req.user.id;
      const { providerId } = req.body;

      if (!providerId) {
        return res.status(400).json({
          success: false,
          message: "providerId is required",
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        userId,
        status: { $in: ["pending_providers", "awaiting_provider_acceptance"] },
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found or not selectable",
        });
      }

      // Ensure provider was suggested
      if (
        booking.suggestedProviders &&
        !booking.suggestedProviders.some((id) => id.toString() === providerId)
      ) {
        return res.status(400).json({
          success: false,
          message: "Provider was not suggested for this booking",
        });
      }

      const provider = await Provider.findById(providerId).select(
        "vehicleProductionYear job",
      );

      if (!provider) {
        return res.status(404).json({
          success: false,
          message: "Provider not found",
        });
      }

      const scheduleConflict = await findProviderScheduleConflict(
        providerId,
        booking,
        { excludeBookingId: booking._id },
      );
      if (scheduleConflict) {
        return res.status(409).json({
          success: false,
          message: "This provider already has a booking during that time",
          conflictingBookingId: scheduleConflict._id,
        });
      }

      const selectedPricing =
        Array.isArray(booking.providerPricingOptions) &&
        booking.providerPricingOptions.find(
          (p) => String(p.providerId) === String(providerId),
        );

      let finalPricing = selectedPricing || null;

      if (!finalPricing) {
        const isBike = provider.job?.some((j) => j.title === "motorbike_rider");

        const providerMeta = booking.providerDistances.find(
          (p) => String(p.providerId) === String(providerId),
        );

        if (!providerMeta) {
          return res.status(400).json({
            success: false,
            message: "Pricing snapshot for this provider is unavailable",
          });
        }

        const totalDistanceKm =
          booking.distance.value + providerMeta.distanceFromPickup;
        const totalDurationMinutes =
          booking.estimatedDuration.value + providerMeta.providerETAMinutes;

        finalPricing = pricingService.calculateTransportPrice(
          totalDistanceKm,
          booking.subCategory,
          booking.serviceType,
          totalDurationMinutes,
          provider.vehicleProductionYear,
          isBike,
        );
      }

      booking.providerId = providerId;
      const launchPromo = discountService.buildLaunchPromoBreakdown({
        user: await Buyer.findById(userId).lean(),
        booking,
        pricingBreakdown: finalPricing.breakdown ?? {},
        applyDiscount: booking.applyRideDiscount,
      });

      booking.calculatedPrice = launchPromo.totalAmount;
      booking.agreedPrice = launchPromo.agreedPrice;
      booking.totalAmount = launchPromo.totalAmount;
      booking.serviceFee = launchPromo.serviceFee;
      booking.providerCommission = launchPromo.providerCommission;
      booking.driverReceives = launchPromo.providerReceives;
      booking.providerReceives = launchPromo.providerReceives;
      booking.platformEarns = launchPromo.platformEarns;
      booking.pricingBreakdown = {
        breakdown: finalPricing.breakdown ?? null,
        ...launchPromo,
        riderPaysFinal: launchPromo.totalAmount,
        meta: finalPricing.meta ?? null,
      };
      booking.pricingMeta = {
        ...(finalPricing.meta ?? {}),
      };
      booking.payment = {
        ...(booking.payment || {}),
        discount: {
          code: launchPromo.discountCode,
          percent: launchPromo.discountPercent,
          amount: launchPromo.discountAmount,
          applied: launchPromo.discountApplied,
          reason: launchPromo.discountReason,
          maxDiscount: 500,
        },
      };
      booking.selectedAt = new Date();
      booking.status = "awaiting_provider_acceptance";
      await booking.save();

      // booking.providerId = providerId;
      // booking.status = "provider_selected";
      // booking.selectedAt = new Date();

      // await booking.save();

      // Notify provider
      notificationService.notifyProvider(providerId, {
        type: "booking_selected",
        title: "🎉 You've Been Selected!",
        message: `A customer has selected you for a ${booking.serviceType} booking. Please review the details in Hire Alert and accept or ignore the job within 2 minutes.`,
        bookingId: booking._id,
        serviceType: booking.serviceType,
        pickupAddress: booking.pickupLocation?.address,
        dropoffAddress: booking.dropoffLocation?.address,
        budget: booking.driverReceives,
      });

      const bookingResponse = this.prepareBookingResponse(booking);

      return res.status(200).json({
        success: true,
        message: "Provider selected successfully",
        data: {
          booking: bookingResponse,
          pricing: bookingResponse.pricing,
          flowType: "user_selection",
        },
      });
    } catch (error) {
      console.error("Select provider error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to select provider",
        error: error.message,
      });
    }
  }

  // Cancel booking
  async cancelBooking(req, res) {
    try {
      const bookingId = req.params.id;
      const userId = req.user.id;
      const { reason } = req.body;

      const paidStatuses = [
        "paid_escrow",
        "paid_escrow_scheduled",
        "start_job_pending",
        "in_progress",
        "arrived_at_pickup",
        "enroute_to_dropoff",
        "arrived_at_dropoff",
        "disputed",
      ];
      const cancellableStatuses = [
        "pending_providers",
        "awaiting_provider_acceptance",
        "provider_selected",
        "provider_accepted",
        "payment_pending",
        ...paidStatuses,
        "accept_selection",
        "cancellation_requested",
      ];
      let booking = await Booking.findOne({
        _id: bookingId,
        userId,
        status: { $in: cancellableStatuses },
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found or cannot be cancelled",
        });
      }

      if (booking.status === "cancellation_requested") {
        return res.status(409).json({
          success: false,
          message: "A cancellation request is already under review",
        });
      }

      if (paidStatuses.includes(booking.status)) {
        const previousStatus = booking.status;
        booking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            userId,
            status: { $in: paidStatuses },
          },
          {
            $set: {
              status: "cancellation_requested",
              cancellationReason: reason,
              cancellationRequest: {
                status: "pending",
                previousStatus,
                requestedAt: new Date(),
                requestedBy: userId,
              },
            },
          },
          { new: true, runValidators: true },
        );
        if (!booking) {
          return res.status(409).json({
            success: false,
            message: "A cancellation request is already under review",
          });
        }
        await notificationService.notifyUser(userId, {
          type: "booking_cancellation_requested",
          title: "Cancellation Request Received",
          message: `Your cancellation request for ${booking.subCategory || booking.serviceType || "this booking"} is in process. Our team will get back to you soon.`,
          bookingId: booking._id,
          serviceType: booking.serviceType,
          subCategory: booking.subCategory,
          scheduleType: booking.scheduleType,
          scheduleDate: booking.scheduleDate,
          scheduledTime: booking.scheduledTime,
        });
        if (booking.providerId) {
          const serviceLabel =
            [booking.serviceType, booking.subCategory]
              .filter(Boolean)
              .join(" · ") || "this booking";
          const scheduleLabel = [
            booking.scheduleType,
            booking.scheduleDate,
            booking.scheduledTime,
          ]
            .filter(Boolean)
            .join(" · ");
          await notificationService.notifyProvider(booking.providerId, {
            type: "booking_cancellation_requested",
            title: "Buyer Requested Cancellation",
            message: `The buyer has requested cancellation of ${serviceLabel}${scheduleLabel ? ` scheduled for ${scheduleLabel}` : ""}. The request is under review; the booking has not been cancelled yet.${reason ? ` Reason: ${reason}` : ""}`,
            bookingId: booking._id,
            serviceType: booking.serviceType,
            subCategory: booking.subCategory,
            scheduleType: booking.scheduleType,
            scheduleDate: booking.scheduleDate,
            scheduledTime: booking.scheduledTime,
          });
        } else if (booking.businessId) {
          await notificationService.notifyBusiness(booking.businessId, {
            type: "booking_cancellation_requested",
            title: "Buyer Requested Cancellation",
            message: `The buyer has requested cancellation of ${booking.subCategory || booking.serviceType || "this booking"}. The request is under review.${reason ? ` Reason: ${reason}` : ""}`,
            bookingId: booking._id,
            serviceType: booking.serviceType,
            subCategory: booking.subCategory,
          });
        }
        try {
          const {
            sendCancellationRequestAdminEmail,
          } = require("../../config/emailVerification");
          const buyer = await Buyer.findById(userId)
            .select("firstName lastName fullName email")
            .lean();
          await sendCancellationRequestAdminEmail(
            booking,
            reason,
            buyer || req.user,
          );
        } catch (emailError) {
          console.error(
            "Failed to email admin about cancellation request:",
            emailError.message,
          );
        }
        return res
          .status(200)
          .json({
            success: true,
            message:
              "Cancellation request submitted. Our team will get back to you soon.",
            data: booking,
          });
      }

      booking.status = "cancelled";
      booking.cancellationReason = reason;
      booking.cancelledBy = userId;
      booking.cancelledByModel = "User";
      await booking.save();

      // 🔔 Notify provider if one was assigned
      if (booking.providerId) {
        await notificationService.notifyProvider(booking.providerId, {
          type: "booking_cancelled",
          title: "❌ Booking Cancelled",
          message: `The customer has cancelled the booking. Reason: ${reason}`,
          bookingId: booking._id,
        });
      }
      await notificationService.notifyUser(userId, {
        type: "booking_cancelled",
        title: "Booking Cancelled",
        message: "Your booking has been cancelled.",
        bookingId: booking._id,
      });

      return res.status(200).json({
        success: true,
        message: "Booking cancelled successfully",
        data: booking,
      });
    } catch (error) {
      console.error("Cancel booking error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to cancel booking",
        error: error.message,
      });
    }
  }

  async deleteBooking(req, res) {
    try {
      const bookingId = req.params.id;
      const userId = req.user.id;

      if (!mongoose.Types.ObjectId.isValid(bookingId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid booking ID format",
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        userId,
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found",
        });
      }

      if (!DELETABLE_BOOKING_STATUSES.includes(booking.status)) {
        return res.status(409).json({
          success: false,
          message:
            "Booking cannot be deleted in its current state. Cancel it first or contact support.",
        });
      }

      const bookingObjectId = booking._id;

      const [deletedNotifications, deletedChat] = await Promise.all([
        Notification.deleteMany({
          "data.bookingId": {
            $in: [bookingObjectId, bookingObjectId.toString()],
          },
        }),
        Chat.deleteOne({ bookingId: bookingObjectId }),
      ]);

      const deletedBooking = await Booking.deleteOne({
        _id: bookingObjectId,
        userId,
      });

      if (!deletedBooking.deletedCount) {
        throw new Error("Booking delete failed");
      }

      return res.status(200).json({
        success: true,
        message: "Booking and related chats/notifications deleted successfully",
        data: {
          bookingId: bookingObjectId,
          deletedRelatedRecords: {
            notificationsDeleted: deletedNotifications.deletedCount || 0,
            chatDeleted: Boolean(deletedChat.deletedCount),
          },
        },
      });
    } catch (error) {
      console.error("Delete booking error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to delete booking",
        error: error.message,
      });
    }
  }

  /* Helper: Parse human-readable dates */
  parseDate(dateString) {
    if (!dateString) return null;

    const lower = String(dateString).toLowerCase().trim();
    const now = new Date();

    switch (lower) {
      case "today":
        return new Date(now.getFullYear(), now.getMonth(), now.getDate());
      case "yesterday":
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);
        return new Date(
          yesterday.getFullYear(),
          yesterday.getMonth(),
          yesterday.getDate(),
        );
      case "last-week":
      case "lastweek":
      case "last_week":
        const lastWeek = new Date(now);
        lastWeek.setDate(lastWeek.getDate() - 7);
        return new Date(
          lastWeek.getFullYear(),
          lastWeek.getMonth(),
          lastWeek.getDate(),
        );
      case "last-month":
      case "lastmonth":
      case "last_month":
        const lastMonth = new Date(now);
        lastMonth.setMonth(lastMonth.getMonth() - 1);
        return new Date(
          lastMonth.getFullYear(),
          lastMonth.getMonth(),
          lastMonth.getDate(),
        );
      case "last-3-months":
      case "last3months":
        const last3Months = new Date(now);
        last3Months.setMonth(last3Months.getMonth() - 3);
        return new Date(
          last3Months.getFullYear(),
          last3Months.getMonth(),
          last3Months.getDate(),
        );
      default:
        // Try parsing as ISO date or standard date string
        const parsed = new Date(dateString);
        return !isNaN(parsed.getTime()) ? parsed : null;
    }
  }

  async getAllBookings(req, res) {
    try {
      const adminRole = req.user?.adminRole || "operations_admin";
      if (
        req.user?.role !== "admin" ||
        !["operations_admin", "super_admin"].includes(adminRole)
      ) {
        return res.status(403).json({
          success: false,
          message: "Operations admin access required",
        });
      }

      const {
        status,
        providerId,
        userId,
        serviceType,
        subCategory,
        search,
        modeOfDelivery,
        includeZeroAmount,
        maxDistanceKm,
        minDistanceKm,
        startDate,
        endDate,
        timeWindow, // e.g., "30m", "1h", "2h", "24h"
        page = 1,
        limit = 10,
        sortBy = "createdAt",
        sortOrder = "desc",
      } = req.query;

      // Build query object
      const query = {};

      if (includeZeroAmount === "false") {
        query.$expr = {
          $gt: [
            {
              $ifNull: [
                "$pricingBreakdown.riderPaysFinal",
                {
                  $ifNull: [
                    "$calculatedPrice",
                    {
                      $ifNull: [
                        "$totalAmount",
                        { $ifNull: ["$agreedPrice", "$budget"] },
                      ],
                    },
                  ],
                },
              ],
            },
            0,
          ],
        };
      }

      // Filter by status
      if (status) {
        query.status = status;
      }

      if (serviceType) query.serviceType = serviceType;
      if (subCategory) query.subCategory = subCategory;
      if (modeOfDelivery) query.modeOfDelivery = modeOfDelivery;

      if (maxDistanceKm !== undefined || minDistanceKm !== undefined) {
        query["distance.value"] = {};

        if (maxDistanceKm !== undefined) {
          const parsedMaxDistanceKm = Number(maxDistanceKm);
          if (!Number.isFinite(parsedMaxDistanceKm)) {
            return res.status(400).json({
              success: false,
              message: "maxDistanceKm must be a valid number",
            });
          }

          query["distance.value"].$lte = parsedMaxDistanceKm;
        }

        if (minDistanceKm !== undefined) {
          const parsedMinDistanceKm = Number(minDistanceKm);
          if (!Number.isFinite(parsedMinDistanceKm)) {
            return res.status(400).json({
              success: false,
              message: "minDistanceKm must be a valid number",
            });
          }

          query["distance.value"].$gte = parsedMinDistanceKm;
        }
      }

      // Filter by provider
      if (providerId) {
        if (!mongoose.Types.ObjectId.isValid(providerId)) {
          return res.status(400).json({
            success: false,
            message: "Invalid provider ID format",
          });
        }
        query.providerId = providerId;
      }

      // Filter by user
      if (userId) {
        if (!mongoose.Types.ObjectId.isValid(userId)) {
          return res.status(400).json({
            success: false,
            message: "Invalid user ID format",
          });
        }
        query.userId = userId;
      }

      // Search by reference or booking ID
      if (search) {
        query.$or = [
          { reference: { $regex: search, $options: "i" } },
          { bookingId: { $regex: search, $options: "i" } },
        ];
      }

      // Filter by time window (relative from now)
      // Examples: "30m", "1h", "2h", "24h"
      if (timeWindow) {
        const timeWindowMatch = timeWindow.match(/^(\d+)\s*(m|h|d)$/i);
        if (timeWindowMatch) {
          const amount = parseInt(timeWindowMatch[1]);
          const unit = timeWindowMatch[2].toLowerCase();
          let minutesBack = 0;

          switch (unit) {
            case "m":
              minutesBack = amount;
              break;
            case "h":
              minutesBack = amount * 60;
              break;
            case "d":
              minutesBack = amount * 24 * 60;
              break;
            default:
              minutesBack = amount;
          }

          const timeAgo = new Date(Date.now() - minutesBack * 60 * 1000);
          query.createdAt = { $gte: timeAgo };
        }
      }
      // Filter by explicit date range (takes precedence over timeWindow)
      else if (startDate || endDate) {
        query.createdAt = {};
        if (startDate) {
          const parsedStart = this.parseDate(startDate);
          if (parsedStart) {
            query.createdAt.$gte = parsedStart;
          }
        }
        if (endDate) {
          const parsedEnd = this.parseDate(endDate);
          if (parsedEnd) {
            // If endDate is "today", include the entire day
            const isToday = String(endDate).toLowerCase().trim() === "today";
            if (isToday) {
              const nextDay = new Date(parsedEnd);
              nextDay.setDate(nextDay.getDate() + 1);
              query.createdAt.$lt = nextDay;
            } else {
              query.createdAt.$lte = new Date(
                parsedEnd.getTime() +
                  23 * 60 * 60 * 1000 +
                  59 * 60 * 1000 +
                  59 * 1000,
              );
            }
          }
        }
      }

      // Sort configuration
      const sortConfig = {};
      sortConfig[sortBy] = sortOrder === "asc" ? 1 : -1;

      // Execute query with pagination
      const bookings = await Booking.find(query)
        .populate("userId", "fullName email phoneNumber profilePicture")
        .populate(
          "providerId",
          "fullName profilePicture phoneNumber email workVisuals.pictures",
        )
        .populate(
          "businessId",
          "BusinessName email studioImages BusinessAddress currentLocation profilePicture",
        )
        .sort(sortConfig)
        .limit(limit * 1)
        .skip((page - 1) * limit)
        .lean();

      const bookingsWithPricing = bookings.map((booking) => ({
        ...this.prepareBookingResponse(booking),
      }));

      // Get total count for pagination
      const count = await Booking.countDocuments(query);

      // Calculate stats (optional)
      const stats = await Booking.aggregate([
        { $match: query },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
          },
        },
      ]);

      return res.status(200).json({
        success: true,
        data: bookingsWithPricing,
        pagination: {
          total: count,
          totalPages: Math.ceil(count / limit),
          currentPage: parseInt(page),
          perPage: parseInt(limit),
        },
        stats: stats.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
      });
    } catch (error) {
      console.error("Get all bookings error:", error);
      return res.status(500).json({
        success: false,
        message: "Error fetching bookings",
        error: error.message,
      });
    }
  }

  async getBookingById(req, res) {
    try {
      const bookingId = req.params.id;
      const accessFilter = { _id: bookingId };

      if (req.user?.role === "buyer") {
        accessFilter.userId = req.user.id;
      } else if (req.user?.role === "provider") {
        accessFilter.$or = [
          { providerId: req.user.id },
          { "assignedStaff.provider": req.user.id },
        ];
      } else if (
        req.user?.role === "businessOwner" ||
        req.user?.role === "business"
      ) {
        accessFilter.businessId = req.user.id;
      } else if (req.user?.role !== "admin") {
        return res.status(404).json({
          success: false,
          message: "Booking not found",
        });
      }

      const booking = await Booking.findOne(accessFilter)
        .populate("userId", "fullName email phone avatar")
        .populate(
          "providerId",
          "userId fullName job rating completedJobs workVisuals.pictures profilePicture currentLocation lastLocationUpdate",
        )
        .populate(
          "businessId",
          "BusinessName email studioImages BusinessAddress currentLocation profilePicture",
        );

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found",
        });
      }

      const bookingResponse = this.prepareBookingResponse(booking);

      return res.status(200).json({
        success: true,
        data: {
          booking: bookingResponse,
          pricing: bookingResponse.pricing,
        },
      });
    } catch (error) {
      console.error("Get booking error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to retrieve booking",
        error: error.message,
      });
    }
  }

  async getUserBookings(req, res) {
    try {
      const userId = req.user.id;
      const { status, page = 1, limit = 10 } = req.query;

      const query = { userId };
      if (status) {
        query.status = status;
      }

      const bookings = await Booking.find(query)
        .populate("userId", "fullName email phoneNumber profilePicture")
        .populate(
          "providerId",
          "fullName profilePicture phoneNumber email workVisuals.pictures currentLocation lastLocationUpdate",
        )
        .populate(
          "businessId",
          "BusinessName email studioImages BusinessAddress currentLocation profilePicture",
        )
        .sort({ createdAt: -1 })
        .limit(limit * 1)
        .skip((page - 1) * limit)
        .lean();

      const bookingsWithPricing = bookings.map((booking) => ({
        ...this.prepareBookingResponse(booking),
      }));

      const count = await Booking.countDocuments(query);

      return res.status(200).json({
        success: true,
        data: bookingsWithPricing,
        totalPages: Math.ceil(count / limit),
        currentPage: parseInt(page),
        total: count,
      });
    } catch (error) {
      console.error("Get bookings error:", error);
      return res.status(500).json({
        success: false,
        message: "Error fetching bookings",
        error: error.message,
      });
    }
  }

  async getBookingsByUserId(req, res) {
    try {
      const { userId } = req.params;
      const { status, page = 1, limit = 10 } = req.query;

      if (!mongoose.Types.ObjectId.isValid(userId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid user ID format",
        });
      }

      const query = { userId };
      if (status) {
        query.status = status;
      }

      const bookings = await Booking.find(query)
        .populate("userId", "fullName email phoneNumber profilePicture")
        .populate(
          "providerId",
          "fullName profilePicture phoneNumber email workVisuals.pictures currentLocation lastLocationUpdate",
        )
        .populate(
          "businessId",
          "BusinessName email studioImages BusinessAddress currentLocation profilePicture",
        )
        .sort({ createdAt: -1 })
        .limit(limit * 1)
        .skip((page - 1) * limit)
        .lean();

      const bookingsWithPricing = bookings.map((booking) => ({
        ...this.prepareBookingResponse(booking),
      }));

      const count = await Booking.countDocuments(query);

      return res.status(200).json({
        success: true,
        data: bookingsWithPricing,
        totalPages: Math.ceil(count / limit),
        currentPage: parseInt(page),
        total: count,
      });
    } catch (error) {
      console.error("Get bookings by userId error:", error);
      return res.status(500).json({
        success: false,
        message: "Error fetching bookings by userId",
        error: error.message,
      });
    }
  }

  async getBookingsByProviderId(req, res) {
    try {
      const { providerId } = req.params;
      const { status, page = 1, limit = 10 } = req.query;

      if (!mongoose.Types.ObjectId.isValid(providerId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid provider ID format",
        });
      }

      const query = { providerId };
      if (status) {
        query.status = status;
      }

      const bookings = await Booking.find(query)
        .populate("userId", "fullName email phoneNumber profilePicture")
        .populate(
          "providerId",
          "fullName profilePicture phoneNumber email workVisuals.pictures currentLocation lastLocationUpdate",
        )
        .populate(
          "businessId",
          "BusinessName email studioImages BusinessAddress currentLocation profilePicture",
        )
        .sort({ createdAt: -1 })
        .limit(limit * 1)
        .skip((page - 1) * limit)
        .lean();

      const bookingsWithPricing = bookings.map((booking) => ({
        ...this.prepareBookingResponse(booking),
      }));

      const count = await Booking.countDocuments(query);

      return res.status(200).json({
        success: true,
        data: bookingsWithPricing,
        totalPages: Math.ceil(count / limit),
        currentPage: parseInt(page),
        total: count,
      });
    } catch (error) {
      console.error("Get bookings by providerId error:", error);
      return res.status(500).json({
        success: false,
        message: "Error fetching bookings by providerId",
        error: error.message,
      });
    }
  }

  async allowSystem(req, res) {
    try {
      const userId = req.user.id;
      const { allowSystem } = req.body;

      if (typeof allowSystem !== "boolean") {
        return res.status(400).json({
          success: false,
          message: "allowSystem must be a boolean",
        });
      }

      const user = await Buyer.findById(userId);
      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found",
        });
      }

      user.allowSystem = allowSystem;
      await user.save();

      return res.status(200).json({
        success: true,
        message: `Allow system set to ${user.allowSystem}`,
        data: {
          allowSystem: user.allowSystem,
        },
      });
    } catch (error) {
      console.error("Allow system error:", error);
      return res.status(500).json({
        success: false,
        message: "Error switching allow system",
        error: error.message,
      });
    }
  }
}

module.exports = new BookingController();
