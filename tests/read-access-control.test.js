const test = require("node:test");
const assert = require("node:assert/strict");

const Booking = require("../src/modules/bookings/Bookings.model.js");
const BookingController = require("../src/modules/bookings/bookings.controller.js");
const WalletController = require("../src/modules/wallet/wallet.controller.js");
const WalletService = require("../src/modules/wallet/wallet.service.js");

const createResponse = () => ({
  statusCode: undefined,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("booking list rejects non-operations users before querying bookings", async () => {
  const originalFind = Booking.find;
  let findCalled = false;
  Booking.find = () => {
    findCalled = true;
    throw new Error("Booking.find should not be called");
  };

  try {
    const response = createResponse();
    await BookingController.getAllBookings(
      { user: { id: "buyer-id", role: "buyer" }, query: {} },
      response,
    );

    assert.equal(response.statusCode, 403);
    assert.equal(findCalled, false);
  } finally {
    Booking.find = originalFind;
  }
});

test("booking detail query is scoped to the authenticated buyer", async () => {
  const originalFindOne = Booking.findOne;
  let capturedFilter;
  Booking.findOne = (filter) => {
    capturedFilter = filter;
    return {
      populate() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve(null).then(resolve, reject);
      },
    };
  };

  try {
    const response = createResponse();
    await BookingController.getBookingById(
      {
        params: { id: "booking-id" },
        user: { id: "buyer-id", role: "buyer" },
      },
      response,
    );

    assert.equal(response.statusCode, 404);
    assert.deepEqual(capturedFilter, {
      _id: "booking-id",
      userId: "buyer-id",
    });
  } finally {
    Booking.findOne = originalFindOne;
  }
});

test("booking detail query scopes providers and business owners", async () => {
  const originalFindOne = Booking.findOne;
  const capturedFilters = [];
  Booking.findOne = (filter) => {
    capturedFilters.push(filter);
    return {
      populate() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve(null).then(resolve, reject);
      },
    };
  };

  try {
    for (const user of [
      { id: "provider-id", role: "provider" },
      { id: "business-id", role: "businessOwner" },
    ]) {
      await BookingController.getBookingById(
        { params: { id: "booking-id" }, user },
        createResponse(),
      );
    }

    assert.deepEqual(capturedFilters, [
      {
        _id: "booking-id",
        $or: [
          { providerId: "provider-id" },
          { "assignedStaff.provider": "provider-id" },
        ],
      },
      { _id: "booking-id", businessId: "business-id" },
    ]);
  } finally {
    Booking.findOne = originalFindOne;
  }
});

test("platform wallet summary rejects non-finance users before reading data", async () => {
  const originalGetPlatformSummary = WalletService.getPlatformSummary;
  let serviceCalled = false;
  WalletService.getPlatformSummary = async () => {
    serviceCalled = true;
    throw new Error("Platform summary should not be queried");
  };

  try {
    const response = createResponse();
    await WalletController.getPlatformSummary(
      { user: { id: "buyer-id", role: "buyer" }, query: {} },
      response,
    );

    assert.equal(response.statusCode, 403);
    assert.equal(serviceCalled, false);
  } finally {
    WalletService.getPlatformSummary = originalGetPlatformSummary;
  }
});

test("finance admins can read the platform wallet summary", async () => {
  const originalGetPlatformSummary = WalletService.getPlatformSummary;
  WalletService.getPlatformSummary = async () => ({
    balance: 1000,
    wallet: {},
    transactions: [],
    pagination: {},
  });

  try {
    const response = createResponse();
    await WalletController.getPlatformSummary(
      {
        user: { id: "finance-admin-id", role: "admin", adminRole: "finance_admin" },
        query: {},
      },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data.balance, 1000);
  } finally {
    WalletService.getPlatformSummary = originalGetPlatformSummary;
  }
});
