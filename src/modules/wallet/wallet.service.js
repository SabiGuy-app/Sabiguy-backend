const mongoose = require("mongoose");
const Wallet = require("./Wallet.model");
const Transaction = require("../transactions/transaction.model");
const Booking = require("../bookings/Bookings.model.js");
const Buyer = require("../../../models/ServiceUser");
const Provider = require("../../../models/ServiceProvider");
const discountService = require("../../services/discount.service");
const {
  getPaidBookingStatus,
} = require("../bookings/booking-scheduling.service");
const campaignService = require("../campaigns/campaign.service");

class WalletService {
  constructor() {
    // Platform "account" for bookkeeping only
    this.PLATFORM_WALLET_ID = "000000000000000000000001";
    this.WALLET_FUNDING_DAILY_LIMIT = 20000;
  }

  getLagosDayRange(date = new Date()) {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Lagos",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const parts = formatter.formatToParts(date).reduce((acc, part) => {
      if (part.type !== "literal") acc[part.type] = part.value;
      return acc;
    }, {});
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    const start = new Date(
      Date.UTC(year, month - 1, day, 0, 0, 0) - 60 * 60 * 1000,
    );
    const end = new Date(
      Date.UTC(year, month - 1, day + 1, 0, 0, 0) - 60 * 60 * 1000,
    );
    return { start, end };
  }

  async getUserDailyWalletFundingTotal(userId, date = new Date()) {
    const { start, end } = this.getLagosDayRange(date);
    const result = await Transaction.aggregate([
      {
        $match: {
          type: "credit",
          status: "completed",
          "to.userId": new mongoose.Types.ObjectId(userId),
          "metadata.purpose": "wallet_funding",
          createdAt: { $gte: start, $lt: end },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: "$amount" },
        },
      },
    ]);

    return Number(result?.[0]?.total ?? 0);
  }

  async getRemainingDailyWalletFundingLimit(userId, date = new Date()) {
    const used = await this.getUserDailyWalletFundingTotal(userId, date);
    return Math.max(this.WALLET_FUNDING_DAILY_LIMIT - used, 0);
  }

  async fundUserWallet(userId, amount, reference, notificationService = null) {
    const fundingAmount = Number(amount);
    if (!Number.isInteger(fundingAmount) || fundingAmount < 1000) {
      throw new Error("Minimum wallet funding amount is NGN1,000");
    }

    const remainingLimit =
      await this.getRemainingDailyWalletFundingLimit(userId);
    if (fundingAmount > remainingLimit) {
      throw new Error(
        `Daily wallet funding limit exceeded. You can fund up to NGN${remainingLimit.toLocaleString()} more today.`,
      );
    }

    const buyerWallet = await this.getOrCreateWallet(userId, "Buyer");
    const existingFundingTx = await Transaction.findOne({
      reference,
      type: "credit",
      status: "completed",
      "metadata.purpose": "wallet_funding",
    }).select("_id");

    if (existingFundingTx) {
      return {
        alreadyProcessed: true,
        wallet: buyerWallet,
      };
    }

    const buyerBalanceBefore = {
      available: buyerWallet.balance.available,
      pending: buyerWallet.balance.pending,
      total: buyerWallet.balance.total,
    };

    await buyerWallet.credit(fundingAmount, "earning");

    const buyerBalanceAfter = {
      available: buyerWallet.balance.available,
      pending: buyerWallet.balance.pending,
      total: buyerWallet.balance.total,
    };

    const transaction = await Transaction.create({
      reference,
      type: "credit",
      from: {
        userId,
        userModel: "Buyer",
      },
      to: {
        userId,
        userModel: "Buyer",
        walletId: buyerWallet._id,
      },
      amount: fundingAmount,
      balances: {
        before: buyerBalanceBefore,
        after: buyerBalanceAfter,
      },
      metadata: {
        purpose: "wallet_funding",
      },
      status: "completed",
      description: "Wallet funding",
      completedAt: new Date(),
    });

    if (notificationService) {
      try {
        await notificationService.notifyUser(userId, {
          type: "wallet_funded",
          title: "Wallet Funded",
          message: `Your wallet has been funded with NGN${fundingAmount.toLocaleString()}.`,
          reference,
          amount: fundingAmount,
          availableBalance: buyerBalanceAfter.available,
        });
      } catch (notifyError) {
        console.error(
          "Failed to send wallet funding notification:",
          notifyError.message,
        );
      }
    }

    return {
      alreadyProcessed: false,
      wallet: buyerWallet,
      transaction,
    };
  }

  normalizePaymentBreakdown(breakdown = {}) {
    const agreedPrice = Number(breakdown.agreedPrice);
    const serviceFee = Number(breakdown.serviceFee);
    const providerCommission = Number(breakdown.providerCommission);
    const providerReceives = Number(breakdown.providerReceives);
    const totalAmount = Number(breakdown.totalAmount);
    const platformEarns = Number(breakdown.platformEarns);
    const tax = Number(breakdown.tax ?? 0);
    const discountApplied = Boolean(breakdown.discountApplied);
    const discountAmount = Number(breakdown.discountAmount ?? 0);
    const discountPercent = Number(breakdown.discountPercent ?? 0);
    const originalTotalAmount = Number(
      breakdown.originalTotalAmount ?? totalAmount + discountAmount,
    );
    const originalServiceFee = Number(
      breakdown.originalServiceFee ?? serviceFee,
    );
    const originalProviderCommission = Number(
      breakdown.originalProviderCommission ?? providerCommission,
    );
    const originalPlatformEarns = Number(
      breakdown.originalPlatformEarns ?? platformEarns,
    );
    const promoSubsidyAmount = Number(breakdown.promoSubsidyAmount ?? 0);

    if (
      !Number.isFinite(agreedPrice) ||
      !Number.isFinite(serviceFee) ||
      !Number.isFinite(providerCommission) ||
      !Number.isFinite(providerReceives) ||
      !Number.isFinite(totalAmount) ||
      !Number.isFinite(platformEarns) ||
      agreedPrice < 0 ||
      serviceFee < 0 ||
      providerCommission < 0 ||
      providerReceives < 0 ||
      totalAmount <= 0 ||
      platformEarns < 0 ||
      tax < 0
    ) {
      throw new Error("Invalid payment breakdown");
    }

    return {
      agreedPrice,
      serviceFee,
      providerCommission,
      providerReceives,
      totalAmount,
      platformEarns,
      tax,
      discountApplied,
      discountAmount,
      discountPercent,
      originalTotalAmount,
      originalServiceFee,
      originalProviderCommission,
      originalPlatformEarns,
      promoSubsidyAmount,
    };
  }

  async getPlatformWallet(session = null) {
    const platformId = new mongoose.Types.ObjectId(this.PLATFORM_WALLET_ID);

    let walletQuery = Wallet.findOne({
      ownerId: platformId,
      ownerModel: "Platform",
    });
    if (session) walletQuery = walletQuery.session(session);
    let wallet = await walletQuery;

    if (!wallet) {
      const walletData = {
        ownerId: platformId,
        ownerModel: "Platform",
        balance: { available: 0, pending: 0, total: 0 },
        metadata: {
          note: "Virtual wallet for platform accounting",
          isVirtual: true,
        },
      };
      if (session) {
        [wallet] = await Wallet.create([walletData], { session });
      } else {
        wallet = await Wallet.create(walletData);
      }
    }

    return wallet;
  }

  async recordPlatformFee(
    amount,
    bookingId,
    feeType = "platform_fee",
    session = null,
  ) {
    const transactionType =
      feeType === "commission" ? "commission" : "platform_fee";
    if (transactionType === "commission") {
      let existingCommissionQuery = Transaction.findOne({
        bookingId,
        type: transactionType,
        status: "completed",
      });
      if (session) existingCommissionQuery = existingCommissionQuery.session(session);
      if (await existingCommissionQuery) {
        return this.getPlatformWallet(session);
      }
    }

    const platformWallet = await this.getPlatformWallet(session);

    // Record balance before
    const balanceBefore = {
      available: platformWallet.balance.available,
      pending: platformWallet.balance.pending,
      total: platformWallet.balance.total,
    };

    await platformWallet.credit(
      amount,
      "fee",
      session ? { session } : {},
    );

    const balanceAfter = {
      available: platformWallet.balance.available,
      pending: platformWallet.balance.pending,
      total: platformWallet.balance.total,
    };

    const description =
      feeType === "commission"
        ? `Provider commission collected for booking #${bookingId}`
        : `Platform fee collected for booking #${bookingId}`;

    const transactionData = {
      reference: this.generateReference("FEE"),
      type: transactionType,
      to: {
        userId: new mongoose.Types.ObjectId(this.PLATFORM_WALLET_ID),
        userModel: "Platform",
        walletId: platformWallet._id,
      },
      amount,
      bookingId,
      balances: {
        before: balanceBefore,
        after: balanceAfter,
      },
      description,
      status: "completed",
      completedAt: new Date(),
    };
    if (session) {
      await Transaction.create([transactionData], { session });
    } else {
      await Transaction.create(transactionData);
    }

    return platformWallet;
  }

  // Easy revenue queries
  async getPlatformRevenue() {
    const platformWallet = await this.getPlatformWallet();
    return {
      totalRevenue: platformWallet.balance.total,
      availableRevenue: platformWallet.balance.available,
      wallet: platformWallet,
    };
  }

  async getPlatformSummary({ page = 1, limit = 20, type } = {}) {
    const platformWallet = await this.getPlatformWallet();
    const platformId = new mongoose.Types.ObjectId(this.PLATFORM_WALLET_ID);

    const query = {
      $or: [{ "from.userId": platformId }, { "to.userId": platformId }],
    };
    if (type) query.type = type;

    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip((page - 1) * limit)
      .populate("bookingId", "serviceType status pricingBreakdown")
      .lean();

    const total = await Transaction.countDocuments(query);

    return {
      wallet: platformWallet,
      balance: platformWallet.balance,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
      transactions,
    };
  }

  async tipProviderFromWallet(
    userId,
    providerId,
    amount,
    bookingId,
    notificationService = null,
  ) {
    try {
      const tipAmount = Number(amount);
      if (!Number.isFinite(tipAmount) || tipAmount <= 0) {
        throw new Error("Invalid tip amount");
      }

      const buyerWallet = await this.getOrCreateWallet(userId, "Buyer");
      if (buyerWallet.balance.available < tipAmount) {
        throw new Error(
          `Insufficient wallet balance. Required: ${totalCharge}, Available: ₦${buyerWallet.balance.available}`,
        );
      }

      const buyerBalanceBefore = {
        available: buyerWallet.balance.available,
        pending: buyerWallet.balance.pending,
        total: buyerWallet.balance.total,
      };

      buyerWallet.balance.available -= tipAmount;
      buyerWallet.balance.total -= tipAmount;
      buyerWallet.lastTransactionAt = new Date();
      await buyerWallet.save();

      const buyerBalanceAfter = {
        available: buyerWallet.balance.available,
        pending: buyerWallet.balance.pending,
        total: buyerWallet.balance.total,
      };

      const providerWallet = await this.getOrCreateWallet(
        providerId,
        "Provider",
      );
      const providerBalanceBefore = {
        available: providerWallet.balance.available,
        pending: providerWallet.balance.pending,
        total: providerWallet.balance.total,
      };

      await providerWallet.credit(tipAmount, "earning");

      const providerBalanceAfter = {
        available: providerWallet.balance.available,
        pending: providerWallet.balance.pending,
        total: providerWallet.balance.total,
      };

      const transaction = await Transaction.create({
        reference: this.generateReference("TIP"),
        type: "tip",
        from: {
          userId,
          userModel: "Buyer",
          walletId: buyerWallet._id,
        },
        to: {
          userId: providerId,
          userModel: "Provider",
          walletId: providerWallet._id,
        },
        amount: tipAmount,
        bookingId,
        balances: {
          before: buyerBalanceBefore,
          after: buyerBalanceAfter,
        },
        status: "completed",
        description: `Tip for booking #${bookingId}`,
        completedAt: new Date(),
      });

      if (notificationService) {
        try {
          const buyerId = userId?._id ?? userId;
          const subtotal = normalizedBreakdown.agreedPrice;
          const userPlatformFee = normalizedBreakdown.userPlatformFee;
          const providerPlatformFee = normalizedBreakdown.providerCommission;
          const originalProviderPlatformFee =
            normalizedBreakdown.originalProviderCommission ??
            providerPlatformFee;
          const discountAmount = normalizedBreakdown.discountAmount;
          const taxAmount = normalizedBreakdown.tax;
          const promoApplied = Boolean(normalizedBreakdown.discountApplied);
          const promoSummary = promoApplied
            ? "Promo applied"
            : "No promo applied";

          await notificationService.notifyProvider(providerId, {
            type: "payment_received",
            title: "Payment Secured in Escrow",
            message: `NGN${normalizedBreakdown.providerReceives.toLocaleString()} has been secured in escrow for booking #${bookingId}. Booking fee: NGN${subtotal.toLocaleString()}. Service charge (15%): NGN${originalProviderPlatformFee.toLocaleString()}. Complete the service to receive payment.`,
            bookingId,
            amount: normalizedBreakdown.providerReceives,
            pendingBalance: providerBalanceAfter.pending,
          });

          await notificationService.notifyUser(buyerId, {
            type: "payment_received",
            title: "Payment Successful",
            message: promoApplied
              ? `${promoSummary}. Your payment is secured. Subtotal: NGN${subtotal.toLocaleString()}. Promo discount: NGN${discountAmount.toLocaleString()}. Platform fee: NGN${userPlatformFee.toLocaleString()}. Tax: NGN${taxAmount.toLocaleString()}. Total amount: NGN${normalizedBreakdown.totalAmount.toLocaleString()}.`
              : `${promoSummary}. Your payment is secured. Subtotal: NGN${subtotal.toLocaleString()}. Platform fee: NGN${userPlatformFee.toLocaleString()}. Tax: NGN${taxAmount.toLocaleString()}. Total amount: NGN${normalizedBreakdown.totalAmount.toLocaleString()}.`,
            bookingId,
            amount: normalizedBreakdown.totalAmount,
          });
        } catch (notifyError) {
          console.error(
            "Failed to send escrow notification to provider:",
            notifyError.message,
          );
        }
      }

      return {
        success: true,
        transaction,
        buyerBalance: buyerBalanceAfter,
        providerBalance: providerBalanceAfter,
      };
    } catch (error) {
      console.error("Tip from wallet error:", error);
      throw error;
    }
  }
  /**
   * Record a payment transaction (user pays)
   */
  async recordPayment(
    userId,
    providerId,
    bookingId,
    breakdown,
    notificationService = null,
  ) {
    try {
      const recordedPayment = await Transaction.findOne({
        bookingId,
        type: "payment",
        status: "completed",
        "to.walletId": { $exists: true, $ne: null },
      }).select("_id");
      if (recordedPayment) {
        return {
          success: true,
          alreadyRecorded: true,
        };
      }

      const normalizedBreakdown = this.normalizePaymentBreakdown(breakdown);
      const booking = await Booking.findById(bookingId).select("businessId");
      if (!booking) throw new Error("Booking not found");
      const ownerId = booking.businessId || providerId;
      const ownerModel = booking.businessId ? "Business" : "Provider";
      const recipientWallet = await this.getOrCreateWallet(ownerId, ownerModel);

      const recipientBalanceBefore = {
        available: recipientWallet.balance.available,
        pending: recipientWallet.balance.pending,
        total: recipientWallet.balance.total,
      };

      // Hold the net payout in the wallet of the booking's actual recipient.
      await recipientWallet.addPending(normalizedBreakdown.providerReceives);

      const recipientBalanceAfter = {
        available: recipientWallet.balance.available,
        pending: recipientWallet.balance.pending,
        total: recipientWallet.balance.total,
      };

      if (normalizedBreakdown.serviceFee > 0) {
        await this.recordPlatformFee(
          normalizedBreakdown.serviceFee,
          bookingId,
          "platform_fee",
        );
      }

      await Transaction.findOneAndUpdate(
        { bookingId, type: "payment", status: "completed" },
        {
          $set: {
            breakdown: normalizedBreakdown,
            amount: normalizedBreakdown.totalAmount,
            "to.userId": ownerId,
            "to.userModel": ownerModel,
            "to.walletId": recipientWallet._id,
            "balances.recipientBefore": recipientBalanceBefore,
            "balances.recipientAfter": recipientBalanceAfter,
          },
        },
        { new: true },
      );

      if (notificationService) {
        try {
          const buyerId = userId?._id ?? userId;
          const subtotal = normalizedBreakdown.agreedPrice;
          const userPlatformFee = normalizedBreakdown.serviceFee;
          const providerPlatformFee = normalizedBreakdown.providerCommission;
          const originalProviderPlatformFee =
            normalizedBreakdown.originalProviderCommission ??
            providerPlatformFee;
          const discountAmount = normalizedBreakdown.discountAmount;
          const taxAmount = normalizedBreakdown.tax;
          const promoApplied = Boolean(normalizedBreakdown.discountApplied);

          const recipientNotification = {
            type: "payment_received",
            title: "Payment Secured in Escrow",
            message: `NGN${normalizedBreakdown.providerReceives.toLocaleString()} has been secured in escrow for booking #${bookingId}. Booking fee: NGN${subtotal.toLocaleString()}. Service charge (7%): NGN${originalProviderPlatformFee.toLocaleString()}. Complete the service to receive payment.`,
            bookingId,
            amount: normalizedBreakdown.providerReceives,
            pendingBalance: recipientBalanceAfter.pending,
          };
          if (ownerModel === "Business") {
            await notificationService.notifyBusiness(ownerId, recipientNotification);
          } else {
            await notificationService.notifyProvider(ownerId, recipientNotification);
          }

          await notificationService.notifyUser(buyerId, {
            type: "payment_received",
            title: "Payment Successful",
            message: promoApplied
              ? `Your payment is secured. Subtotal: NGN${subtotal.toLocaleString()}. Promo discount: NGN${discountAmount.toLocaleString()}. Platform fee: NGN${userPlatformFee.toLocaleString()}. Tax: NGN${taxAmount.toLocaleString()}. Total amount: NGN${normalizedBreakdown.totalAmount.toLocaleString()}.`
              : `Your payment is secured. Subtotal: NGN${subtotal.toLocaleString()}. Platform fee: NGN${userPlatformFee.toLocaleString()}. Tax: NGN${taxAmount.toLocaleString()}. Total amount: NGN${normalizedBreakdown.totalAmount.toLocaleString()}.`,
            bookingId,
            amount: normalizedBreakdown.totalAmount,
          });
        } catch (notifyError) {
          console.error(
            "Failed to send escrow notification to provider:",
            notifyError.message,
          );
        }
      }

      return {
        success: true,
        wallet: recipientWallet,
        ownerId,
        ownerModel,
        balanceAfter: recipientBalanceAfter,
        amount: normalizedBreakdown.providerReceives,
      };
    } catch (error) {
      console.error("Record payment error:", error);
      throw error;
    }
  }

  async migrateLegacyBusinessEscrow(
    bookingId,
    businessId,
    amount,
    businessWallet,
    session,
  ) {
    let paymentTransactionQuery = Transaction.findOne({
      bookingId,
      type: "payment",
      status: "completed",
      "to.userId": businessId,
      "to.userModel": "Business",
    }).select("to breakdown");
    if (session) paymentTransactionQuery = paymentTransactionQuery.session(session);
    const paymentTransaction = await paymentTransactionQuery;

    const legacyWalletId = paymentTransaction?.to?.walletId;
    const recordedAmount = Number(
      paymentTransaction?.breakdown?.providerReceives,
    );
    if (
      !legacyWalletId ||
      !Number.isFinite(recordedAmount) ||
      Math.abs(recordedAmount - amount) > 0.01
    ) {
      throw new Error("Business escrow is not present in the business wallet");
    }

    let legacyWalletQuery = Wallet.findOne({
      _id: legacyWalletId,
      ownerId: businessId,
      ownerModel: "Provider",
    }).select("_id");
    if (session) legacyWalletQuery = legacyWalletQuery.session(session);
    const legacyWallet = await legacyWalletQuery;
    let existingProviderQuery = Provider.exists({ _id: businessId });
    if (session) existingProviderQuery = existingProviderQuery.session(session);
    if (!legacyWallet || (await existingProviderQuery)) {
      throw new Error("Legacy business escrow wallet could not be verified safely");
    }

    const debitedLegacyWallet = await Wallet.findOneAndUpdate(
      {
        _id: legacyWallet._id,
        ownerId: businessId,
        ownerModel: "Provider",
        "balance.pending": { $gte: amount },
      },
      {
        $inc: {
          "balance.pending": -amount,
          "balance.total": -amount,
        },
        $set: { lastTransactionAt: new Date() },
      },
      { new: true, session },
    );
    if (!debitedLegacyWallet) {
      throw new Error("Legacy business escrow balance is insufficient");
    }

    const creditedBusinessWallet = await Wallet.updateOne(
      {
        _id: businessWallet._id,
        ownerId: businessId,
        ownerModel: "Business",
      },
      {
        $inc: {
          "balance.pending": amount,
          "balance.total": amount,
        },
        $set: { lastTransactionAt: new Date() },
      },
      { session },
    );
    if (creditedBusinessWallet.modifiedCount !== 1) {
      throw new Error("Could not transfer escrow to the business wallet");
    }
    const updatedPayment = await Transaction.updateOne(
      { _id: paymentTransaction._id },
      {
        $set: {
          "to.walletId": businessWallet._id,
          "metadata.legacyBusinessEscrowMigratedAt": new Date(),
        },
      },
      { session },
    );
    if (updatedPayment.modifiedCount !== 1) {
      throw new Error("Could not record the business escrow transfer");
    }
  }

  async releaseEscrow(
    recipientId,
    amount,
    bookingId,
    notificationService = null,
    ownerModel = "Provider",
    session = null,
  ) {
    try {
      // Fetch booking to get subtotal for bonus calculation
      let bookingQuery = Booking.findById(bookingId)
        .select("agreedPrice pricingBreakdown");
      if (session) bookingQuery = bookingQuery.session(session);
      const booking = await bookingQuery.lean();

      if (!booking) {
        throw new Error("Booking not found");
      }

      const bookingSubtotal =
        booking.agreedPrice ||
        booking.pricingBreakdown?.subtotal ||
        booking.pricingBreakdown?.agreedPrice ||
        0;

      let wallet = await this.getOrCreateWallet(
        recipientId,
        ownerModel,
        session,
      );
      if (ownerModel === "Business" && wallet.balance.pending < amount) {
        await this.migrateLegacyBusinessEscrow(
          bookingId,
          recipientId,
          amount,
          wallet,
          session,
        );
        let walletQuery = Wallet.findById(wallet._id);
        if (session) walletQuery = walletQuery.session(session);
        wallet = await walletQuery;
      }
      if (wallet.balance.pending < amount) {
        throw new Error("Insufficient escrow funds in recipient wallet");
      }

      const balanceBefore = {
        available: wallet.balance.available,
        pending: wallet.balance.pending,
        bonus: wallet.balance.bonus,
        total: wallet.balance.total,
      };

      // Calculate and credit 5% bonus based on booking subtotal
      const bonusAmount =
        ownerModel === "Provider" ? Math.round(bookingSubtotal * 0.05) : 0;
      const releasedWallet = await Wallet.findOneAndUpdate(
        {
          _id: wallet._id,
          "balance.pending": { $gte: amount },
        },
        {
          $inc: {
            "balance.pending": -amount,
            "balance.available": amount,
            "balance.bonus": bonusAmount,
            "balance.total": bonusAmount,
            totalEarnings: amount,
          },
          $set: { lastTransactionAt: new Date() },
        },
        { new: true, session },
      );
      if (!releasedWallet) {
        throw new Error("Insufficient escrow funds in recipient wallet");
      }

      const balanceAfter = {
        available: releasedWallet.balance.available,
        pending: releasedWallet.balance.pending,
        bonus: releasedWallet.balance.bonus,
        total: releasedWallet.balance.total,
      };

      // Create transaction
      const transactionData = {
        reference: this.generateReference("REL"),
        type: "escrow_release",
        to: {
          userId: recipientId,
          userModel: ownerModel,
          walletId: wallet._id,
        },
        amount,
        bonusAmount: bonusAmount,
        bookingId,
        metadata: {
          bookingSubtotal,
          payoutAmount: amount,
          ownerModel,
          ...(bonusAmount > 0
            ? { bonusPercent: 5, bonusCalculatedFrom: "booking_subtotal" }
            : {}),
        },
        balances: {
          before: balanceBefore,
          after: balanceAfter,
        },
        status: "completed",
        description:
          ownerModel === "Business"
            ? `Payment released to business wallet for completed booking #${bookingId}. Amount: NGN${amount}.`
            : `Payment released for completed booking #${bookingId}. Amount: NGN${amount}. Bonus 5% of NGN${bookingSubtotal} (NGN${bonusAmount}) credited to bonus balance.`,
        completedAt: new Date(),
      };
      let transaction;
      if (session) {
        [transaction] = await Transaction.create([transactionData], { session });
      } else {
        transaction = await Transaction.create(transactionData);
      }

      return { wallet: releasedWallet, transaction, alreadyProcessed: false };
    } catch (error) {
      console.error("Fund wallet error:", error);
      throw error;
    }
  }

  // Pay from user wallet balance (instead of Paystack)

  async payFromWallet(
    userId,
    providerId,
    amount,
    bookingId,
    notificationService = null,
  ) {
    try {
      const existingBooking = await Booking.findById(bookingId)
        .select(
          "status payment applyRideDiscount userId providerId agreedPrice calculatedPrice budget serviceType totalAmount serviceFee providerCommission providerReceives platformEarns driverReceives pricingBreakdown pricingMeta",
        )
        .lean();

      if (!existingBooking) {
        throw new Error("Booking not found");
      }

      const pricingBreakdown = existingBooking.pricingBreakdown ?? {};
      const baseBreakdown =
        pricingBreakdown.breakdown ?? pricingBreakdown ?? {};
      const buyer = await Buyer.findById(userId)
        .select("firstRideDiscountUsed isNewUser")
        .lean();
      const applyRideDiscount = Boolean(
        existingBooking.applyRideDiscount ??
        existingBooking.payment?.discount?.applied ??
        false,
      );
      const promoPricing = discountService.buildLaunchPromoBreakdown({
        user: buyer,
        booking: existingBooking,
        pricingBreakdown: baseBreakdown,
        applyDiscount: applyRideDiscount,
      });
      const agreedPrice = Number(promoPricing.agreedPrice);
      const totalCharge = Number(promoPricing.totalAmount);
      const serviceFee = Number(promoPricing.serviceFee);
      const providerCommission = Number(promoPricing.providerCommission);
      const providerReceives = Number(promoPricing.providerReceives);
      const platformEarns = Number(promoPricing.platformEarns);

      if (
        !Number.isFinite(agreedPrice) ||
        !Number.isFinite(totalCharge) ||
        !Number.isFinite(serviceFee) ||
        !Number.isFinite(providerCommission) ||
        !Number.isFinite(providerReceives) ||
        !Number.isFinite(platformEarns) ||
        agreedPrice <= 0 ||
        totalCharge <= 0
      ) {
        throw new Error("Invalid booking pricing data");
      }

      const paymentAlreadyCaptured =
        existingBooking.payment?.paidAt ||
        ["held", "released"].includes(existingBooking.payment?.escrowStatus) ||
        [
          "paid_escrow",
          "paid_escrow_scheduled",
          "start_job_pending",
          "in_progress",
          "completed",
          "funds_released",
        ].includes(existingBooking.status);

      if (paymentAlreadyCaptured) {
        throw new Error("This booking has already been paid for");
      }

      const existingPaymentTx = await Transaction.findOne({
        bookingId,
        type: "payment",
        status: "completed",
      }).select("_id");

      if (existingPaymentTx) {
        throw new Error("Payment already recorded for this booking");
      }

      const buyerWallet = await this.getOrCreateWallet(userId, "Buyer");
      const promoCreditPreview = await campaignService.getUsableCreditAmount(
        userId,
        totalCharge,
      );
      const cashCharge = Math.max(0, totalCharge - promoCreditPreview);

      console.log("?? Buyer Wallet before payment:", {
        available: buyerWallet.balance.available,
        pending: buyerWallet.balance.pending,
        total: buyerWallet.balance.total,
      });

      if (buyerWallet.balance.available < cashCharge) {
        const shortfallAmount = cashCharge - buyerWallet.balance.available;
        const message = promoCreditPreview > 0
          ? `Your NGN${promoCreditPreview.toLocaleString()} promotional credit will remain available. Add NGN${shortfallAmount.toLocaleString()} to your wallet to complete this booking.`
          : `Add NGN${shortfallAmount.toLocaleString()} to your wallet to complete this booking.`;
        const error = new Error(
          message,
        );
        error.statusCode = 400;
        error.code = "INSUFFICIENT_WALLET_BALANCE";
        error.details = {
          amountDueAfterPromo: cashCharge,
          walletAvailable: buyerWallet.balance.available,
          shortfallAmount,
          promotionalCreditApplied: promoCreditPreview,
        };
        throw error;
      }

      const promotionalCredit = await campaignService.consumeCredits(
        userId,
        totalCharge,
        bookingId,
      );

      const buyerBalanceBefore = {
        available: buyerWallet.balance.available,
        pending: buyerWallet.balance.pending,
        total: buyerWallet.balance.total,
      };

      buyerWallet.balance.available -= cashCharge;
      buyerWallet.balance.total -= cashCharge;
      buyerWallet.lastTransactionAt = new Date();
      await buyerWallet.save();

      const buyerBalanceAfter = {
        available: buyerWallet.balance.available,
        pending: buyerWallet.balance.pending,
        total: buyerWallet.balance.total,
      };

      const transaction = await Transaction.create({
        reference: this.generateReference("WPAY"),
        type: "payment",
        from: {
          userId,
          userModel: "Buyer",
          walletId: buyerWallet._id,
        },
        to: {
          userId: providerId,
          userModel: "Provider",
        },
        amount: totalCharge,
        agreedPrice,
        bookingId,
        metadata: {
          promotionalCreditApplied: promotionalCredit.applied,
          cashPaidFromWallet: promotionalCredit.cashAmount,
        },
        breakdown: {
          agreedPrice,
          serviceFee,
          providerCommission,
          providerReceives,
          platformEarns,
          totalAmount: totalCharge,
          tax: Number(baseBreakdown.tax ?? pricingBreakdown.tax ?? 0),
          discountApplied: promoPricing.discountApplied,
          discountAmount: promoPricing.discountAmount,
          discountPercent: promoPricing.discountPercent,
          discountCode: promoPricing.discountCode,
          originalTotalAmount: promoPricing.originalTotalAmount,
          originalServiceFee: promoPricing.originalServiceFee,
          originalProviderCommission: promoPricing.originalProviderCommission,
          originalPlatformEarns: promoPricing.originalPlatformEarns,
          promoSubsidyAmount: promoPricing.promoSubsidyAmount,
        },
        balances: {
          before: buyerBalanceBefore,
          after: buyerBalanceAfter,
        },
        status: "completed",
        description: `Payment from wallet for booking #${bookingId}`,
        paidAt: new Date(),
        completedAt: new Date(),
      });

      const booking = await Booking.findByIdAndUpdate(
        bookingId,
        {
          status: getPaidBookingStatus(existingBooking),
          "payment.method": "wallet",
          "payment.escrowStatus": "held",
          "payment.paidAt": new Date(),
          "payment.escrowAmount": totalCharge,
          "payment.providerReceives": providerReceives,
          "payment.transactionReference": transaction.reference,
          "payment.discount": promoPricing.discountApplied
            ? {
                code: promoPricing.discountCode,
                percent: promoPricing.discountPercent,
                amount: promoPricing.discountAmount,
                applied: promoPricing.discountApplied,
                reason: promoPricing.discountReason,
                usedBefore: promoPricing.launchPromoSummary.used,
                usedAfter: promoPricing.launchPromoSummary.usedAfter,
                remainingAfter: promoPricing.launchPromoSummary.remainingAfter,
              }
            : (existingBooking.payment?.discount ?? undefined),
          serviceFee,
          providerCommission,
          providerReceives,
          platformEarns,
          totalAmount: totalCharge,
          calculatedPrice: totalCharge,
          agreedPrice,
          pricingBreakdown: {
            ...(pricingBreakdown || {}),
            breakdown: baseBreakdown,
            launchPromo: promoPricing.launchPromo,
            launchPromoSummary: promoPricing.launchPromoSummary,
            discountAmount: promoPricing.discountAmount,
            discountPercent: promoPricing.discountPercent,
            discountApplied: promoPricing.discountApplied,
            discountCode: promoPricing.discountCode,
            originalTotalAmount: promoPricing.originalTotalAmount,
            discountedTotalAmount: promoPricing.totalAmount,
            originalServiceFee: promoPricing.originalServiceFee,
            originalProviderCommission: promoPricing.originalProviderCommission,
            originalPlatformEarns: promoPricing.originalPlatformEarns,
            promoSubsidyAmount: promoPricing.promoSubsidyAmount,
          },
        },
        { new: true },
      )
        .populate("userId", "fullName email")
        .populate("providerId", "userId");

      if (!booking) {
        throw new Error("Booking not found");
      }

      if (promoPricing.discountApplied) {
        await Buyer.findByIdAndUpdate(userId, {
          $inc: { firstRideDiscountUsed: 1 },
          $set: { isNewUser: false },
        });
      } else {
        await Buyer.findByIdAndUpdate(userId, {
          $set: { isNewUser: false },
        });
      }

      await this.recordPayment(
        userId,
        providerId,
        booking._id,
        {
          agreedPrice,
          serviceFee,
          providerCommission,
          providerReceives,
          platformEarns,
          totalAmount: totalCharge,
          tax: Number(baseBreakdown.tax ?? pricingBreakdown.tax ?? 0),
          discountApplied: promoPricing.discountApplied,
          discountAmount: promoPricing.discountAmount,
          discountPercent: promoPricing.discountPercent,
          discountCode: promoPricing.discountCode,
          originalTotalAmount: promoPricing.originalTotalAmount,
          originalServiceFee: promoPricing.originalServiceFee,
          originalProviderCommission: promoPricing.originalProviderCommission,
          originalPlatformEarns: promoPricing.originalPlatformEarns,
          promoSubsidyAmount: promoPricing.promoSubsidyAmount,
        },
        notificationService,
      );

      console.log(`? Paid from wallet: ?${amount} for booking ${bookingId}`);

      if (notificationService) {
        try {
          await notificationService.createNotification({
            providerId,
            type: "payment_received",
            title: "?? Payment Secured",
            message: `Payment secured for your ${booking.serviceType} booking. Complete the service to receive payment.`,
            data: {
              bookingId: booking._id,
              amount: providerReceives,
            },
          });

          await notificationService.createNotification({
            userId,
            type: "payment_sent",
            title: "? Payment Successful",
            message: `Your payment is secured. New available balance: NGN${buyerBalanceAfter.available.toLocaleString()}`,
            data: {
              bookingId: booking._id,
              amount: totalCharge,
              newBalance: buyerBalanceAfter.available,
            },
          });
        } catch (notifyError) {
          console.error(
            "Failed to send wallet payment notifications:",
            notifyError.message,
          );
        }
      }

      return {
        success: true,
        message: "Payment completed and funds secured in escrow",
        booking,
        transaction,
        wallet: buyerWallet,
      };
    } catch (error) {
      console.error("Pay from wallet error:", error);
      throw error;
    }
  }

  async getTransactionHistory(userId, userModel, options = {}) {
    const { page = 1, limit = 20, type, status } = options;

    // ✅ More flexible query - search across all models for this userId
    const query = {
      $or: [{ "from.userId": userId }, { "to.userId": userId }],
    };

    if (type) query.type = type;
    if (status) query.status = status;

    console.log("🔍 Transaction query:", JSON.stringify(query, null, 2));

    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip((page - 1) * limit)
      .populate(
        "bookingId",
        "reference serviceType status pricingBreakdown agreedPrice calculatedPrice totalAmount budget serviceFee providerCommission providerReceives platformEarns driverReceives",
      )
      .lean();

    const total = await Transaction.countDocuments(query);

    console.log(
      `✅ Found ${transactions.length} transactions out of ${total} total`,
    );

    // Format transactions
    const formatted = transactions.map((txn) => {
      const isCredit = txn.to?.userId?.toString() === userId.toString();
      const bookingSubtotal = Number(
        txn.bookingId?.pricingBreakdown?.subtotal ??
          txn.bookingId?.agreedPrice ??
          txn.bookingId?.calculatedPrice ??
          txn.bookingId?.totalAmount ??
          txn.bookingId?.budget ??
          NaN,
      );
      const derivedSubtotal =
        Number.isFinite(txn.breakdown?.providerReceives) &&
        Number.isFinite(txn.breakdown?.providerCommission)
          ? Number(txn.breakdown.providerReceives) +
            Number(txn.breakdown.providerCommission)
          : null;
      const providerSubtotal = Number.isFinite(bookingSubtotal)
        ? bookingSubtotal
        : Number.isFinite(derivedSubtotal)
          ? derivedSubtotal
          : null;
      const isProviderCredit = userModel === "Provider" && isCredit;
      const displayAmountValue =
        isProviderCredit && providerSubtotal !== null
          ? providerSubtotal
          : txn.amount;

      return {
        ...txn,
        amount: txn.amount,
        direction: isCredit ? "credit" : "debit",
        displayAmount: isCredit ? `+₦${displayAmountValue}` : `-₦${txn.amount}`,
        displayLabel:
          isProviderCredit && providerSubtotal !== null ? "Subtotal" : "Amount",
        subtotal: isProviderCredit ? providerSubtotal : null,
        providerSubtotal,
      };
    });

    return {
      transactions: formatted,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  async getBalance(ownerId, ownerModel) {
    const wallet = await this.getOrCreateWallet(ownerId, ownerModel);

    return {
      available: wallet.balance.available,
      pending: wallet.balance.pending,
      bonus: wallet.balance.bonus,
      total: wallet.balance.total,
      totalEarnings: wallet.totalEarnings,
      totalWithdrawals: wallet.totalWithdrawals,
    };
  }

  /**
   * Get wallet summary
   */
  async getWalletSummary(userId, userModel) {
    const wallet = await this.getOrCreateWallet(userId, userModel);

    // Get transaction stats
    const stats = await Transaction.aggregate([
      {
        $match: {
          $or: [
            { "from.userId": mongoose.Types.ObjectId(userId) },
            { "to.userId": mongoose.Types.ObjectId(userId) },
          ],
          status: "completed",
        },
      },
      {
        $group: {
          _id: "$type",
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        },
      },
    ]);

    return {
      balance: wallet.balance,
      bonus: wallet.balance.bonus,
      totalEarnings: wallet.totalEarnings,
      totalWithdrawals: wallet.totalWithdrawals,
      stats,
    };
  }

  /**
   * Helper: Get or create wallet
   */
  async getOrCreateWallet(ownerId, ownerModel, session = null) {
    const normalizedOwnerId =
      ownerId && ownerId.toString
        ? ownerId
        : new mongoose.Types.ObjectId(ownerId);

    try {
      return await Wallet.findOneAndUpdate(
        { ownerId: normalizedOwnerId, ownerModel },
        {
          $setOnInsert: {
            ownerId: normalizedOwnerId,
            ownerModel,
            balance: {
              available: 0,
              pending: 0,
              total: 0,
            },
          },
        },
        {
          new: true,
          upsert: true,
          setDefaultsOnInsert: true,
          ...(session ? { session } : {}),
        },
      );
    } catch (error) {
      if (error?.code === 11000 && !session) {
        const wallet = await Wallet.findOne({
          ownerId: normalizedOwnerId,
          ownerModel,
        });

        if (wallet) {
          return wallet;
        }
      }

      throw error;
    }
  }

  /**
   * Generate unique reference
   */
  generateReference(prefix = "TXN") {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `${prefix}_${timestamp}_${random}`;
  }
}

module.exports = new WalletService();
