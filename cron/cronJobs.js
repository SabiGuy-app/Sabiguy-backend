/**
 * Cron Jobs Handler
 * This file is run by PM2 as a separate process to handle all scheduled tasks
 */

require("dotenv").config();
const cron = require("node-cron");
const connectToDB = require("../utils/db");
const Booking = require("../src/modules/bookings/Bookings.model.js");
const notificationService = require("./notificationService");
const paymentService = require("../src/modules/payment/payment.service");
const campaignService = require("../src/modules/campaigns/campaign.service");
const createAutoCompleteBookingsJob = require("./autoCompleteBookings");

// Connect to database
connectToDB().catch((err) => {
  console.error("Failed to connect to database:", err);
  process.exit(1);
});

console.log(`[${new Date().toISOString()}] Cron jobs service started`);

function getBookingLabel(booking) {
  return (
    booking?.title ||
    booking?.serviceType ||
    booking?.subCategory ||
    `Booking ${booking?._id || ""}`
  );
}

function getProviderName(provider) {
  return (
    provider?.fullName ||
    provider?.BusinessName ||
    provider?.jobTitle ||
    provider?.service ||
    provider?.email ||
    "Provider"
  );
}

/**
 * EXPIRE PROVIDER ACCEPTANCE BOOKINGS
 *
 * Bookings waiting for a provider must be accepted within 10 minutes.
 * This runs every minute so the status changes shortly after the deadline.
 */
cron.schedule("* * * * *", async () => {
  try {
    const acceptanceDeadline = new Date(Date.now() - 10 * 60 * 1000);
    const result = await Booking.updateMany(
      {
        status: "awaiting_provider_acceptance",
        createdAt: { $lte: acceptanceDeadline },
      },
      {
        $set: {
          status: "booking_expired",
          expiredAt: new Date(),
        },
      },
    );

    if (result.modifiedCount > 0) {
      console.log(
        `[${new Date().toISOString()}] Expired ${result.modifiedCount} booking(s) awaiting provider acceptance`,
      );
    }
  } catch (error) {
    console.error(
      "Error expiring provider acceptance bookings:",
      error.message,
    );
  }
});

/**
 * BOOKING COMPLETION WORKFLOW
 *
 * Cron job to send completion notifications every 30 minutes
 * Checks for bookings with status 'completed' but not yet 'user_accepted_completion' or 'disputed'
 * Sends notifications to users asking them to accept completion or dispute
 *
 * Cron pattern: (every 30 minutes)
 */
cron.schedule("*/30 * * * *", async () => {
  try {
    console.log(
      `[${new Date().toISOString()}] Running: Send booking completion notifications`,
    );

    const oneMinuteAgo = new Date(Date.now() - 1 * 60 * 1000);
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000); // back to 30 mins

    // Find bookings that are 'completed' but not accepted or disputed
    const pendingCompletionBookings = await Booking.find({
      status: "completed",
      completedAt: { $exists: true, $lte: oneMinuteAgo }, // Only notify if completed more than 1 minute ago
      disputeRaisedAt: { $exists: false },
      $or: [
        { lastNotifiedAt: { $exists: false } },
        { lastNotifiedAt: { $lte: thirtyMinutesAgo } },
      ],
    }).populate("userId providerId");

    console.log(
      `Found ${pendingCompletionBookings.length} bookings pending user action`,
    );

    for (const booking of pendingCompletionBookings) {
      try {
        const bookingLabel = getBookingLabel(booking);
        const providerName = getProviderName(booking.providerId);

        // Send notification to user about job completion
        await notificationService.notifyUser(booking.userId._id, {
          type: "booking_completed_awaiting_acceptance",
          title: "Job Completed",
          body: `Your "${bookingLabel}" booking has been completed by the provider. Please accept the completion or raise a dispute if needed.`,
          bookingId: booking._id,
          bookingTitle: bookingLabel,
          providerId: booking.providerId._id,
          providerName,
          action: "ACCEPT_COMPLETION",
        });

        booking.lastNotifiedAt = new Date();
        await booking.save();

        console.log(
          `✓ Notification sent to user ${booking.userId._id} for booking ${booking._id}`,
        );
      } catch (error) {
        console.error(
          `✗ Error sending notification for booking ${booking._id}:`,
          error.message,
        );
      }
    }
  } catch (error) {
    console.error(
      "Error in booking completion notifications cron:",
      error.message,
    );
  }
});

/**
 * Auto-complete eligible bookings and retry payouts left held after failure.
 * Runs every two hours.
 */
cron.schedule(
  "0 */2 * * *",
  createAutoCompleteBookingsJob({
    Booking,
    notificationService,
    paymentService,
    getBookingLabel,
    getProviderName,
  }),
);

/**
 * PROMOTIONAL CAMPAIGN BONUS REMINDERS AND EXPIRY
 *
 * Runs hourly so expiry and scheduled reminders are applied promptly.
 */
cron.schedule("0 * * * *", async () => {
  try {
    const result = await campaignService.processCreditExpiryAndReminders();
    if (result.remindersSent > 0 || result.expired > 0) {
      console.log(
        `[${new Date().toISOString()}] Promotional credits: ${result.remindersSent} reminder(s), ${result.expired} expired`,
      );
    }
  } catch (error) {
    console.error(
      "Error processing promotional campaign credits:",
      error.message,
    );
  }
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM received. Shutting down gracefully...");
  process.exit(0);
});

process.on("SIGINT", () => {
  console.log("SIGINT received. Shutting down gracefully...");
  process.exit(0);
});
