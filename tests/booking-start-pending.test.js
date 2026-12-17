const test = require("node:test");
const assert = require("node:assert/strict");

const Booking = require("../src/modules/bookings/Bookings.model");
const Provider = require("../models/ServiceProvider");
const notificationService = require("../src/services/notification.service");
const providerController = require("../src/modules/provider/provider.controller");
const {
  processScheduledBookings,
} = require("../src/modules/bookings/booking-expiry.job");
const {
  findProviderScheduleConflict,
} = require("../src/modules/bookings/booking-scheduling.service");

const PROVIDER_ID = "64a000000000000000000001";

const createResponse = () => ({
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
});

test("start-job-pending blocks provider booking attempts regardless of appointment time", async () => {
  const originalBookingFind = Booking.find;
  const pendingBooking = {
    _id: "64f000000000000000000002",
    status: "start_job_pending",
    scheduleType: "scheduled",
    scheduleDate: "2099-05-06",
    scheduledTime: "4:00 PM",
  };
  let queried;
  Booking.find = (query) => {
    queried = query;
    return {
      select: () => ({
        lean: async () => [pendingBooking],
      }),
    };
  };

  try {
    const conflict = await findProviderScheduleConflict(PROVIDER_ID, {
      scheduleType: "scheduled",
      scheduleDate: "2099-05-07",
      scheduledTime: "8:00 PM",
      estimatedDuration: { value: 60 },
    });

    assert.equal(conflict, pendingBooking);
    assert.deepEqual(queried.$or, [
      { providerId: PROVIDER_ID },
      { "assignedStaff.provider": PROVIDER_ID },
    ]);
  } finally {
    Booking.find = originalBookingFind;
  }
});

test("overdue paid scheduled bookings block requests before the cron updates their status", async () => {
  const originalBookingFind = Booking.find;
  const overdueBooking = {
    _id: "64f000000000000000000005",
    status: "paid_escrow_scheduled",
    scheduleType: "scheduled",
    scheduleDate: "2020-05-06",
    scheduledTime: "4:00 PM",
  };
  Booking.find = () => ({
    select: () => ({
      lean: async () => [overdueBooking],
    }),
  });

  try {
    const conflict = await findProviderScheduleConflict(PROVIDER_ID, {
      scheduleType: "scheduled",
      scheduleDate: "2099-05-07",
      scheduledTime: "8:00 PM",
      estimatedDuration: { value: 60 },
    });

    assert.equal(conflict, overdueBooking);
  } finally {
    Booking.find = originalBookingFind;
  }
});

test("scheduled booking becomes start-job-pending when its start time is due", async () => {
  const originals = {
    bookingFind: Booking.find,
    findOneAndUpdate: Booking.findOneAndUpdate,
    notifyUser: notificationService.notifyUser,
    notifyProvider: notificationService.notifyProvider,
  };
  const scheduledBooking = {
    _id: "64f000000000000000000003",
    status: "paid_escrow_scheduled",
    scheduleType: "scheduled",
    scheduleDate: "2099-05-06",
    scheduledTime: "4:00 PM",
    providerId: PROVIDER_ID,
    userId: "64d000000000000000000001",
    subCategory: "Birthday Photography",
  };
  let update;

  Booking.find = () => ({
    select: () => ({
      lean: async () => [scheduledBooking],
    }),
  });
  Booking.findOneAndUpdate = async (_filter, updateDocument) => {
    update = updateDocument;
    return { ...scheduledBooking, status: "start_job_pending" };
  };
  notificationService.notifyUser = async () => {};
  notificationService.notifyProvider = async () => {};

  try {
    const result = await processScheduledBookings(
      new Date("2099-05-06T16:00:00.000Z"),
    );

    assert.equal(result.activated, 1);
    assert.equal(update.$set.status, "start_job_pending");
  } finally {
    Booking.find = originals.bookingFind;
    Booking.findOneAndUpdate = originals.findOneAndUpdate;
    notificationService.notifyUser = originals.notifyUser;
    notificationService.notifyProvider = originals.notifyProvider;
  }
});

test("overdue start is escalated once after fifteen minutes", async () => {
  const originals = {
    bookingFind: Booking.find,
    findOneAndUpdate: Booking.findOneAndUpdate,
    notifyUser: notificationService.notifyUser,
    notifyProvider: notificationService.notifyProvider,
  };
  const overdueBooking = {
    _id: "64f000000000000000000006",
    status: "start_job_pending",
    scheduleType: "scheduled",
    scheduleDate: "2099-05-06",
    scheduledTime: "4:00 PM",
    providerId: PROVIDER_ID,
    userId: "64d000000000000000000001",
    subCategory: "Birthday Photography",
  };
  let notificationsSent = 0;
  Booking.find = (query) => ({
    select: () => ({
      lean: async () => {
        if (query.status === "start_job_pending") {
          return overdueBooking.startJobOverdueNotifiedAt ? [] : [overdueBooking];
        }
        return [];
      },
    }),
  });
  Booking.findOneAndUpdate = async (_filter, update) => {
    Object.assign(overdueBooking, update.$set);
    return overdueBooking;
  };
  notificationService.notifyUser = async () => {
    notificationsSent += 1;
  };
  notificationService.notifyProvider = async () => {
    notificationsSent += 1;
  };

  try {
    const now = new Date("2099-05-06T16:20:00.000Z");
    const firstRun = await processScheduledBookings(now);
    const secondRun = await processScheduledBookings(now);

    assert.equal(firstRun.overdueEscalations, 1);
    assert.equal(secondRun.overdueEscalations, 0);
    assert.equal(notificationsSent, 2);
    assert.equal(
      overdueBooking.startJobOverdueNotifiedAt.toISOString(),
      now.toISOString(),
    );
  } finally {
    Booking.find = originals.bookingFind;
    Booking.findOneAndUpdate = originals.findOneAndUpdate;
    notificationService.notifyUser = originals.notifyUser;
    notificationService.notifyProvider = originals.notifyProvider;
  }
});

test("provider can start a start-job-pending booking and clear the account lock", async () => {
  const originals = {
    bookingFindOne: Booking.findOne,
    bookingFind: Booking.find,
    providerFindById: Provider.findById,
    notifyUser: notificationService.notifyUser,
  };
  const booking = {
    _id: "64f000000000000000000004",
    status: "start_job_pending",
    serviceType: "Photography & Videography",
    subCategory: "Birthday Photography",
    scheduleType: "scheduled",
    scheduleDate: "2099-05-06",
    scheduledTime: "4:00 PM",
    estimatedDuration: { value: 60 },
    userId: { _id: "64d000000000000000000001", fullName: "Customer" },
    async save() {},
  };
  Booking.findOne = () => ({
    populate: async () => booking,
  });
  Provider.findById = () => ({
    select: async () => ({ fullName: "Provider" }),
  });
  notificationService.notifyUser = async () => {};

  try {
    const response = createResponse();
    await providerController.startJob(
      { user: { id: PROVIDER_ID }, params: { bookingId: String(booking._id) } },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(booking.status, "in_progress");
    assert.ok(booking.startedAt instanceof Date);
    Booking.find = () => ({
      select: () => ({
        lean: async () => [booking],
      }),
    });
    const conflictAfterStart = await findProviderScheduleConflict(PROVIDER_ID, {
      scheduleType: "scheduled",
      scheduleDate: "2099-05-07",
      scheduledTime: "8:00 PM",
      estimatedDuration: { value: 60 },
    });
    assert.equal(conflictAfterStart, null);
  } finally {
    Booking.findOne = originals.bookingFindOne;
    Booking.find = originals.bookingFind;
    Provider.findById = originals.providerFindById;
    notificationService.notifyUser = originals.notifyUser;
  }
});
