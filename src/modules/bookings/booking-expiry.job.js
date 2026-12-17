const cron = require("node-cron");
const Booking = require("./Bookings.model");
const { BOOKING_ACCEPTANCE_WINDOW_MS } = require("./booking-expiry.config");
const { notifyBookingExpiry } = require("./booking-expiry.notification");
const notificationService = require("../../services/notification.service");
const { getScheduledStartAt } = require("./booking-scheduling.service");

const START_JOB_OVERDUE_GRACE_MS = 15 * 60 * 1000;

const expireBookings = async (filter, status, now) => {
  const expiredBookings = [];

  while (true) {
    const booking = await Booking.findOneAndUpdate(
      filter,
      { $set: { status, expiredAt: now } },
      { new: true },
    );

    if (!booking) break;
    expiredBookings.push(booking);
  }

  return expiredBookings;
};

const expireOverdueBookings = async (now = new Date()) => {
  const acceptanceDeadline = new Date(
    now.getTime() - BOOKING_ACCEPTANCE_WINDOW_MS,
  );

  const [acceptanceBookings, paymentBookings] = await Promise.all([
    expireBookings(
      {
        status: { $in: ["pending_providers", "awaiting_provider_acceptance"] },
        createdAt: { $lte: acceptanceDeadline },
      },
      "booking_expired",
      now,
    ),
    expireBookings(
      {
        status: {
          $in: ["provider_selected", "provider_accepted", "payment_pending"],
        },
        $or: [
          { paymentDeadlineAt: { $lte: now } },
          {
            paymentDeadlineAt: { $exists: false },
            selectedAt: { $lte: acceptanceDeadline },
          },
          {
            paymentDeadlineAt: { $exists: false },
            acceptedAt: { $lte: acceptanceDeadline },
          },
        ],
      },
      "expired",
      now,
    ),
  ]);

  await Promise.all([
    ...acceptanceBookings.map(notifyBookingExpiry),
    ...paymentBookings.map(notifyBookingExpiry),
  ]);

  return {
    acceptanceExpired: acceptanceBookings.length,
    paymentExpired: paymentBookings.length,
  };
};

const processScheduledBookings = async (now = new Date()) => {
  const bookings = await Booking.find({
    scheduleType: "scheduled",
    status: { $in: ["paid_escrow_scheduled", "paid_escrow"] },
    $or: [{ providerId: { $ne: null } }, { businessId: { $ne: null } }],
  })
    .select(
      "scheduleType scheduleDate scheduledTime startDate endDate userId providerId businessId assignedStaff serviceType subCategory serviceDetails.serviceName scheduledReminder10SentAt scheduledReminder5SentAt",
    )
    .lean();

  let activated = 0;
  let remindersSent = 0;

  for (const booking of bookings) {
    const scheduledStart = getScheduledStartAt(booking);
    if (!scheduledStart) continue;

    if (scheduledStart <= now) {
      const updated = await Booking.findOneAndUpdate(
        { _id: booking._id, status: booking.status },
        { $set: { status: "start_job_pending" } },
        { new: true },
      );
      if (updated) {
        activated += 1;
        const serviceName =
          booking.subCategory ||
          booking.serviceDetails?.serviceName ||
          booking.serviceType ||
          "service";
        const notificationTasks = [
          notificationService.notifyUser(booking.userId, {
            type: "booking_status_updated",
            title: "Scheduled booking start time",
            message: `Your ${serviceName} booking is due to start now.`,
            bookingId: booking._id,
            scheduledStartAt: scheduledStart,
          }),
        ];

        if (booking.businessId) {
          notificationTasks.push(
            notificationService.notifyBusiness(booking.businessId, {
              type: "booking_status_updated",
              title: "Scheduled booking start time",
              message: `The ${serviceName} booking is due to start now.`,
              bookingId: booking._id,
              scheduledStartAt: scheduledStart,
            }),
          );
          for (const assignment of booking.assignedStaff || []) {
            if (!assignment.provider) continue;
            notificationTasks.push(
              notificationService.notifyProvider(assignment.provider, {
                type: "booking_status_updated",
                title: "Scheduled booking start time",
                message: `Your assigned ${serviceName} booking is due to start now.`,
                bookingId: booking._id,
                businessId: booking.businessId,
                scheduledStartAt: scheduledStart,
              }),
            );
          }
        } else if (booking.providerId) {
          notificationTasks.push(
            notificationService.notifyProvider(booking.providerId, {
              type: "booking_status_updated",
              title: "Scheduled booking start time",
              message: `Your ${serviceName} booking is due to start now.`,
              bookingId: booking._id,
              scheduledStartAt: scheduledStart,
            }),
          );
        }

        const notificationResults = await Promise.allSettled(notificationTasks);
        notificationResults.forEach((result) => {
          if (result.status === "rejected") {
            console.error(
              `Scheduled start notification failed for booking ${booking._id}:`,
              result.reason,
            );
          }
        });
      }
      continue;
    }

    const minutesUntilStart =
      (scheduledStart.getTime() - now.getTime()) / 60000;
    const reminders = [
      {
        minutes: 10,
        field: "scheduledReminder10SentAt",
        windowStart: 5,
      },
      {
        minutes: 5,
        field: "scheduledReminder5SentAt",
        windowStart: 0,
      },
    ];

    for (const reminder of reminders) {
      if (
        minutesUntilStart > reminder.minutes ||
        minutesUntilStart <= reminder.windowStart ||
        booking[reminder.field]
      ) {
        continue;
      }

      const claimed = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: { $in: ["paid_escrow_scheduled", "paid_escrow"] },
          [reminder.field]: null,
        },
        { $set: { [reminder.field]: now } },
        { new: true },
      );
      if (!claimed) continue;

      try {
        const serviceName =
          booking.subCategory ||
          booking.serviceDetails?.serviceName ||
          booking.serviceType ||
          "service";
        const notificationTasks = [];

        notificationTasks.push(
          notificationService.notifyUser(booking.userId, {
            type: "booking_status_updated",
            title: `Scheduled booking in ${reminder.minutes} minutes`,
            message: `Your ${serviceName} service booking is scheduled to start in about ${reminder.minutes} minutes.`,
            bookingId: booking._id,
            scheduledStartAt: scheduledStart,
          }),
        );

        if (booking.businessId) {
          notificationTasks.push(
            notificationService.notifyBusiness(booking.businessId, {
              type: "booking_status_updated",
              title: `Business booking in ${reminder.minutes} minutes`,
              message: `Your ${serviceName} business booking is scheduled to start in about ${reminder.minutes} minutes.`,
              bookingId: booking._id,
              scheduledStartAt: scheduledStart,
            }),
          );

          const assignedProviderIds = [
            ...new Set(
              (booking.assignedStaff || [])
                .map((assignment) => assignment.provider)
                .filter(Boolean)
                .map(String),
            ),
          ];
          for (const providerId of assignedProviderIds) {
            notificationTasks.push(
              notificationService.notifyProvider(providerId, {
                type: "booking_status_updated",
                title: `Assigned booking in ${reminder.minutes} minutes`,
                message: `Your assigned ${serviceName} booking is scheduled to start in about ${reminder.minutes} minutes.`,
                bookingId: booking._id,
                businessId: booking.businessId,
                scheduledStartAt: scheduledStart,
              }),
            );
          }
        } else if (booking.providerId) {
          notificationTasks.push(
            notificationService.notifyProvider(booking.providerId, {
              type: "booking_status_updated",
              title: `Scheduled booking in ${reminder.minutes} minutes`,
              message: `Your ${serviceName} service booking is scheduled to start in about ${reminder.minutes} minutes.`,
              bookingId: booking._id,
              scheduledStartAt: scheduledStart,
            }),
          );
        }

        await Promise.all(notificationTasks);
        remindersSent += 1;
      } catch (error) {
        console.error(
          `Scheduled reminder failed for booking ${booking._id}:`,
          error.message,
        );
      }
    }
  }

  const overdueBookings = await Booking.find({
    scheduleType: "scheduled",
    status: "start_job_pending",
    startJobOverdueNotifiedAt: null,
    $or: [{ providerId: { $ne: null } }, { businessId: { $ne: null } }],
  })
    .select(
      "scheduleType scheduleDate scheduledTime startDate userId providerId businessId assignedStaff serviceType subCategory serviceDetails.serviceName",
    )
    .lean();

  let overdueEscalations = 0;
  for (const booking of overdueBookings) {
    const scheduledStart = getScheduledStartAt(booking);
    if (
      booking.status !== "start_job_pending" ||
      !scheduledStart ||
      now.getTime() - scheduledStart.getTime() < START_JOB_OVERDUE_GRACE_MS
    ) {
      continue;
    }

    const claimed = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: "start_job_pending",
        startJobOverdueNotifiedAt: null,
      },
      { $set: { startJobOverdueNotifiedAt: now } },
      { new: true },
    );
    if (!claimed) continue;

    overdueEscalations += 1;
    const serviceName =
      booking.subCategory ||
      booking.serviceDetails?.serviceName ||
      booking.serviceType ||
      "service";
    const notificationTasks = [
      notificationService.notifyUser(booking.userId, {
        type: "booking_status_updated",
        title: "Scheduled booking is delayed",
        message: `Your ${serviceName} provider has not started the booking 15 minutes after the scheduled time.`,
        bookingId: booking._id,
        scheduledStartAt: scheduledStart,
      }),
    ];

    if (booking.businessId) {
      notificationTasks.push(
        notificationService.notifyBusiness(booking.businessId, {
          type: "booking_status_updated",
          title: "Scheduled booking is overdue",
          message: `The ${serviceName} booking is 15 minutes past its scheduled start time and has not been started.`,
          bookingId: booking._id,
          scheduledStartAt: scheduledStart,
        }),
      );
      for (const assignment of booking.assignedStaff || []) {
        if (!assignment.provider) continue;
        notificationTasks.push(
          notificationService.notifyProvider(assignment.provider, {
            type: "booking_status_updated",
            title: "Scheduled booking is overdue",
            message: `Your assigned ${serviceName} booking is 15 minutes past its scheduled start time. Start the job or resolve the booking.`,
            bookingId: booking._id,
            businessId: booking.businessId,
            scheduledStartAt: scheduledStart,
          }),
        );
      }
    } else if (booking.providerId) {
      notificationTasks.push(
        notificationService.notifyProvider(booking.providerId, {
          type: "booking_status_updated",
          title: "Scheduled booking is overdue",
          message: `Your ${serviceName} booking is 15 minutes past its scheduled start time. Start the job or resolve the booking.`,
          bookingId: booking._id,
          scheduledStartAt: scheduledStart,
        }),
      );
    }

    const notificationResults = await Promise.allSettled(notificationTasks);
    notificationResults.forEach((result) => {
      if (result.status === "rejected") {
        console.error(
          `Overdue start notification failed for booking ${booking._id}:`,
          result.reason,
        );
      }
    });
  }

  return { activated, remindersSent, overdueEscalations };
};

const runBookingExpiryJob = async () => {
  try {
    const [expiryResult, scheduledResult] = await Promise.all([
      expireOverdueBookings(),
      processScheduledBookings(),
    ]);
    if (
      expiryResult.acceptanceExpired ||
      expiryResult.paymentExpired ||
      scheduledResult.activated ||
      scheduledResult.remindersSent ||
      scheduledResult.overdueEscalations
    ) {
      console.log(
        `Booking job: ${expiryResult.acceptanceExpired} acceptance expired, ${expiryResult.paymentExpired} payment expired, ${scheduledResult.activated} scheduled starts pending, ${scheduledResult.remindersSent} reminders sent, ${scheduledResult.overdueEscalations} overdue start escalations sent.`,
      );
    }
  } catch (error) {
    console.error("Booking expiry job failed:", error);
  }
};

const startBookingExpiryJob = () => {
  void runBookingExpiryJob();
  return cron.schedule("* * * * *", runBookingExpiryJob);
};

module.exports = {
  expireOverdueBookings,
  processScheduledBookings,
  startBookingExpiryJob,
};
