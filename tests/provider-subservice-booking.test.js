const test = require("node:test");
const assert = require("node:assert/strict");

const Provider = require("../models/ServiceProvider");
const Booking = require("../src/modules/bookings/Bookings.model");
const bookingController = require("../src/modules/bookings/bookings.controller");
const notificationService = require("../src/services/notification.service");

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

test("provider service booking uses the selected sub-service price and duration", async () => {
  const originalProviderFindOne = Provider.findOne;
  const originalBookingFind = Booking.find;
  const originalBookingCreate = Booking.create;
  const originalNotifyProvider = notificationService.notifyProvider;
  const originalGeocodeWithFallback = bookingController.geocodeWithFallback;
  let createdBooking;

  Provider.findOne = () => ({
    select: async () => ({
      availability: { isAvailable: true },
      job: [{ service: "Photography & Videography" }],
      service: [
        {
          serviceName: "Birthday Photography",
          subServices: [
            {
              subService: "Children Birthday Photography",
              duration: "1 hour",
              pricingModel: {
                walk_in: 1000,
                provider_address: 5000,
                customer_address: 20000,
              },
            },
          ],
        },
      ],
    }),
  });
  Booking.find = () => ({
    select: () => ({
      lean: async () => [],
    }),
  });
  Booking.create = async (booking) => {
    createdBooking = booking;
    return { ...booking, _id: "64f000000000000000000001" };
  };
  notificationService.notifyProvider = async () => {};
  bookingController.geocodeWithFallback = async () => {
    throw new Error("Geocoding should not be needed for supplied coordinates");
  };

  try {
    const response = createResponse();
    await bookingController.createServiceBooking(
      {
        user: { id: "64d000000000000000000001" },
        body: {
          category: "Photography & Videography",
          service: [
            {
              serviceName: "Birthday Photography",
              subService: "Children Birthday Photography",
              pricingOption: "customer_address",
            },
          ],
          date: "2099-05-06",
          time: "10:00 AM",
          location: {
            address: "Ikeja, Lagos",
            latitude: 6.6,
            longitude: 3.35,
          },
          providerId: PROVIDER_ID,
        },
      },
      response,
    );

    assert.equal(response.statusCode, 201);
    assert.equal(createdBooking.serviceDetails.price, 20000);
    assert.deepEqual(createdBooking.serviceDetails.items[0], {
      serviceName: "Birthday Photography",
      subService: "Children Birthday Photography",
      duration: "1 hour",
      pricingOption: "customer_address",
      price: 20000,
    });
  } finally {
    Provider.findOne = originalProviderFindOne;
    Booking.find = originalBookingFind;
    Booking.create = originalBookingCreate;
    notificationService.notifyProvider = originalNotifyProvider;
    bookingController.geocodeWithFallback = originalGeocodeWithFallback;
  }
});

test("provider service booking rejects an overlapping scheduled booking", async () => {
  const originalProviderFindOne = Provider.findOne;
  const originalBookingFind = Booking.find;
  const originalBookingCreate = Booking.create;
  const originalGeocodeWithFallback = bookingController.geocodeWithFallback;
  const conflictingBookingId = "64f000000000000000000009";
  let createCalled = false;

  Provider.findOne = () => ({
    select: async () => ({
      availability: { isAvailable: true },
      job: [{ service: "Photography & Videography" }],
      service: [
        {
          serviceName: "Birthday Photography",
          duration: "1 hour",
          pricingModel: {
            walk_in: 1000,
            provider_address: 5000,
            customer_address: 20000,
          },
        },
      ],
    }),
  });
  Booking.find = (query) => {
    assert.ok(
      query.$or.some((condition) => String(condition.providerId) === PROVIDER_ID),
    );
    assert.ok(query.status.$in.includes("awaiting_provider_acceptance"));
    return {
      select: () => ({
        lean: async () => [
          {
            _id: conflictingBookingId,
            scheduleType: "scheduled",
            scheduleDate: "2099-05-06",
            scheduledTime: "10:00 AM",
            estimatedDuration: { value: 60 },
          },
        ],
      }),
    };
  };
  Booking.create = async () => {
    createCalled = true;
    throw new Error("Overlapping booking must not be created");
  };
  bookingController.geocodeWithFallback = async () => {
    throw new Error("Geocoding should not be needed for supplied coordinates");
  };

  try {
    const response = createResponse();
    await bookingController.createServiceBooking(
      {
        user: { id: "64d000000000000000000001" },
        body: {
          category: "Photography & Videography",
          service: [
            {
              serviceName: "Birthday Photography",
              pricingOption: "customer_address",
            },
          ],
          date: "2099-05-06",
          time: "10:00 AM",
          location: {
            address: "Ikeja, Lagos",
            latitude: 6.6,
            longitude: 3.35,
          },
          providerId: PROVIDER_ID,
        },
      },
      response,
    );

    assert.equal(response.statusCode, 409);
    assert.equal(response.body.conflictingBookingId, conflictingBookingId);
    assert.equal(createCalled, false);
  } finally {
    Provider.findOne = originalProviderFindOne;
    Booking.find = originalBookingFind;
    Booking.create = originalBookingCreate;
    bookingController.geocodeWithFallback = originalGeocodeWithFallback;
  }
});
