const test = require("node:test");
const assert = require("node:assert/strict");

const createAutoCompleteBookingsJob = require("../cron/autoCompleteBookings");

const createQuery = (result) => ({
  populate() {
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(result).then(resolve, reject);
  },
});

test("auto-completion retries held escrow after failure and only notifies after release", async () => {
  const booking = {
    _id: "booking-id",
    status: "completed",
    completedAt: new Date(0),
    disputeRaisedAt: undefined,
    payment: { escrowStatus: "held" },
    userId: { _id: "buyer-id" },
    providerId: { _id: "provider-id" },
    providerReceives: 4200,
    save: async () => {},
  };
  const queries = [];
  const notifications = [];
  let releaseAttempts = 0;

  const Booking = {
    find(filter) {
      queries.push(filter);
      const isEligible =
        booking.status === "completed" ||
        (booking.status === "user_accepted_completion" &&
          booking.payment.escrowStatus === "held");
      return createQuery(isEligible ? [booking] : []);
    },
    async findOneAndUpdate(filter, update) {
      assert.equal(filter.status, "completed");
      booking.status = update.$set.status;
      return booking;
    },
  };

  const notificationService = {
    async notifyUser(_userId, data) {
      notifications.push(data);
    },
    async notifyProvider(_providerId, data) {
      notifications.push(data);
    },
  };

  const paymentService = {
    async releaseEscrow() {
      releaseAttempts += 1;
      if (releaseAttempts === 1) {
        throw new Error("temporary database failure");
      }

      booking.status = "funds_released";
      booking.payment.escrowStatus = "released";
      return { success: true, transaction: { reference: "release-ref" } };
    },
  };

  const job = createAutoCompleteBookingsJob({
    Booking,
    notificationService,
    paymentService,
    getBookingLabel: () => "Service",
    getProviderName: () => "Provider",
    logger: { log() {}, error() {} },
  });

  await job();

  assert.equal(booking.status, "user_accepted_completion");
  assert.equal(releaseAttempts, 1);
  assert.equal(notifications.length, 0);

  await job();

  assert.equal(releaseAttempts, 2);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[1].$or, [
    { status: "completed" },
    {
      status: "user_accepted_completion",
      "payment.escrowStatus": "held",
    },
  ]);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].status, "funds_released");
  assert.equal(notifications[1].escrowReleased, true);

  await job();
  assert.equal(releaseAttempts, 2);
});

test("auto-completion does not claim release without a release transaction", async () => {
  const booking = {
    _id: "booking-id",
    status: "completed",
    completedAt: new Date(0),
    userId: { _id: "buyer-id" },
    providerId: { _id: "provider-id" },
    payment: { escrowStatus: "held" },
  };
  const notifications = [];
  const job = createAutoCompleteBookingsJob({
    Booking: {
      find: () => createQuery([booking]),
      findOneAndUpdate: async () => {
        booking.status = "user_accepted_completion";
        return booking;
      },
    },
    notificationService: {
      async notifyUser(_userId, data) {
        notifications.push(data);
      },
      async notifyProvider(_providerId, data) {
        notifications.push(data);
      },
    },
    paymentService: {
      async releaseEscrow() {
        return { success: true, message: "No funds in escrow" };
      },
    },
    getBookingLabel: () => "Service",
    getProviderName: () => "Provider",
    logger: { log() {}, error() {} },
  });

  await job();

  assert.equal(booking.status, "user_accepted_completion");
  assert.equal(notifications.length, 0);
});
