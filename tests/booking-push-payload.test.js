const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const Provider = require("../models/ServiceProvider");
const notificationService = require("../src/services/notification.service");

test("new booking push includes platform background notification settings", async () => {
  const originals = {
    firebaseInitialized: notificationService.firebaseInitialized,
    findById: Provider.findById,
    messagingDescriptor: Object.getOwnPropertyDescriptor(admin, "messaging"),
  };
  let sentMessage;

  notificationService.firebaseInitialized = true;
  Provider.findById = () => ({
    select: async () => ({ fcmToken: "test-fcm-token" }),
  });
  Object.defineProperty(admin, "messaging", {
    configurable: true,
    value: () => ({
      send: async (message) => {
        sentMessage = message;
      },
    }),
  });

  try {
    await notificationService.sendPushNotification("provider-id", "Provider", {
      type: "new_booking_request",
      title: "New booking request",
      message: "A customer requested a booking.",
      bookingId: "booking-id",
    });

    assert.deepEqual(sentMessage.notification, {
      title: "New booking request",
      body: "A customer requested a booking.",
    });
    assert.equal(sentMessage.data.type, "new_booking_request");
    assert.equal(sentMessage.data.bookingId, "booking-id");
    assert.equal(sentMessage.android.priority, "high");
    assert.equal(sentMessage.android.notification.channelId, "booking_alerts");
    assert.equal(sentMessage.android.notification.sound, "booking_alert");
    assert.equal(sentMessage.apns.payload.aps.sound, "booking_alert.wav");
  } finally {
    notificationService.firebaseInitialized = originals.firebaseInitialized;
    Provider.findById = originals.findById;
    if (originals.messagingDescriptor) {
      Object.defineProperty(admin, "messaging", originals.messagingDescriptor);
    } else {
      delete admin.messaging;
    }
  }
});
