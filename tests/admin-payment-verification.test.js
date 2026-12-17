const test = require("node:test");
const assert = require("node:assert/strict");

const axios = require("axios");
const Admin = require("../src/modules/admin/Admin.model");
const AdminController = require("../src/modules/admin/admin.controller");
const Buyer = require("../models/ServiceUser");
const Booking = require("../src/modules/bookings/Bookings.model");
const PaymentService = require("../src/modules/payment/payment.service");
const Transaction = require("../src/modules/transactions/transaction.model");
const WalletService = require("../src/modules/wallet/wallet.service");

const replace = (t, target, key, value) => {
  const original = target[key];
  target[key] = value;
  t.after(() => {
    target[key] = original;
  });
};

const createQuery = (value) => ({
  select() {
    return this;
  },
  populate() {
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  },
});

const createExpiredBooking = () => ({
  _id: "booking-id",
  status: "expired",
  scheduleType: "scheduled",
  paymentDeadlineAt: new Date("2026-12-16T12:13:47.815Z"),
  expiredAt: new Date("2026-12-16T12:13:50.569Z"),
  cancellationReason: "Payment window expired",
  cancelledBy: "buyer-id",
  cancelledByModel: "User",
  userId: { _id: "buyer-id" },
  providerId: { _id: "provider-id" },
  businessId: null,
  payment: {
    escrowStatus: "pending",
    discount: { applied: false },
  },
});

const createPaymentTransaction = () => ({
  _id: "transaction-id",
  bookingId: "booking-id",
  reference: "PAY_test_reference",
  status: "pending",
  amount: 21000,
  from: { userId: "buyer-id", userModel: "Buyer" },
  to: { userId: "provider-id", userModel: "Provider" },
  breakdown: {
    agreedPrice: 20000,
    serviceFee: 1000,
    providerCommission: 1400,
    providerReceives: 18600,
    platformEarns: 2400,
    totalAmount: 21000,
  },
});

const mockSuccessfulVerification = (t, booking, transaction) => {
  let bookingUpdate;
  let recordedPayment = false;
  let updatedTransaction;

  replace(t, Transaction, "findOne", async () => transaction);
  replace(t, Transaction, "findOneAndUpdate", async (filter, update) => {
    assert.deepEqual(filter, { _id: transaction._id, status: "pending" });
    assert.equal(update.$set.status, "completed");
    updatedTransaction = {
      ...transaction,
      status: "completed",
      paidAt: update.$set.paidAt,
    };
    return updatedTransaction;
  });
  replace(t, Booking, "findById", async () => booking);
  replace(t, Booking, "findByIdAndUpdate", (bookingId, update) => {
    assert.equal(String(bookingId), booking._id);
    bookingUpdate = update;
    const updatedBooking = {
      ...booking,
      status: update.$set.status,
      payment: {
        ...booking.payment,
        escrowStatus: update.$set["payment.escrowStatus"],
        paidAt: update.$set["payment.paidAt"],
        escrowAmount: update.$set["payment.escrowAmount"],
      },
    };
    const query = {
      populate() {
        return query;
      },
      then(resolve, reject) {
        return Promise.resolve(updatedBooking).then(resolve, reject);
      },
    };
    return query;
  });
  replace(t, axios, "get", async () => ({
    data: {
      status: true,
      data: {
        status: "success",
        reference: transaction.reference,
        amount: 2100000,
        currency: "NGN",
        paid_at: "2026-12-16T12:12:30.000Z",
      },
    },
  }));
  replace(t, WalletService, "recordPayment", async () => {
    recordedPayment = true;
  });
  replace(t, Buyer, "findByIdAndUpdate", async () => {});

  return {
    get bookingUpdate() {
      return bookingUpdate;
    },
    get recordedPayment() {
      return recordedPayment;
    },
    get updatedTransaction() {
      return updatedTransaction;
    },
  };
};

test("admin verification reconciles a successful payment for an expired booking", async (t) => {
  const booking = createExpiredBooking();
  const transaction = createPaymentTransaction();
  const mocks = mockSuccessfulVerification(t, booking, transaction);
  const result = await PaymentService.verifyPayment(transaction.reference, {
    allowExpired: true,
    expectedBookingId: booking._id,
  });

  assert.equal(result.success, true);
  assert.equal(result.booking.status, "paid_escrow_scheduled");
  assert.equal(result.booking.payment.escrowStatus, "held");
  assert.equal(result.booking.payment.escrowAmount, 21000);
  assert.equal(mocks.bookingUpdate.$set.paymentDeadlineAt, null);
  assert.deepEqual(mocks.bookingUpdate.$unset, {
    expiredAt: 1,
    cancellationReason: 1,
    cancelledBy: 1,
    cancelledByModel: 1,
  });
  assert.equal(mocks.updatedTransaction.status, "completed");
  assert.equal(mocks.recordedPayment, true);
});

test("admin verification can recover payment after deadline before expiry job runs", async (t) => {
  const booking = createExpiredBooking();
  booking.status = "payment_pending";
  const transaction = createPaymentTransaction();
  mockSuccessfulVerification(t, booking, transaction);

  const result = await PaymentService.verifyPayment(transaction.reference, {
    allowExpired: true,
    expectedBookingId: booking._id,
  });

  assert.equal(result.booking.status, "paid_escrow_scheduled");
});

test("regular verification still rejects an expired booking", async (t) => {
  const booking = createExpiredBooking();
  const transaction = createPaymentTransaction();
  let paystackCalled = false;

  replace(t, Transaction, "findOne", async () => transaction);
  replace(t, Booking, "findById", async () => booking);
  replace(t, axios, "get", async () => {
    paystackCalled = true;
  });
  replace(t, console, "error", () => {});

  await assert.rejects(
    PaymentService.verifyPayment(transaction.reference),
    /expired before payment was completed/,
  );
  assert.equal(paystackCalled, false);
});

test("admin verification rejects a Paystack amount mismatch", async (t) => {
  const booking = createExpiredBooking();
  const transaction = createPaymentTransaction();
  let transactionUpdated = false;

  replace(t, Transaction, "findOne", async () => transaction);
  replace(t, Transaction, "findOneAndUpdate", async () => {
    transactionUpdated = true;
  });
  replace(t, Booking, "findById", async () => booking);
  replace(t, axios, "get", async () => ({
    data: {
      status: true,
      data: {
        status: "success",
        reference: transaction.reference,
        amount: 1000000,
        currency: "NGN",
      },
    },
  }));
  replace(t, console, "error", () => {});

  await assert.rejects(
    PaymentService.verifyPayment(transaction.reference, {
      allowExpired: true,
      expectedBookingId: booking._id,
    }),
    /amount does not match/,
  );
  assert.equal(transactionUpdated, false);
});

test("recording payment escrow a second time is a no-op", async (t) => {
  let bookingLookupCalled = false;
  replace(t, Transaction, "findOne", () => ({
    select: async () => ({ _id: "already-recorded-payment" }),
  }));
  replace(t, Booking, "findById", async () => {
    bookingLookupCalled = true;
  });

  const result = await WalletService.recordPayment(
    "buyer-id",
    "provider-id",
    "booking-id",
    {},
  );

  assert.equal(result.alreadyRecorded, true);
  assert.equal(bookingLookupCalled, false);
});

test("admin endpoint verifies against the requested booking and allows expiry recovery", async (t) => {
  const booking = createExpiredBooking();
  const admin = {
    _id: "admin-id",
    email: "admin@example.com",
    fullName: "Admin",
  };
  let verifyArguments;

  replace(t, Admin, "findById", () => createQuery(admin));
  replace(t, Booking, "findById", () => createQuery(booking));
  replace(t, Booking, "findByIdAndUpdate", (bookingId, update) => {
    assert.equal(String(bookingId), booking._id);
    assert.equal(update.$set["payment.verificationMethod"], "paystack");
    return createQuery(booking);
  });
  replace(t, PaymentService, "verifyPayment", async (...args) => {
    verifyArguments = args;
    return {
      message: "Payment verified and funds secured in escrow",
      transaction: { reference: "PAY_test_reference" },
    };
  });

  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await AdminController.verifyPayment(
    {
      params: { bookingId: booking._id },
      query: {},
      body: {
        reference: "PAY_test_reference",
        note: "Confirmed in Paystack",
      },
      user: { id: admin._id, role: "admin" },
    },
    response,
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.deepEqual(verifyArguments, [
    "PAY_test_reference",
    { allowExpired: true, expectedBookingId: booking._id },
  ]);
});
