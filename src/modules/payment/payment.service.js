const axios = require("axios");
const crypto = require("crypto");
const mongoose = require("mongoose");
const Booking = require("../bookings/Bookings.model.js");
const Provider = require("../../../models/ServiceProvider.js");
const Business = require("../business/business.model.js");
const Buyer = require("../../../models/ServiceUser.js");
const notificationService = require("../../services/notification.service.js");
const Transaction = require("../transactions/transaction.model.js");
const Wallet = require("../wallet/Wallet.model.js");
const WalletService = require("../wallet/wallet.service.js");
const {
  AdminWalletFundingService,
} = require("../wallet/adminWalletFunding.service");
const {
  notifyBookingExpiry,
} = require("../bookings/booking-expiry.notification");
const {
  getPaidBookingStatus,
} = require("../bookings/booking-scheduling.service");

class paymentService {
  constructor() {
    this.paystackBaseURL = "https://api.paystack.co";
    this.paystackSecretKey = process.env.PAYSTACK_SECRET_KEY;
    this.MAX_BANK_WITHDRAWAL_AMOUNT = 500000;
    this.MAX_WITHDRAWALS_PER_DAY = 1;
    this.MAX_DAILY_WITHDRAWAL_AMOUNT = 500000;
  }

  async validateDailyWithdrawalLimit(ownerId, withdrawalAmount, ownerModel = "Provider") {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);

    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);

    const withdrawalsToday = await Transaction.find({
      type: "withdrawal",
      "from.userId": ownerId,
      "from.userModel": ownerModel,
      createdAt: {
        $gte: dayStart,
        $lt: dayEnd,
      },
      status: { $in: ["pending", "processing", "completed"] },
    }).select("amount status createdAt").lean();

    if (withdrawalsToday.length >= this.MAX_WITHDRAWALS_PER_DAY) {
      throw new Error(
        "You can only make one withdrawal request per day.",
      );
    }

    const totalWithdrawnToday = withdrawalsToday.reduce(
      (sum, transaction) => sum + (Number(transaction.amount) || 0),
      0,
    );

    if (totalWithdrawnToday + withdrawalAmount > this.MAX_DAILY_WITHDRAWAL_AMOUNT) {
      throw new Error(
        `Daily withdrawal limit reached. Maximum daily withdrawal is NGN${this.MAX_DAILY_WITHDRAWAL_AMOUNT.toLocaleString()}.`,
      );
    }
  }

  async enforcePaymentWindow(booking) {
    if (!booking) {
      throw new Error("Booking not found");
    }

    if (booking.status === "expired") {
      throw new Error(
        "This booking expired before payment was completed. Please create a new booking.",
      );
    }

    if (
      booking.paymentDeadlineAt &&
      new Date(booking.paymentDeadlineAt).getTime() < Date.now()
    ) {
      booking.status = "expired";
      booking.expiredAt = new Date();
      await booking.save();
      await notifyBookingExpiry(booking);

      throw new Error(
        "This booking expired before payment was completed. Please create a new booking.",
      );
    }
  }

  resolvePaymentBreakdown(booking) {
    const pricingBreakdown = booking?.pricingBreakdown ?? {};
    const baseBreakdown = pricingBreakdown.breakdown ?? pricingBreakdown;
    const subtotal = Number(
      baseBreakdown.subtotal ??
        booking?.agreedPrice ??
        booking?.calculatedPrice ??
        booking?.budget ??
        0,
    );
    const userPlatformFee = Number(
      baseBreakdown.platformFee ??
        pricingBreakdown.originalServiceFee ??
        booking?.serviceFee ??
        0,
    );
    const providerPlatformFee = Number(
      baseBreakdown.driverCommission ??
        pricingBreakdown.originalProviderCommission ??
        booking?.providerCommission ??
        0,
    );
    const providerReceives = Number(
      baseBreakdown.driverReceives ??
        booking?.driverReceives ??
        booking?.providerReceives ??
        Math.max(subtotal - providerPlatformFee, 0),
    );
    const tax = Number(
      baseBreakdown.tax ??
        pricingBreakdown.tax ??
        pricingBreakdown.taxAmount ??
        booking?.tax ??
        0,
    );
    const totalPlatformFee = Number(
      baseBreakdown.platformEarns ??
        pricingBreakdown.originalPlatformEarns ??
        booking?.platformEarns ??
        userPlatformFee + providerPlatformFee,
    );
    const riderPays = Number(
      pricingBreakdown.discountApplied
        ? (pricingBreakdown.discountedTotalAmount ??
            baseBreakdown.riderPaysFinal ??
            booking?.totalAmount ??
            booking?.calculatedPrice ??
            subtotal + userPlatformFee)
        : (baseBreakdown.riderPaysFinal ??
            booking?.totalAmount ??
            booking?.calculatedPrice ??
            subtotal + userPlatformFee),
    );

    return {
      agreedPrice: subtotal,
      serviceFee: userPlatformFee,
      providerCommission: providerPlatformFee,
      providerReceives,
      platformEarns: totalPlatformFee,
      tax,
      totalAmount: riderPays,
    };
  }

  async initializePayment(bookingId, userId, pickupNote = null) {
    try {
      const booking = await Booking.findById(bookingId)
        .populate("userId", "email fullName")
        .populate("providerId");

      if (!booking) {
        throw new Error("Booking not found");
      }

      // 🔐 Ownership check
      if (booking.userId._id.toString() !== userId.toString()) {
        throw new Error("Unauthorized: This is not your booking");
      }

      if (
        ["paid_escrow", "paid_escrow_scheduled", "start_job_pending"].includes(
          booking.status,
        )
      ) {
        throw new Error("Booking already paid for");
      }

      if (["booking_expired", "expired"].includes(booking.status)) {
        throw new Error(
          "This booking has expired. Please create a new booking.",
        );
      }

      await this.enforcePaymentWindow(booking);

      if (
        booking.status !== "provider_selected" &&
        booking.status !== "provider_accepted" &&
        booking.status !== "payment_pending"
      ) {
        throw new Error("Booking must have a selected provider before payment");
      }

      const paymentBreakdown = {
        ...this.resolvePaymentBreakdown(booking),
        ...(booking.pricingBreakdown || {}),
        discountApplied: booking.payment?.discount?.applied ?? false,
        discountAmount: booking.payment?.discount?.amount ?? 0,
        discountPercent: booking.payment?.discount?.percent ?? 0,
        discountCode: booking.payment?.discount?.code ?? null,
        discountReason: booking.payment?.discount?.reason ?? null,
        launchPromo:
          booking.pricingBreakdown?.launchPromo ??
          (booking.payment?.discount?.applied
            ? {
                code: booking.payment?.discount?.code ?? null,
                percent: booking.payment?.discount?.percent ?? 0,
                applied: true,
                eligible: true,
                used: booking.payment?.discount?.usedBefore ?? null,
                remaining: booking.payment?.discount?.remainingAfter ?? null,
                amount: booking.payment?.discount?.amount ?? 0,
                baseAmount:
                  booking.pricingBreakdown?.originalTotalAmount ?? null,
                reason: booking.payment?.discount?.reason ?? null,
              }
            : null),
        launchPromoSummary: {
          used:
            booking.payment?.discount?.usedBefore ??
            booking.pricingBreakdown?.launchPromoSummary?.used ??
            null,
          usedAfter:
            booking.payment?.discount?.usedAfter ??
            booking.pricingBreakdown?.launchPromoSummary?.usedAfter ??
            null,
          remainingAfter:
            booking.payment?.discount?.remainingAfter ??
            booking.pricingBreakdown?.launchPromoSummary?.remainingAfter ??
            null,
        },
        paymentBreakdown: booking.pricingBreakdown?.paymentBreakdown ?? {
          subtotal: booking.pricingBreakdown?.subtotal ?? null,
          grossEarnings: booking.pricingBreakdown?.grossEarnings ?? null,
          riderPays: booking.totalAmount ?? null,
          userPlatformFee: booking.serviceFee ?? null,
          providerPlatformFee: booking.providerCommission ?? null,
          totalPlatformFee: booking.platformEarns ?? null,
          providerReceives: booking.providerReceives ?? null,
        },
        originalTotalAmount:
          booking.pricingBreakdown?.originalTotalAmount ?? booking.totalAmount,
        originalServiceFee:
          booking.pricingBreakdown?.originalServiceFee ?? booking.serviceFee,
        originalProviderCommission:
          booking.pricingBreakdown?.originalProviderCommission ??
          booking.providerCommission,
        originalPlatformEarns:
          booking.pricingBreakdown?.originalPlatformEarns ??
          booking.platformEarns,
        promoSubsidyAmount:
          booking.pricingBreakdown?.promoSubsidyAmount ??
          booking.payment?.discount?.amount ??
          0,
      };

      const agreedPrice = paymentBreakdown.agreedPrice;
      const totalAmount = paymentBreakdown.totalAmount;
      const serviceFee = paymentBreakdown.serviceFee;
      const providerCommission = paymentBreakdown.providerCommission;
      const providerReceives = paymentBreakdown.providerReceives;
      const platformEarns = paymentBreakdown.platformEarns;

      if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
        throw new Error("Missing final payment amount on booking");
      }

      if (pickupNote) {
        booking.pickupNote = String(pickupNote).trim();
      }

      // Update booking with payment details
      booking.agreedPrice = agreedPrice;
      booking.serviceFee = serviceFee;
      booking.providerCommission = providerCommission;
      booking.providerReceives = providerReceives;
      booking.platformEarns = platformEarns;
      booking.totalAmount = totalAmount;
      booking.pricingBreakdown = {
        ...(booking.pricingBreakdown || {}),
        launchPromo: paymentBreakdown.launchPromo,
        discountAmount: paymentBreakdown.discountAmount,
        discountPercent: paymentBreakdown.discountPercent,
        discountApplied: paymentBreakdown.discountApplied,
        discountCode: paymentBreakdown.discountCode,
        originalTotalAmount: paymentBreakdown.originalTotalAmount,
        discountedTotalAmount: paymentBreakdown.totalAmount,
      };
      booking.payment = {
        ...(booking.payment || {}),
        discount: {
          code: paymentBreakdown.discountCode,
          percent: paymentBreakdown.discountPercent,
          amount: paymentBreakdown.discountAmount,
          applied: paymentBreakdown.discountApplied,
          reason: paymentBreakdown.discountReason,
          usedBefore: paymentBreakdown.launchPromoSummary.used,
          usedAfter: paymentBreakdown.launchPromoSummary.usedAfter,
          remainingAfter: paymentBreakdown.launchPromoSummary.remainingAfter,
        },
      };

      const paystackResponse = await axios.post(
        `${this.paystackBaseURL}/transaction/initialize`,
        {
          email: booking.userId.email,
          amount: totalAmount * 100,
          currency: "NGN",
          reference: this.generateReference(),
          callback_url: `${process.env.FRONTEND_URL}/payment/callback`,
          metadata: {
            bookingId: booking._id.toString(),
            buyerId: userId,
            providerId: booking.providerId?._id.toString(),
            serviceType: booking.serviceType,
            pickupNote: booking.pickupNote || null,
            agreedPrice,
            serviceFee,
            totalAmount,
            providerCommission,
            providerReceives,
            platformEarns,
            tax: paymentBreakdown.tax ?? 0,
            discountApplied: paymentBreakdown.discountApplied,
            discountAmount: paymentBreakdown.discountAmount,
            discountPercent: paymentBreakdown.discountPercent,
            discountCode: paymentBreakdown.discountCode,
            originalTotalAmount: paymentBreakdown.originalTotalAmount,
            custom_fields: [
              {
                display_name: "Booking ID",
                variable_name: "booking_id",
                value: booking._id.toString(),
              },
              {
                display_name: "Service Type",
                variable_name: "service_type",
                value: booking.serviceType,
              },
              {
                display_name: "Pickup Note",
                variable_name: "pickup_note",
                value: booking.pickupNote || "N/A",
              },
            ],
          },
          channels: ["card", "bank", "ussd", "mobile_money", "bank_transfer"],
        },
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
            "Content-Type": "application/json",
          },
        },
      );

      if (!paystackResponse.data.status) {
        throw new Error("Failed to initialize payment with Paystack");
      }

      booking.payment = {
        paystackRef: paystackResponse.data.data.reference,
        escrowStatus: "pending",
        escrowAmount: totalAmount,
        providerReceives,
        discount: {
          code: paymentBreakdown.discountCode,
          percent: paymentBreakdown.discountPercent,
          amount: paymentBreakdown.discountAmount,
          applied: paymentBreakdown.discountApplied,
          reason: paymentBreakdown.discountReason,
          usedBefore: paymentBreakdown.launchPromoSummary.used,
          usedAfter: paymentBreakdown.launchPromoSummary.usedAfter,
          remainingAfter: paymentBreakdown.launchPromoSummary.remainingAfter,
        },
      };
      booking.status = "payment_pending";
      await booking.save();

      await Transaction.create({
        reference: paystackResponse.data.data.reference,
        type: "payment",
        from: {
          userId,
          userModel: "Buyer",
        },
        to: {
          userId: booking.businessId || booking.providerId?._id || booking.providerId,
          userModel: booking.businessId ? "Business" : "Provider",
        },
        amount: totalAmount,
        breakdown: {
          agreedPrice,
          subtotal: agreedPrice,
          grossEarnings: agreedPrice,
          riderPays: totalAmount,
          serviceFee,
          userPlatformFee: serviceFee,
          providerCommission,
          providerPlatformFee: providerCommission,
          providerReceives,
          driverReceives: booking.driverReceives ?? null,
          platformEarns,
          totalPlatformFee: platformEarns,
          totalAmount,
          tax: paymentBreakdown.tax ?? 0,
          discountApplied: paymentBreakdown.discountApplied,
          discountAmount: paymentBreakdown.discountAmount,
          discountPercent: paymentBreakdown.discountPercent,
          discountCode: paymentBreakdown.discountCode,
          originalTotalAmount: paymentBreakdown.originalTotalAmount,
          originalServiceFee: paymentBreakdown.originalServiceFee,
          originalProviderCommission:
            paymentBreakdown.originalProviderCommission,
          originalPlatformEarns: paymentBreakdown.originalPlatformEarns,
          promoSubsidyAmount: paymentBreakdown.promoSubsidyAmount,
        },
        metadata: {
          platformEarns,
          providerCommission,
          providerReceives,
          discountApplied: paymentBreakdown.discountApplied,
          discountAmount: paymentBreakdown.discountAmount,
          discountPercent: paymentBreakdown.discountPercent,
          discountCode: paymentBreakdown.discountCode,
        },
        bookingId: booking._id,
        gateway: {
          name: "paystack",
          reference: paystackResponse.data.data.reference,
        },
        status: "pending",
        description: `Payment for ${booking.serviceType} booking #${booking._id}`,
      });

      return {
        authorizationUrl: paystackResponse.data.data.authorization_url,
        accessCode: paystackResponse.data.data.access_code,
        reference: paystackResponse.data.data.reference,
        totalAmount,
        agreedPrice,
        serviceFee,
        providerCommission,
        providerReceives,
        platformEarns,
        tax: paymentBreakdown.tax ?? 0,
        discountApplied: paymentBreakdown.discountApplied,
        discountAmount: paymentBreakdown.discountAmount,
        discountPercent: paymentBreakdown.discountPercent,
        discountCode: paymentBreakdown.discountCode,
        originalTotalAmount: paymentBreakdown.originalTotalAmount,
        paymentBreakdown: {
          agreedPrice,
          subtotal: agreedPrice,
          serviceFee,
          providerCommission,
          providerReceives,
          platformEarns,
          tax: paymentBreakdown.tax ?? 0,
          totalAmount,
          discountApplied: paymentBreakdown.discountApplied,
          discountAmount: paymentBreakdown.discountAmount,
          discountPercent: paymentBreakdown.discountPercent,
          discountCode: paymentBreakdown.discountCode,
          originalTotalAmount: paymentBreakdown.originalTotalAmount,
        },
      };
    } catch (error) {
      console.error("Initialize payment error:", error);
      throw error;
    }
  }

  // Verify payment

  async verifyPayment(reference, options = {}) {
    try {
      const { allowExpired = false, expectedBookingId } = options;
      const transaction = await Transaction.findOne({
        reference,
        type: "payment",
      });

      if (!transaction) {
        throw new Error("Transaction not found");
      }

      if (
        expectedBookingId &&
        String(transaction.bookingId) !== String(expectedBookingId)
      ) {
        throw new Error("Payment reference does not belong to this booking");
      }

      const bookingBeforeVerify = await Booking.findById(transaction.bookingId);
      if (!bookingBeforeVerify) {
        throw new Error("Booking not found");
      }

      const recoverableStatuses = [
        "expired",
        "provider_selected",
        "provider_accepted",
        "payment_pending",
        "paid_escrow",
        "paid_escrow_scheduled",
        "start_job_pending",
      ];
      if (
        allowExpired &&
        !recoverableStatuses.includes(bookingBeforeVerify.status)
      ) {
        throw new Error(
          `Cannot reconcile payment for booking with status ${bookingBeforeVerify.status}`,
        );
      }

      if (transaction.status === "completed" && !allowExpired) {
        return {
          success: true,
          message: "Payment already verified",
          bookingId: transaction.bookingId,
          transaction,
        };
      }

      if (
        transaction.status !== "pending" &&
        transaction.status !== "completed"
      ) {
        throw new Error(`Cannot verify payment with status ${transaction.status}`);
      }

      if (!allowExpired) {
        await this.enforcePaymentWindow(bookingBeforeVerify);
      }

      const paystackResponse = await axios.get(
        `${this.paystackBaseURL}/transaction/verify/${reference}`,
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
          },
        },
      );

      if (!paystackResponse.data.status) {
        throw new Error("Payment verification failed");
      }

      const paymentData = paystackResponse.data.data;

      if (paymentData.status !== "success") {
        throw new Error(
          `Payment not successful. Status: ${paymentData.status}`,
        );
      }

      if (paymentData.reference && paymentData.reference !== reference) {
        throw new Error("Paystack returned a different payment reference");
      }

      const expectedAmountInMinorUnits = Math.round(
        Number(transaction.amount) * 100,
      );
      if (
        !Number.isSafeInteger(expectedAmountInMinorUnits) ||
        Number(paymentData.amount) !== expectedAmountInMinorUnits
      ) {
        throw new Error("Paystack payment amount does not match the booking");
      }
      if (String(paymentData.currency).toUpperCase() !== "NGN") {
        throw new Error("Paystack payment currency does not match NGN");
      }

      const paidAt = paymentData.paid_at
        ? new Date(paymentData.paid_at)
        : new Date();
      if (Number.isNaN(paidAt.getTime())) {
        throw new Error("Paystack returned an invalid payment date");
      }

      let updatedTransaction = transaction;
      if (transaction.status === "pending") {
        updatedTransaction = await Transaction.findOneAndUpdate(
          { _id: transaction._id, status: "pending" },
          {
            $set: {
              status: "completed",
              "gateway.response": paymentData,
              paidAt,
              completedAt: paidAt,
            },
          },
          { new: true },
        );

        if (!updatedTransaction) {
          updatedTransaction = await Transaction.findById(transaction._id);
          if (updatedTransaction?.status !== "completed") {
            throw new Error("Payment verification is already in progress");
          }
        }
      }

      const alreadyPaidStatus = [
        "paid_escrow",
        "paid_escrow_scheduled",
        "start_job_pending",
      ].includes(bookingBeforeVerify.status);
      const paymentWasAlreadyHeld =
        alreadyPaidStatus || bookingBeforeVerify.payment?.escrowStatus === "held";
      const booking = await Booking.findByIdAndUpdate(
        updatedTransaction.bookingId,
        {
          $set: {
            status: alreadyPaidStatus
              ? bookingBeforeVerify.status
              : getPaidBookingStatus(bookingBeforeVerify),
            "payment.escrowStatus": "held",
            "payment.paidAt": paidAt,
            "payment.escrowAmount":
              transaction.breakdown?.totalAmount ?? transaction.amount ?? 0,
            paymentDeadlineAt: null,
          },
          $unset: {
            expiredAt: 1,
            cancellationReason: 1,
            cancelledBy: 1,
            cancelledByModel: 1,
          },
        },
        { new: true },
      )
        .populate("userId", "fullName email")
        .populate("providerId", "userId");

      if (!booking) {
        throw new Error("Booking not found while reconciling payment");
      }

      if (!paymentWasAlreadyHeld && booking?.payment?.discount?.applied) {
        await Buyer.findByIdAndUpdate(booking.userId._id, {
          $inc: { firstRideDiscountUsed: 1 },
          $set: { isNewUser: false },
        });
      } else if (!paymentWasAlreadyHeld) {
        await Buyer.findByIdAndUpdate(booking.userId._id, {
          $set: { isNewUser: false },
        });
      }

      if (!updatedTransaction.to?.walletId) {
        await WalletService.recordPayment(
          updatedTransaction.from.userId,
          updatedTransaction.to.userId,
          booking._id,
          updatedTransaction.breakdown,
          notificationService,
        );
      }

      // Notify provider that payment is Your payment is secured. Agreed price: NGN4,300. Service fee: NGN0. Total amount: NGN4,300.

      // if (booking.providerId) {
      //   await notificationService.notifyProvider(booking.providerId._id, {
      //     type: "payment_received",
      //     title: "💰 Payment Secured",
      //     message: `Payment for your ${booking.serviceType} booking is now in escrow. Complete the service to receive payment.`,
      //     bookingId: booking._id,
      //   });
      // }

      // // Notify user
      // await notificationService.notifyUser(booking.userId._id, {
      //   type: "payment_received",
      //   title: "✅ Payment Successful",
      //   message: `Your payment is secured. Provider can now start the service.`,
      //   bookingId: booking._id,
      // });

      return {
        success: true,
        message: "Payment verified and funds secured in escrow",
        booking,
        transaction: updatedTransaction,
      };
    } catch (error) {
      console.error("Verify payment error:", error);
      throw error;
    }
  }

  async releaseEscrow(bookingId, userId) {
    const session = await mongoose.startSession();
    let settlement;
    let notificationDetails;

    try {
      await session.withTransaction(async () => {
        settlement = null;
        notificationDetails = null;

        const booking = await Booking.findById(bookingId)
          .populate("userId", "email firstName")
          .populate("providerId")
          .session(session);

        if (!booking) throw new Error("Booking not found");
        if (booking.userId._id.toString() !== userId.toString()) {
          throw new Error("Unauthorized: Only the buyer can release escrow");
        }

        if (
          booking.status === "funds_released" ||
          booking.payment.escrowStatus === "released"
        ) {
          settlement = {
            success: true,
            message: "Payment already released from escrow",
          };
          return;
        }
        if (booking.status !== "user_accepted_completion") {
          throw new Error(
            "Booking completion must be accepted before releasing payment",
          );
        }
        if (booking.payment.escrowStatus !== "held") {
          settlement = {
            success: true,
            message: "No funds in escrow or already released",
          };
          return;
        }

        const ownerModel = booking.businessId ? "Business" : "Provider";
        const ownerId = booking.businessId || booking.providerId?._id;
        if (!ownerId) throw new Error("Booking payout recipient is missing");
        const recipient = ownerModel === "Business"
          ? await Business.findById(ownerId).session(session)
          : await Provider.findById(ownerId).session(session);
        if (!recipient) throw new Error(`${ownerModel} payout recipient missing`);

        const providerPayout =
          booking.driverReceives ??
          booking.payment?.providerReceives ??
          booking.providerReceives;
        const commission = booking.providerCommission;
        if (
          !Number.isFinite(providerPayout) ||
          providerPayout <= 0 ||
          !Number.isFinite(commission) ||
          commission < 0
        ) {
          throw new Error("Missing or invalid pricing breakdown on booking");
        }

        const escrowPayment = await Transaction.findOne({
          bookingId: booking._id,
          type: "payment",
          status: "completed",
          "to.walletId": { $exists: true, $ne: null },
        }).session(session);
        const recordedEscrowAmount = Number(
          escrowPayment?.breakdown?.providerReceives,
        );
        if (
          !escrowPayment ||
          String(escrowPayment.to.userId) !== String(ownerId) ||
          escrowPayment.to.userModel !== ownerModel ||
          !Number.isFinite(recordedEscrowAmount) ||
          Math.abs(recordedEscrowAmount - providerPayout) > 0.01
        ) {
          throw new Error(
            "Verified escrow funds for this booking are not recorded",
          );
        }

        const existingRelease = await Transaction.findOne({
          bookingId: booking._id,
          type: "escrow_release",
          status: "completed",
        }).session(session);

        const releasedAt = new Date();
        const claimedBooking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            status: "user_accepted_completion",
            "payment.escrowStatus": "held",
          },
          {
            $set: {
              status: "funds_released",
              "payment.escrowStatus": "released",
              "payment.releasedAt": releasedAt,
            },
          },
          { new: true, session },
        );
        if (!claimedBooking) {
          throw new Error(
            "Escrow release is already in progress or the booking state changed",
          );
        }

        if (commission > 0) {
          await WalletService.recordPlatformFee(
            commission,
            booking._id,
            "commission",
            session,
          );
        }

        let escrowTransaction = existingRelease;
        if (!existingRelease) {
          const release = await WalletService.releaseEscrow(
            ownerId,
            providerPayout,
            booking._id,
            null,
            ownerModel,
            session,
          );
          escrowTransaction = release.transaction;
          console.log("✅ Escrow release transaction created and wallet updated");
        }

        booking.status = "funds_released";
        booking.payment.escrowStatus = "released";
        booking.payment.releasedAt = releasedAt;
        settlement = {
          success: true,
          message:
            ownerModel === "Business"
              ? "Payment released to business wallet"
              : "Payment released to provider wallet",
          amount: providerPayout,
          transaction: escrowTransaction,
        };
        if (!existingRelease) {
          notificationDetails = {
            ownerId,
            ownerModel,
            providerId: booking.providerId?._id,
            bookingId: booking._id,
            providerPayout,
          };
        }
      });

      if (!settlement) {
        throw new Error("Escrow release did not complete");
      }

      if (notificationDetails) {
        try {
          if (notificationDetails.ownerModel === "Business") {
            await notificationService.notifyBusiness(
              notificationDetails.ownerId,
              {
                type: "funds_released",
                title: "Booking Payment Released",
                message: `₦${notificationDetails.providerPayout.toLocaleString()} has been added to your business wallet for booking #${notificationDetails.bookingId}`,
                bookingId: notificationDetails.bookingId,
              },
            );
          } else if (notificationDetails.providerId) {
            await notificationService.notifyProvider(
              notificationDetails.providerId,
              {
                type: "funds_released",
                title: "💰 Payment Released",
                message: `₦${notificationDetails.providerPayout.toLocaleString()} has been added to your wallet for booking #${notificationDetails.bookingId}`,
                bookingId: notificationDetails.bookingId,
              },
            );
          }
        } catch (notificationError) {
          console.error("Failed to notify payout recipient:", notificationError);
        }
      }

      return settlement;
    } catch (error) {
      console.error("Release escrow error:", error);
      throw error;
    } finally {
      await session.endSession();
    }
  }
  /**
   * Refund payment to user
   * Called when booking is cancelled before completion
   */
  async refundPayment(bookingId, reason) {
    try {
      const booking = await Booking.findById(bookingId).populate(
        "userId",
        "email fullName",
      );

      if (!booking) {
        throw new Error("Booking not found");
      }

      if (!booking.payment.escrowAmount !== "held") {
        throw new Error("No funds to refund");
      }

      const refundAmount = booking.payment.escrowAmount;

      const refundResponse = await axios.post(
        `${this.paystackBaseURL}/refund`,
        {
          transaction: booking.payment.paystackRef,
          amount: refundAmount * 100,
          currency: "NGN",
          customer_note: reason || "Booking cancelled - Refund processed",
          merchant_note: `Refund for cancelled booking ${booking._id}`,
        },
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
            "Content-Type": "application/json",
          },
        },
      );
      if (!refundResponse.data.status) {
        throw new Error("Failed to process refund");
      }

      // Update booking
      booking.payment.escrowStatus = "refunded";
      booking.payment.refundedAt = new Date();
      booking.payment.refundReference = refundResponse.data.data.reference;
      await booking.save();

      await Transaction.create({
        reference: refundResponse.data.data.reference,
        type: "refund",
        from: {
          userId: booking.providerId,
          userModel: "Provider",
        },
        to: {
          userId: booking.userId._id,
          userModel: "Buyer",
        },
        amount: refundAmount,
        bookingId: booking._id,
        gateway: {
          name: "paystack",
          reference: refundResponse.data.data.reference,
          response: refundResponse.data.data,
        },
        status: "completed",
        description: `Refund for cancelled booking #${booking._id}. Reason: ${reason}`,
        completedAt: new Date(),
      });

      await WalletService.refundToUser(
        booking.userId._id,
        booking.providerId,
        refundAmount,
        booking._id,
        reason,
      );

      // Notify user
      await notificationService.notifyUser(booking.userId._id, {
        type: "refund_processed",
        title: "💸 Refund Processed",
        message: `₦${refundAmount.toLocaleString()} has been refunded to your account`,
        bookingId: booking._id,
      });

      return {
        success: true,
        message: "Refund processed successfully",
        amount: refundAmount,
        reference: refundResponse.data.data.reference,
      };
    } catch (error) {
      console.error("Refund payment error:", error);
      throw error;
    }
  }

  async withdrawToBank(
    ownerId,
    amount,
    withdrawalType = "available",
    ownerModel = "Provider",
  ) {
    try {
      if (!["Provider", "Business"].includes(ownerModel)) {
        throw new Error("Unsupported wallet owner");
      }
      if (!["available", "bonus"].includes(withdrawalType)) {
        throw new Error("Unsupported withdrawal balance type");
      }
      const owner = ownerModel === "Business"
        ? await Business.findById(ownerId)
        : await Provider.findById(ownerId);
      if (!owner) throw new Error(`${ownerModel} not found`);

      if (ownerModel === "Provider" && Number(owner.completedJobs || 0) < 1) {
        throw new Error(
          "You must complete at least one booking before you can withdraw funds.",
        );
      }
      if (ownerModel === "Business" && withdrawalType === "bonus") {
        throw new Error("Business wallets do not have a bonus balance");
      }

      const withdrawalAmount = Number(amount);
      const transferAmount = Math.round(withdrawalAmount * 100);
      if (
        !Number.isFinite(withdrawalAmount) ||
        withdrawalAmount <= 0 ||
        !Number.isSafeInteger(transferAmount) ||
        Math.abs(withdrawalAmount * 100 - transferAmount) > 1e-8
      ) {
        throw new Error("Valid withdrawal amount is required");
      }

      if (withdrawalAmount > this.MAX_BANK_WITHDRAWAL_AMOUNT) {
        throw new Error(
          `Withdrawal is limited to NGN${this.MAX_BANK_WITHDRAWAL_AMOUNT.toLocaleString()} per request`,
        );
      }

      await this.validateDailyWithdrawalLimit(ownerId, withdrawalAmount, ownerModel);

      const wallet = await WalletService.getOrCreateWallet(ownerId, ownerModel);

      // Handle bonus balance withdrawal restriction
      if (withdrawalType === "bonus") {
        if (Number(owner.completedJobs || 0) < 5) {
          throw new Error(
            `You must complete at least 5 bookings before you can withdraw from your bonus balance. Currently completed: ${owner.completedJobs || 0}`,
          );
        }

        if (wallet.balance.bonus < withdrawalAmount) {
          throw new Error(
            `Insufficient bonus balance. Required: NGN${withdrawalAmount.toLocaleString()}, Available: NGN${wallet.balance.bonus.toLocaleString()}`,
          );
        }
      } else {
        // Regular available balance withdrawal
        if (wallet.balance.available < withdrawalAmount) {
          throw new Error(
            `Insufficient wallet balance. Required: NGN${withdrawalAmount.toLocaleString()}, Available: NGN${wallet.balance.available.toLocaleString()}`,
          );
        }
      }

      // Reuse the saved Paystack recipient for this wallet owner.
      let recipientCode = ownerModel === "Business"
        ? owner.payoutAccount?.paystackRecipientCode
        : owner.paystackRecipientCode;
      if (!recipientCode) {
        recipientCode = ownerModel === "Business"
          ? await this.createBusinessTransferRecipient(owner)
          : await this.createTransferRecipient(owner);
      }

      const reference = this.generateReference("WTH");
      const reservationAt = new Date();
      const dayStart = new Date(reservationAt);
      dayStart.setHours(0, 0, 0, 0);
      const balanceField =
        withdrawalType === "bonus" ? "balance.bonus" : "balance.available";
      const session = await mongoose.startSession();
      let withdrawalTransaction;

      try {
        await session.withTransaction(async () => {
          const currentWallet = await Wallet.findById(wallet._id).session(session);
          if (!currentWallet) throw new Error("Wallet not found");

          if (
            currentWallet.lastWithdrawalAt &&
            currentWallet.lastWithdrawalAt >= dayStart
          ) {
            throw new Error("You can only make one withdrawal request per day.");
          }
          if (currentWallet.activeWithdrawalReference) {
            throw new Error(
              "A previous withdrawal is still being processed.",
            );
          }
          const currentBalance =
            withdrawalType === "bonus"
              ? currentWallet.balance.bonus
              : currentWallet.balance.available;
          if (currentBalance < withdrawalAmount) {
            throw new Error(
              `Insufficient ${withdrawalType === "bonus" ? "bonus " : ""}wallet balance. Required: NGN${withdrawalAmount.toLocaleString()}, Available: NGN${currentBalance.toLocaleString()}`,
            );
          }

          const reservedWallet = await Wallet.findOneAndUpdate(
            {
              _id: wallet._id,
              [balanceField]: { $gte: withdrawalAmount },
              activeWithdrawalReference: { $in: [null] },
              $or: [
                { lastWithdrawalAt: { $exists: false } },
                { lastWithdrawalAt: null },
                { lastWithdrawalAt: { $lt: dayStart } },
              ],
            },
            {
              $inc: {
                [balanceField]: -withdrawalAmount,
                "balance.total": -withdrawalAmount,
                totalWithdrawals: withdrawalAmount,
              },
              $set: {
                lastTransactionAt: reservationAt,
                lastWithdrawalAt: reservationAt,
                activeWithdrawalReference: reference,
              },
            },
            { new: true, session },
          );
          if (!reservedWallet) {
            throw new Error(
              "Withdrawal could not be reserved; check your balance and daily limit, then retry.",
            );
          }

          const balanceBefore = {
            available:
              reservedWallet.balance.available +
              (withdrawalType === "available" ? withdrawalAmount : 0),
            pending: reservedWallet.balance.pending,
            bonus:
              reservedWallet.balance.bonus +
              (withdrawalType === "bonus" ? withdrawalAmount : 0),
            total: reservedWallet.balance.total + withdrawalAmount,
          };
          const balanceAfter = {
            available: reservedWallet.balance.available,
            pending: reservedWallet.balance.pending,
            bonus: reservedWallet.balance.bonus,
            total: reservedWallet.balance.total,
          };

          [withdrawalTransaction] = await Transaction.create(
            [
              {
                reference,
                type: "withdrawal",
                withdrawalType,
                from: {
                  userId: owner._id,
                  userModel: ownerModel,
                  walletId: wallet._id,
                },
                amount: withdrawalAmount,
                balances: {
                  before: balanceBefore,
                  after: balanceAfter,
                },
                bankDetails: {
                  accountNumber: ownerModel === "Business"
                    ? owner.payoutAccount?.accountNumber
                    : owner.accountNumber,
                  accountName: ownerModel === "Business"
                    ? owner.payoutAccount?.accountName
                    : owner.accountName,
                  bankCode: ownerModel === "Business"
                    ? owner.payoutAccount?.bankCode
                    : owner.bankCode,
                  bankName: ownerModel === "Business"
                    ? owner.payoutAccount?.bankName
                    : owner.bankName,
                },
                gateway: {
                  name: "paystack",
                  reference,
                },
                status: "pending",
                description: `${withdrawalType === "bonus" ? "Bonus" : "Wallet"} withdrawal to bank`,
              },
            ],
            { session },
          );
        });
      } finally {
        await session.endSession();
      }

      let transferResponse;
      try {
        transferResponse = await axios.post(
          `${this.paystackBaseURL}/transfer`,
          {
            source: "balance",
            amount: transferAmount,
            recipient: recipientCode,
            reason: "Wallet withdrawal",
            reference,
            currency: "NGN",
          },
          {
            headers: {
              Authorization: `Bearer ${this.paystackSecretKey}`,
              "Content-Type": "application/json",
            },
          },
        );
      } catch (error) {
        if (error.response?.data?.status === false) {
          await this.restoreFailedWithdrawal(
            reference,
            error.response.data,
            error.response.data.message || error.message,
          );
          error.withdrawalReference = reference;
          throw error;
        } else {
          await Transaction.updateOne(
            { reference, type: "withdrawal", status: "pending" },
            {
              $set: {
                status: "processing",
                "error.message": "Transfer outcome is unknown; reconciliation required",
              },
            },
          );
        }
        const unresolvedError = new Error(
          `Transfer outcome is unknown; funds remain reserved. Ask an administrator to reconcile withdrawal ${reference}.`,
        );
        unresolvedError.withdrawalReference = reference;
        throw unresolvedError;
      }

      if (!transferResponse.data.status) {
        await this.restoreFailedWithdrawal(
          reference,
          transferResponse.data,
          transferResponse.data.message || "Failed to initiate transfer",
        );
        throw new Error(
          transferResponse.data.message || "Failed to initiate transfer",
        );
      }

      const transferData = transferResponse.data.data;
      if (
        !transferData?.reference ||
        transferData.reference !== reference ||
        Number(transferData.amount) !== transferAmount
      ) {
        await Transaction.updateOne(
          { reference, type: "withdrawal", status: "pending" },
          {
            $set: {
              status: "processing",
              "gateway.response": transferData,
              "error.message": "Transfer response did not match the reserved withdrawal",
            },
          },
        );
        throw new Error(
          `Transfer outcome requires reconciliation. Withdrawal reference: ${reference}`,
        );
      }

      if (transferData.status === "success") {
        await this.handleTransferSuccess(transferData);
      } else {
        await Transaction.updateOne(
          { reference, type: "withdrawal", status: "pending" },
          {
            $set: {
              status: "processing",
              "gateway.response": transferData,
            },
          },
        );
      }

      withdrawalTransaction = await Transaction.findOne({
        reference,
        type: "withdrawal",
      });

      return {
        success: true,
        message:
          withdrawalTransaction?.status === "completed"
            ? "Withdrawal completed"
            : "Withdrawal initiated and awaiting confirmation",
        amount: withdrawalAmount,
        reference,
        transaction: withdrawalTransaction,
      };
    } catch (error) {
      console.error("Withdraw to bank error:", error);
      throw error;
    }
  }

  async restoreFailedWithdrawal(reference, failureData, reason) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const transaction = await Transaction.findOneAndUpdate(
          {
            reference,
            type: "withdrawal",
            status: { $in: ["pending", "processing"] },
          },
          {
            $set: {
              status: "failed",
              "gateway.response": failureData,
              "error.message": reason || "Transfer failed",
              failedAt: new Date(),
            },
          },
          { new: true, session },
        );
        if (!transaction) return;

        const balanceField =
          transaction.withdrawalType === "bonus"
            ? "balance.bonus"
            : "balance.available";
        const restoredWallet = await Wallet.updateOne(
          {
            _id: transaction.from.walletId,
            ownerId: transaction.from.userId,
            ownerModel: transaction.from.userModel,
          },
          {
            $inc: {
              [balanceField]: transaction.amount,
              "balance.total": transaction.amount,
              totalWithdrawals: -transaction.amount,
            },
            $set: { lastTransactionAt: new Date() },
          },
          { session },
        );
        if (restoredWallet.modifiedCount !== 1) {
          throw new Error("Could not restore the failed withdrawal balance");
        }

        await Wallet.updateOne(
          {
            _id: transaction.from.walletId,
            activeWithdrawalReference: reference,
          },
          {
            $unset: {
              lastWithdrawalAt: 1,
              activeWithdrawalReference: 1,
            },
          },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
  }

  async reconcileWithdrawal(reference) {
    if (!reference) throw new Error("Withdrawal reference is required");

    let transaction = await Transaction.findOne({
      reference,
      type: "withdrawal",
    });
    if (!transaction) throw new Error("Withdrawal transaction not found");
    if (["completed", "failed"].includes(transaction.status)) {
      return {
        status: transaction.status,
        transaction,
        alreadyProcessed: true,
      };
    }

    const response = await axios.get(
      `${this.paystackBaseURL}/transfer/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${this.paystackSecretKey}`,
        },
      },
    );
    if (!response.data?.status || !response.data.data) {
      throw new Error("Paystack could not verify the transfer");
    }

    const transferData = response.data.data;
    if (
      transferData.reference !== reference ||
      Number(transferData.amount) !==
        Math.round(Number(transaction.amount) * 100)
    ) {
      throw new Error("Paystack transfer does not match the withdrawal");
    }

    if (transferData.status === "success") {
      await this.handleTransferSuccess(transferData);
    } else if (["failed", "reversed"].includes(transferData.status)) {
      await this.handleTransferFailed({
        ...transferData,
        reason: transferData.reason || `Transfer ${transferData.status}`,
      });
    } else {
      await Transaction.updateOne(
        {
          reference,
          type: "withdrawal",
          status: { $in: ["pending", "processing"] },
        },
        {
          $set: {
            status: "processing",
            "gateway.response": transferData,
          },
          $unset: { "error.message": 1 },
        },
      );
    }

    transaction = await Transaction.findOne({ reference, type: "withdrawal" });
    return {
      status: transaction?.status || "processing",
      transaction,
      alreadyProcessed: false,
    };
  }

  /**
   * Create transfer recipient for provider
   */

  async createTransferRecipient(provider) {
    try {
      if (!provider.accountName || !provider.bankCode) {
        throw new Error(
          "Provider bank details not found. Please update your bank information.",
        );
      }

      console.log("bank", provider.accountName);

      const response = await axios.post(
        `${this.paystackBaseURL}/transferrecipient`,
        {
          type: "nuban",
          name:
            provider.accountName ||
            `${provider.userId.firstName} ${provider.userId.lastName}`,
          account_number: provider.accountNumber,
          bank_code: provider.bankCode,
          currency: "NGN",
          metadata: {
            providerId: provider._id.toString(),
          },
        },
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
            "Content-Type": "application/json",
          },
        },
      );

      if (!response.data.status) {
        throw new Error("Failed to create transfer recipient");
      }

      const recipientCode = response.data.data.recipient_code;

      // Save recipient code to provider
      await Provider.findByIdAndUpdate(provider._id, {
        paystackRecipientCode: recipientCode,
      });

      return recipientCode;
    } catch (error) {
      console.error("Create transfer recipient error:", error);
      throw error;
    }
  }

  async createBusinessTransferRecipient(business) {
    const account = business.payoutAccount || {};
    if (!account.accountName || !account.accountNumber || !account.bankCode) {
      throw new Error(
        "Business payout bank details are incomplete. Update the business payout account first.",
      );
    }

    const response = await axios.post(
      `${this.paystackBaseURL}/transferrecipient`,
      {
        type: "nuban",
        name: account.accountName || business.BusinessName || business.fullName,
        account_number: account.accountNumber,
        bank_code: account.bankCode,
        currency: "NGN",
        metadata: { businessId: business._id.toString() },
      },
      {
        headers: {
          Authorization: `Bearer ${this.paystackSecretKey}`,
          "Content-Type": "application/json",
        },
      },
    );

    if (!response.data.status) {
      throw new Error("Failed to create business transfer recipient");
    }

    const recipientCode = response.data.data.recipient_code;
    await Business.findByIdAndUpdate(business._id, {
      $set: { "payoutAccount.paystackRecipientCode": recipientCode },
    });
    return recipientCode;
  }

  /**
    * Handle Paystack webhook events

   */

  async handleWebhook(payload, signature) {
    try {
      // Verify webhook signature
      const hash = crypto
        .createHmac("sha512", this.paystackSecretKey)
        .update(JSON.stringify(payload))
        .digest("hex");

      if (hash !== signature) {
        throw new Error("Invalid webhook signature");
      }

      const event = payload.event;
      const data = payload.data;

      console.log(`📨 Webhook received: ${event}`);

      switch (event) {
        case "charge.success":
          await this.handleChargeSuccess(data);
          break;

        case "transfer.success":
          await this.handleTransferSuccess(data);
          break;

        case "transfer.failed":
          await this.handleTransferFailed(data);
          break;

        case "refund.processed":
          await this.handleRefundProcessed(data);
          break;

        default:
          console.log(`Unhandled webhook event: ${event}`);
      }

      return { success: true };
    } catch (error) {
      console.error("Webhook handling error:", error);
      throw error;
    }
  }

  /**
   * Handle successful charge (payment received)
   */
  async handleChargeSuccess(data) {
    const handledAdminWalletFunding =
      await AdminWalletFundingService.processPaystackCharge(data);
    if (handledAdminWalletFunding) return;

    try {
      const reference = data.reference;
      const bookingId = data.metadata?.bookingId;

      if (!bookingId) {
        console.log("No booking ID in webhook data");
        return;
      }

      await Transaction.findOneAndUpdate(
        { reference, type: "payment" },
        {
          status: "completed",
          "gateway.response": data,
          completedAt: new Date(),
        },
      );

      // This is redundant with verifyPayment, but good for backup
      const bookingBeforeUpdate =
        await Booking.findById(bookingId).select("scheduleType");

      await Booking.findByIdAndUpdate(bookingId, {
        status: getPaidBookingStatus(bookingBeforeUpdate),
        "payment.escrowStatus": "held",
        "payment.paidAt": new Date(),
      });

      console.log(`✅ Payment confirmed for booking ${bookingId}`);
    } catch (error) {
      console.error("Handle charge success error:", error);
    }
  }

  /**
   * Handle a successful Paystack transfer
   */
  async handleTransferSuccess(data) {
    try {
      const reference = data?.reference;
      if (!reference) throw new Error("Transfer reference is required");
      if (data.status && data.status !== "success") {
        throw new Error("Paystack transfer webhook is not successful");
      }

      const session = await mongoose.startSession();
      let transaction;
      let completedByThisCall = false;
      try {
        await session.withTransaction(async () => {
          transaction = await Transaction.findOne({
            reference,
            type: "withdrawal",
          }).session(session);

          if (transaction) {
            if (
              data.amount != null &&
              Number(data.amount) !== Math.round(Number(transaction.amount) * 100)
            ) {
              throw new Error("Transfer amount does not match withdrawal");
            }

            if (["pending", "processing"].includes(transaction.status)) {
              const updated = await Transaction.findOneAndUpdate(
                {
                  _id: transaction._id,
                  status: { $in: ["pending", "processing"] },
                },
                {
                  $set: {
                    status: "completed",
                    "gateway.response": data,
                    completedAt: new Date(),
                  },
                },
                { new: true, session },
              );
              if (updated) {
                transaction = updated;
                completedByThisCall = true;
                const clearedReservation = await Wallet.updateOne(
                  {
                    _id: transaction.from.walletId,
                    activeWithdrawalReference: reference,
                  },
                  { $unset: { activeWithdrawalReference: 1 } },
                  { session },
                );
                if (clearedReservation.modifiedCount !== 1) {
                  throw new Error(
                    "Could not clear the completed withdrawal reservation",
                  );
                }
              }
            }
            return;
          }

          transaction = await Transaction.findOneAndUpdate(
            {
              reference,
              type: "payout",
              status: { $in: ["pending", "processing"] },
            },
            {
              $set: {
                status: "completed",
                "gateway.response": data,
                completedAt: new Date(),
              },
            },
            { new: true, session },
          );
        });
      } finally {
        await session.endSession();
      }

      if (completedByThisCall && transaction) {
        const ownerId = transaction.from?.userId;
        const ownerModel = transaction.from?.userModel;
        const notify =
          ownerModel === "Business"
            ? notificationService.notifyBusiness
            : notificationService.notifyProvider;
        if (ownerId && notify) {
          try {
            await notify.call(notificationService, ownerId, {
              type: "transfer_success",
              title: "✅ Payment Received",
              message: `₦${transaction.amount.toLocaleString()} has been deposited to your account`,
            });
          } catch (notificationError) {
            console.error(
              "Failed to notify withdrawal recipient:",
              notificationError,
            );
          }
        }
      } else if (transaction?.type === "payout" && transaction.to?.userId) {
        try {
          await notificationService.notifyProvider(transaction.to.userId, {
            type: "transfer_success",
            title: "✅ Payment Received",
            message: `₦${transaction.amount.toLocaleString()} has been deposited to your account`,
            bookingId: transaction.bookingId,
          });
        } catch (notificationError) {
          console.error(
            "Failed to notify payout recipient:",
            notificationError,
          );
        }
      }

      console.log(`✅ Transfer successful: ${reference}`);
    } catch (error) {
      console.error("Handle transfer success error:", error);
      throw error;
    }
  }

  /**
   * Handle a failed Paystack transfer
   */
  async handleTransferFailed(data) {
    try {
      const reference = data?.reference;
      if (!reference) throw new Error("Transfer reference is required");

      const withdrawal = await Transaction.findOne({
        reference,
        type: "withdrawal",
      }).select("amount");
      if (withdrawal) {
        if (
          data.amount != null &&
          Number(data.amount) !== Math.round(Number(withdrawal.amount) * 100)
        ) {
          throw new Error("Failed transfer amount does not match withdrawal");
        }
        await this.restoreFailedWithdrawal(
          reference,
          data,
          data.reason || "Transfer failed",
        );
        console.log(`❌ Withdrawal transfer failed: ${reference}`);
        return;
      }

      const transaction = await Transaction.findOneAndUpdate(
        {
          reference,
          type: "payout",
          status: { $in: ["pending", "processing"] },
        },
        {
          $set: {
            status: "failed",
            "gateway.response": data,
            "error.message": data.reason || "Transfer failed",
            failedAt: new Date(),
          },
        },
        { new: true },
      );

      if (transaction?.bookingId) {
        await Booking.findByIdAndUpdate(transaction.bookingId, {
          "payment.escrowStatus": "held",
          status: "completed",
        });
      }

      console.log(`❌ Transfer failed: ${reference}`);
    } catch (error) {
      console.error("Handle transfer failed error:", error);
      throw error;
    }
  }
  /**
   * Handle refund processed
   */
  async handleRefundProcessed(data) {
    try {
      const reference = data.reference;

      await Transaction.findOneAndUpdate(
        { reference, type: "refund" },
        {
          status: "completed",
          "gateway.response": data,
          completedAt: new Date(),
        },
      );

      console.log(`✅ Refund processed: ${reference}`);
    } catch (error) {
      console.error("Handle refund processed error:", error);
    }
  }

  /**
   * Generate unique payment reference
   */
  generateReference(prefix = "PAY") {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `${prefix}_${timestamp}_${random}`;
  }

  /**
   * Get list of Nigerian banks
   */
  async getBanks() {
    try {
      const response = await axios.get(
        `${this.paystackBaseURL}/bank?currency=NGN`,
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
          },
        },
      );

      return response.data.data;
    } catch (error) {
      console.error("Get banks error:", error);
      throw error;
    }
  }

  /**
   * Verify bank account
   */
  async verifyBankAccount({ accountNumber, bankCode }) {
    // Destructure the object
    try {
      const response = await axios.get(
        `${this.paystackBaseURL}/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`,
        {
          headers: {
            Authorization: `Bearer ${this.paystackSecretKey}`,
          },
        },
      );

      if (!response.data.status) {
        throw new Error("Bank account verification failed");
      }

      return {
        accountName: response.data.data.account_name,
        accountNumber: response.data.data.account_number,
        bankCode,
      };
    } catch (error) {
      console.error("Verify bank account error:", error);
      throw error;
    }
  }
}

module.exports = new paymentService();
