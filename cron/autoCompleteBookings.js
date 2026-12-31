const createAutoCompleteBookingsJob = ({
  Booking,
  notificationService,
  paymentService,
  getBookingLabel,
  getProviderName,
  logger = console,
}) => async () => {
  try {
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const autoCompleteBookings = await Booking.find({
      completedAt: { $lte: twelveHoursAgo, $exists: true },
      disputeRaisedAt: { $exists: false },
      $or: [
        { status: "completed" },
        {
          status: "user_accepted_completion",
          "payment.escrowStatus": "held",
        },
      ],
    })
      .populate("userId", "fullName deviceTokens")
      .populate("providerId", "fullName email deviceTokens");

    logger.log(
      `Found ${autoCompleteBookings.length} bookings to auto-complete or retry`,
    );

    for (const booking of autoCompleteBookings) {
      try {
        const userId = booking.userId._id;
        const providerId = booking.providerId._id;
        const bookingLabel = getBookingLabel(booking);
        const providerName = getProviderName(booking.providerId);

        if (booking.status === "completed") {
          const claimedBooking = await Booking.findOneAndUpdate(
            {
              _id: booking._id,
              status: "completed",
              completedAt: { $lte: twelveHoursAgo, $exists: true },
              disputeRaisedAt: { $exists: false },
            },
            { $set: { status: "user_accepted_completion" } },
            { new: true },
          );
          if (!claimedBooking) continue;
        }

        const releaseResult = await paymentService.releaseEscrow(
          booking._id,
          userId,
        );
        if (!releaseResult?.success || !releaseResult.transaction) {
          throw new Error("Escrow release did not complete");
        }

        await notificationService.notifyUser(userId, {
          type: "booking_auto_completed",
          title: "Job Auto-Completed",
          body: `Your booking "${bookingLabel}" was automatically marked as completed after 12 hours with no dispute. Funds have been released to the provider.`,
          bookingId: booking._id,
          bookingTitle: bookingLabel,
          status: "funds_released",
        });

        await notificationService.notifyProvider(providerId, {
          type: "booking_auto_completed",
          title: "Job Confirmed & Funds Released",
          body: `Your booking "${bookingLabel}" was automatically confirmed after 12 hours. The user did not dispute it, and funds have been released to your wallet.`,
          bookingId: booking._id,
          bookingTitle: bookingLabel,
          amount: booking.providerReceives,
          providerName,
          status: "funds_released",
          escrowReleased: true,
        });

        logger.log(
          `Auto-completed booking ${booking._id} and notified both parties`,
        );
      } catch (error) {
        logger.error(
          `Error auto-completing booking ${booking._id}:`,
          error.message,
        );
      }
    }
  } catch (error) {
    logger.error("Error in auto-complete bookings cron:", error.message);
  }
};

module.exports = createAutoCompleteBookingsJob;
