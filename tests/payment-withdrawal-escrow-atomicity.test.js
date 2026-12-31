const test = require("node:test");
const assert = require("node:assert/strict");

const mongoose = require("mongoose");
const Booking = require("../src/modules/bookings/Bookings.model");
const PaymentService = require("../src/modules/payment/payment.service");
const Provider = require("../models/ServiceProvider");
const Transaction = require("../src/modules/transactions/transaction.model");
const Wallet = require("../src/modules/wallet/Wallet.model");
const WalletService = require("../src/modules/wallet/wallet.service");
const notificationService = require("../src/services/notification.service");
const axios = require("axios");

const replace = (t, target, key, value) => {
  const original = target[key];
  target[key] = value;
  t.after(() => {
    target[key] = original;
  });
};

const createQuery = (value) => ({
  populate() {
    return this;
  },
  select() {
    return this;
  },
  session() {
    return this;
  },
  lean() {
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  },
});

const createSession = () => ({
  active: false,
  async withTransaction(callback) {
    this.active = true;
    try {
      return await callback();
    } finally {
      this.active = false;
    }
  },
  async endSession() {},
});

test("withdrawal reserves funds and records pending before requesting Paystack", async (t) => {
  const session = createSession();
  const events = [];
  const referencePattern = /^WTH_/;
  const owner = {
    _id: "provider-id",
    completedJobs: 1,
    paystackRecipientCode: "recipient-code",
    accountNumber: "1234567890",
    accountName: "Provider",
    bankCode: "001",
    bankName: "Bank",
  };
  const wallet = {
    _id: "wallet-id",
    balance: { available: 3000, pending: 0, bonus: 0, total: 3000 },
  };
  const reservedWallet = {
    ...wallet,
    balance: { available: 500, pending: 0, bonus: 0, total: 500 },
  };
  let withdrawal;

  replace(t, mongoose, "startSession", async () => session);
  replace(t, Provider, "findById", async () => owner);
  replace(t, PaymentService, "validateDailyWithdrawalLimit", async () => {});
  replace(t, WalletService, "getOrCreateWallet", async () => wallet);
  replace(t, Wallet, "findById", () => createQuery(wallet));
  replace(t, Wallet, "findOneAndUpdate", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter["balance.available"].$gte, 2500);
    assert.deepEqual(filter.activeWithdrawalReference, { $in: [null] });
    assert.equal(update.$inc["balance.available"], -2500);
    events.push("reserve");
    return reservedWallet;
  });
  replace(t, Transaction, "create", async (documents, options) => {
    assert.equal(options.session, session);
    withdrawal = { ...documents[0] };
    assert.equal(withdrawal.type, "withdrawal");
    assert.equal(withdrawal.status, "pending");
    assert.match(withdrawal.reference, referencePattern);
    events.push("pending-record");
    return [withdrawal];
  });
  replace(t, axios, "post", async (url, body) => {
    assert.equal(url, `${PaymentService.paystackBaseURL}/transfer`);
    assert.equal(body.reference, withdrawal.reference);
    events.push("transfer");
    assert.ok(events.indexOf("pending-record") < events.indexOf("transfer"));
    return {
      data: {
        status: true,
        data: {
          reference: body.reference,
          amount: body.amount,
          status: "pending",
        },
      },
    };
  });
  replace(t, Transaction, "updateOne", async (filter, update) => {
    assert.equal(filter.status, "pending");
    withdrawal.status = update.$set.status;
    withdrawal.gateway.response = update.$set["gateway.response"];
    return { modifiedCount: 1 };
  });
  replace(t, Transaction, "findOne", async () => withdrawal);

  const result = await PaymentService.withdrawToBank(
    owner._id,
    2500,
    "available",
    "Provider",
  );

  assert.equal(result.success, true);
  assert.equal(result.transaction.status, "processing");
  assert.deepEqual(events, ["reserve", "pending-record", "transfer"]);
});

test("failed withdrawal webhook restores its reserved balance only once", async (t) => {
  const session = createSession();
  const reference = "WTH_failure_case";
  const withdrawal = {
    _id: "withdrawal-id",
    reference,
    type: "withdrawal",
    status: "pending",
    amount: 2500,
    withdrawalType: "available",
    from: {
      userId: "provider-id",
      userModel: "Provider",
      walletId: "wallet-id",
    },
  };
  let transitionCount = 0;
  let balanceRestoreCount = 0;

  replace(t, mongoose, "startSession", async () => session);
  replace(t, Transaction, "findOne", () => ({
    select() {
      return Promise.resolve(withdrawal);
    },
  }));
  replace(t, Transaction, "findOneAndUpdate", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.type, "withdrawal");
    assert.deepEqual(filter.status.$in, ["pending", "processing"]);
    if (transitionCount > 0) return null;
    transitionCount += 1;
    withdrawal.status = update.$set.status;
    return withdrawal;
  });
  replace(t, Wallet, "updateOne", async (filter, update, options) => {
    assert.equal(options.session, session);
    if (update.$inc) {
      balanceRestoreCount += 1;
      assert.equal(update.$inc["balance.available"], 2500);
      assert.equal(update.$inc["balance.total"], 2500);
      return { modifiedCount: 1 };
    }
    assert.equal(filter.activeWithdrawalReference, reference);
    return { modifiedCount: 1 };
  });

  await PaymentService.handleTransferFailed({
    reference,
    amount: 250000,
    reason: "Transfer rejected",
  });
  await PaymentService.handleTransferFailed({
    reference,
    amount: 250000,
    reason: "Transfer rejected",
  });

  assert.equal(withdrawal.status, "failed");
  assert.equal(balanceRestoreCount, 1);
});

test("successful withdrawal webhook completes and unlocks the wallet once", async (t) => {
  const session = createSession();
  const reference = "WTH_success_case";
  const withdrawal = {
    _id: "withdrawal-id",
    reference,
    type: "withdrawal",
    status: "processing",
    amount: 2500,
    from: {
      userId: "provider-id",
      userModel: "Provider",
      walletId: "wallet-id",
    },
  };
  let transitionCount = 0;
  let reservationClearCount = 0;
  let notificationCount = 0;

  replace(t, mongoose, "startSession", async () => session);
  replace(t, Transaction, "findOne", () => createQuery(withdrawal));
  replace(t, Transaction, "findOneAndUpdate", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.deepEqual(filter.status.$in, ["pending", "processing"]);
    if (transitionCount > 0) return null;
    transitionCount += 1;
    withdrawal.status = update.$set.status;
    return withdrawal;
  });
  replace(t, Wallet, "updateOne", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.activeWithdrawalReference, reference);
    assert.deepEqual(update.$unset, { activeWithdrawalReference: 1 });
    reservationClearCount += 1;
    return { modifiedCount: 1 };
  });
  replace(t, notificationService, "notifyProvider", async () => {
    notificationCount += 1;
  });

  await PaymentService.handleTransferSuccess({
    reference,
    amount: 250000,
    status: "success",
  });
  await PaymentService.handleTransferSuccess({
    reference,
    amount: 250000,
    status: "success",
  });

  assert.equal(withdrawal.status, "completed");
  assert.equal(reservationClearCount, 1);
  assert.equal(notificationCount, 1);
});

test("admin withdrawal reconciliation applies Paystack's failed transfer result", async (t) => {
  const reference = "WTH_reconcile_case";
  const withdrawal = {
    reference,
    type: "withdrawal",
    status: "processing",
    amount: 2500,
  };
  let failureData;

  replace(t, Transaction, "findOne", async () => withdrawal);
  replace(t, axios, "get", async (url) => {
    assert.equal(
      url,
      `${PaymentService.paystackBaseURL}/transfer/verify/${reference}`,
    );
    return {
      data: {
        status: true,
        data: {
          reference,
          amount: 250000,
          status: "failed",
          reason: "Bank rejected transfer",
        },
      },
    };
  });
  replace(t, PaymentService, "handleTransferFailed", async (data) => {
    failureData = data;
    withdrawal.status = "failed";
  });

  const result = await PaymentService.reconcileWithdrawal(reference);

  assert.equal(failureData.reason, "Bank rejected transfer");
  assert.equal(result.status, "failed");
  assert.equal(result.transaction, withdrawal);
});

test("escrow release commits commission, wallet release, and booking claim together", async (t) => {
  const session = createSession();
  const booking = {
    _id: "booking-id",
    status: "user_accepted_completion",
    userId: { _id: "buyer-id" },
    providerId: { _id: "provider-id" },
    businessId: null,
    driverReceives: 900,
    providerCommission: 100,
    payment: { escrowStatus: "held" },
  };
  const paymentTransaction = {
    bookingId: booking._id,
    status: "completed",
    to: {
      userId: "provider-id",
      userModel: "Provider",
      walletId: "provider-wallet",
    },
    breakdown: { providerReceives: 900 },
  };
  const releaseTransaction = { type: "escrow_release" };
  let commissionCalls = 0;
  let walletReleaseCalls = 0;
  let notificationCalls = 0;

  replace(t, mongoose, "startSession", async () => session);
  replace(t, Booking, "findById", () => createQuery(booking));
  replace(t, Booking, "findOneAndUpdate", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.status, "user_accepted_completion");
    assert.equal(filter["payment.escrowStatus"], "held");
    booking.status = update.$set.status;
    booking.payment.escrowStatus = update.$set["payment.escrowStatus"];
    booking.payment.releasedAt = update.$set["payment.releasedAt"];
    return booking;
  });
  replace(t, Provider, "findById", () => createQuery({ _id: "provider-id" }));
  replace(t, Transaction, "findOne", (filter) =>
    createQuery(filter.type === "payment" ? paymentTransaction : null),
  );
  replace(t, WalletService, "recordPlatformFee", async (...args) => {
    assert.equal(session.active, true);
    assert.equal(args[1], booking._id);
    assert.equal(args[2], "commission");
    assert.equal(args[3], session);
    commissionCalls += 1;
  });
  replace(t, WalletService, "releaseEscrow", async (...args) => {
    assert.equal(session.active, true);
    assert.equal(args[2], booking._id);
    assert.equal(args[4], "Provider");
    assert.equal(args[5], session);
    walletReleaseCalls += 1;
    return { transaction: releaseTransaction };
  });
  replace(t, notificationService, "notifyProvider", async () => {
    notificationCalls += 1;
  });

  const firstResult = await PaymentService.releaseEscrow(
    booking._id,
    "buyer-id",
  );
  const retryResult = await PaymentService.releaseEscrow(
    booking._id,
    "buyer-id",
  );

  assert.equal(firstResult.success, true);
  assert.equal(firstResult.transaction, releaseTransaction);
  assert.equal(retryResult.message, "Payment already released from escrow");
  assert.equal(commissionCalls, 1);
  assert.equal(walletReleaseCalls, 1);
  assert.equal(notificationCalls, 1);
});

test("wallet escrow release updates the wallet and ledger in its session", async (t) => {
  const session = createSession();
  session.active = true;
  const wallet = {
    _id: "provider-wallet",
    balance: { available: 100, pending: 900, bonus: 0, total: 1000 },
  };
  const updatedWallet = {
    ...wallet,
    balance: { available: 1000, pending: 0, bonus: 50, total: 1050 },
  };
  let createdTransaction;

  replace(t, Booking, "findById", () =>
    createQuery({ agreedPrice: 1000, pricingBreakdown: {} }),
  );
  replace(t, WalletService, "getOrCreateWallet", async () => wallet);
  replace(t, Wallet, "findOneAndUpdate", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter["balance.pending"].$gte, 900);
    assert.equal(update.$inc["balance.pending"], -900);
    assert.equal(update.$inc["balance.available"], 900);
    assert.equal(update.$inc["balance.bonus"], 50);
    assert.equal(update.$inc["balance.total"], 50);
    return updatedWallet;
  });
  replace(t, Transaction, "create", async (documents, options) => {
    assert.equal(options.session, session);
    createdTransaction = documents[0];
    return [createdTransaction];
  });

  const result = await WalletService.releaseEscrow(
    "provider-id",
    900,
    "booking-id",
    null,
    "Provider",
    session,
  );

  assert.equal(result.wallet, updatedWallet);
  assert.equal(result.transaction, createdTransaction);
  assert.equal(createdTransaction.type, "escrow_release");
  assert.equal(createdTransaction.bookingId, "booking-id");
});
