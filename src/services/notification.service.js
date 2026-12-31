const admin = require("firebase-admin");
const Buyer = require("../../models/ServiceUser");
const Provider = require("../../models/ServiceProvider");
const Business = require("../modules/business/business.model");
const Notification = require("../modules/notifications/notification.model");

class NotificationService {
  constructor() {
    this.io = null;
    this.firebaseInitialized = false;

    if (!admin.apps.length) {
      if (!process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
        console.error(
          "❌ FIREBASE_SERVICE_ACCOUNT_KEY environment variable is not set",
        );
        console.error(
          "⚠️ Push notifications will not work until Firebase credentials are configured",
        );
      } else {
        try {
          const serviceAccount = JSON.parse(
            Buffer.from(
              process.env.FIREBASE_SERVICE_ACCOUNT_KEY,
              "base64",
            ).toString("utf8"),
          );
          admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
          });
          this.firebaseInitialized = true;
          console.log("✅ Firebase Admin initialized");
        } catch (error) {
          console.error("❌ Firebase initialization error:", error.message);
          console.error(
            "⚠️ Make sure FIREBASE_SERVICE_ACCOUNT_KEY is a valid base64-encoded JSON string",
          );
        }
      }
    } else {
      this.firebaseInitialized = true;
    }
  }

  getDefaultPreferences() {
    return {
      bookings: {
        push: true,
        email: true,
        // Empty means every notification type in this category is enabled.
        types: [],
      },
      jobCompleted: {
        push: true,
        email: true,
        types: [],
      },
      chatMessages: {
        push: true,
        email: false,
        types: [],
      },
      walletPayments: {
        push: true,
        email: true,
        types: [],
      },
      promotions: {
        push: true,
        email: false,
        types: [],
      },
    };
  }

  isLegacyDefaultTypes(category, types) {
    const legacyDefaults = {
      bookings: [
        ["new_booking_request", "provider_accepted", "booking_selected", "booking_cancelled", "booking_status_updated", "booking_taken", "counter_offer", "booking_completed_awaiting_acceptance"],
        ["new_booking_request", "provider_accepted", "booking_selected", "booking_cancelled", "booking_status_updated", "booking_assigned", "booking_taken", "counter_offer", "booking_completed_awaiting_acceptance"],
        ["new_booking_request", "provider_accepted", "booking_selected", "booking_cancelled", "booking_status_updated", "booking_assigned", "booking_taken", "counter_offer", "booking_cancellation_requested", "booking_cancellation_rejected", "booking_cancellation_approved", "booking_disputed", "booking_completed_awaiting_acceptance", "booking_auto_completed", "booking_expired"],
      ],
      jobCompleted: [["job_started", "booking_completed", "job_completed_confirmed"]],
      chatMessages: [["new_message", "message_received"]],
      walletPayments: [["wallet_funded", "wallet_payment", "payment_received", "payment_sent"]],
      promotions: [["test"]],
    };
    const incoming = [...types].sort();
    return (legacyDefaults[category] || []).some(
      (legacy) => legacy.length === incoming.length && [...legacy].sort().every((type, index) => type === incoming[index]),
    );
  }

  getTypeCategory(type) {
    const map = {
      new_booking_request: "bookings",
      provider_accepted: "bookings",
      booking_selected: "bookings",
      booking_cancelled: "bookings",
      booking_status_updated: "bookings",
      booking_assigned: "bookings",
      booking_taken: "bookings",
      booking_completed_awaiting_acceptance: "bookings",
      booking_cancellation_requested: "bookings",
      booking_cancellation_rejected: "bookings",
      booking_cancellation_approved: "bookings",
      booking_expired: "bookings",
      expired: "bookings",
      counter_offer: "bookings",
      booking_disputed: "bookings",
      booking_auto_completed: "bookings",
      job_started: "jobCompleted",
      booking_completed: "jobCompleted",
      job_completed_confirmed: "jobCompleted",
      new_message: "chatMessages",
      message_received: "chatMessages",
      wallet_funded: "walletPayments",
      wallet_payment: "walletPayments",
      payment_received: "walletPayments",
      payment_sent: "walletPayments",
      test: "promotions",
      campaign_bonus_credited: "promotions",
      campaign_bonus_reminder: "promotions",
      campaign_bonus_expired: "promotions",
      // Fleet/driver-invitation events don't have a dedicated preference
      // category yet, so they ride on "bookings" (closest existing fit).
      driver_invitation_received: "bookings",
      driver_invitation_accepted: "bookings",
      driver_invitation_rejected: "bookings",
      product_order_received: "bookings",
      product_order_paid: "bookings",
      product_order_updated: "bookings",
      product_order_delivered: "bookings"
        };
    return map[type] || "bookings";
  }

  mergeNotificationPreferences(preferences) {
    const defaults = this.getDefaultPreferences();
    const merged = {};

    for (const key of Object.keys(defaults)) {
      const base = defaults[key];
      const incoming = preferences?.[key] || {};
      const incomingTypes = Array.isArray(incoming.types) ? incoming.types : [];
      const push = typeof incoming.push === "boolean" ? incoming.push : base.push;
      const email =
        typeof incoming.email === "boolean" ? incoming.email : base.email;
      const types =
        key === "bookings" && (push || email)
          ? []
          : this.isLegacyDefaultTypes(key, incomingTypes)
            ? []
            : Array.isArray(incoming.types)
              ? incomingTypes
              : base.types;

      merged[key] = {
        push,
        email,
        types,
      };
    }

    return merged;
  }

  async getPreferences(recipientId, recipientModel) {
    if (recipientModel === "Buyer") {
      const user = await Buyer.findById(recipientId).select(
        "notificationPreferences",
      );
      return this.mergeNotificationPreferences(user?.notificationPreferences);
    }
    if (recipientModel === "Business") {
      const business = await Business.findById(recipientId).select(
        "notificationPreferences",
      );
      return this.mergeNotificationPreferences(
        business?.notificationPreferences,
      );
    }
    const provider = await Provider.findById(recipientId).select(
      "notificationPreferences",
    );
    return this.mergeNotificationPreferences(provider?.notificationPreferences);
  }

  shouldNotify(preferences, type) {
    const category = this.getTypeCategory(type);
    const categoryPrefs = preferences?.[category] || {};
    const types = Array.isArray(categoryPrefs.types) ? categoryPrefs.types : [];
    const enabledByType = types.length === 0 || types.includes(type);
    const pushEnabled = Boolean(categoryPrefs.push) && enabledByType;
    const emailEnabled = Boolean(categoryPrefs.email) && enabledByType;
    const allowInApp = pushEnabled || emailEnabled;
    return { allowInApp, allowPush: pushEnabled, allowEmail: emailEnabled };
  }

  resolveNotificationMessage(data) {
    return data?.message || data?.body || "";
  }

  setSocketIO(io) {
    this.io = io;
  }

  // Socket rooms are `${jwtRole}:${id}` (see src/index.js). Business owners
  // authenticate with role "businessOwner", not the model name "Business".
  getRecipientRoom(recipientModel, recipientId) {
    const roleByModel = { Business: "businessOwner" };
    const role = roleByModel[recipientModel] || recipientModel.toLowerCase();
    return `${role}:${recipientId}`;
  }

  logNotificationError(operation, recipientId, recipientModel, error) {
    console.error(
      `[NotificationService] ${operation} failed for ${recipientModel}:${recipientId}`,
      error,
    );
  }

  async notifyUser(userId, data) {
    try {
      const preferences = await this.getPreferences(userId, "Buyer");
      const decision = this.shouldNotify(preferences, data.type);
      if (!decision.allowInApp && !decision.allowPush) {
        console.warn(
          `[NotificationService] Skipping notifyUser for Buyer:${userId} due to notification preferences`,
          {
            type: data.type,
            category: this.getTypeCategory(data.type),
            preferences,
          },
        );
        return null;
      }

      const notification = decision.allowInApp
        ? await this.createNotification(userId, "Buyer", data)
        : null;

      const room = `buyer:${userId}`;

      if (this.io && notification) {
        this.io.to(room).emit("new_notification", notification);
      }

      if (decision.allowPush) {
        try {
          await this.sendPushNotification(userId, "Buyer", data);
        } catch (error) {
          this.logNotificationError("notifyUser:push", userId, "Buyer", error);
        }
      }

      return notification;
    } catch (error) {
      this.logNotificationError("notifyUser", userId, "Buyer", error);
      throw error;
    }
  }

  async notifyProvider(providerId, data) {
    try {
      const preferences = await this.getPreferences(providerId, "Provider");
      const decision = this.shouldNotify(preferences, data.type);
      if (!decision.allowInApp && !decision.allowPush) {
        console.warn(
          `[NotificationService] Skipping notifyProvider for Provider:${providerId} due to notification preferences`,
          {
            type: data.type,
            category: this.getTypeCategory(data.type),
            preferences,
          },
        );
        return null;
      }

      const notification = decision.allowInApp
        ? await this.createNotification(providerId, "Provider", data)
        : null;

      const room = `provider:${providerId}`;

      if (this.io && notification) {
        this.io.to(room).emit("new_notification", notification);
      }

      if (decision.allowPush) {
        try {
          await this.sendPushNotification(providerId, "Provider", data);
        } catch (error) {
          this.logNotificationError(
            "notifyProvider:push",
            providerId,
            "Provider",
            error,
          );
        }
      }

      return notification;
    } catch (error) {
      this.logNotificationError(
        "notifyProvider",
        providerId,
        "Provider",
        error,
      );
      throw error;
    }
  }

  async notifyBusiness(businessId, data) {
    try {
      const preferences = await this.getPreferences(businessId, "Business");
      const decision = this.shouldNotify(preferences, data.type);
      if (!decision.allowInApp && !decision.allowPush) {
        console.warn(
          `[NotificationService] Skipping notifyBusiness for Business:${businessId} due to notification preferences`,
          {
            type: data.type,
            category: this.getTypeCategory(data.type),
            preferences,
          },
        );
        return null;
      }

      const notification = decision.allowInApp
        ? await this.createNotification(businessId, "Business", data)
        : null;

      const room = this.getRecipientRoom("Business", businessId);
      if (this.io && notification) {
        this.io.to(room).emit("new_notification", notification);
      }

      if (decision.allowPush) {
        await this.sendPushNotification(businessId, "Business", data).catch(
          (error) => {
            this.logNotificationError(
              "notifyBusiness:push",
              businessId,
              "Business",
              error,
            );
          },
        );
      }

      return notification;
    } catch (error) {
      this.logNotificationError(
        "notifyBusiness",
        businessId,
        "Business",
        error,
      );
      throw error;
    }
  }

  async sendNotification(userId, userModel, data) {
    try {
      const preferences = await this.getPreferences(userId, userModel);
      const decision = this.shouldNotify(preferences, data.type);
      if (!decision.allowInApp && !decision.allowPush) {
        console.warn(
          `[NotificationService] Skipping sendNotification for ${userModel}:${userId} due to notification preferences`,
          {
            type: data.type,
            category: this.getTypeCategory(data.type),
            preferences,
          },
        );
        return null;
      }

      const notification = decision.allowInApp
        ? await this.createNotification(userId, userModel, data)
        : null;

      const room = this.getRecipientRoom(userModel, userId);

      if (this.io && notification) {
        this.io.to(room).emit("new_notification", notification);
        console.log(`📢 Real-time notification sent to room: ${room}`);
      }

      if (decision.allowPush) {
        try {
          await this.sendPushNotification(userId, userModel, data);
        } catch (error) {
          this.logNotificationError(
            "sendNotification:push",
            userId,
            userModel,
            error,
          );
        }
      }

      return notification;
    } catch (error) {
      this.logNotificationError("sendNotification", userId, userModel, error);
      throw error;
    }
  }

  async notifyBookingTaken(bookingId, acceptedProviderId) {
    try {
      const Booking = require("../modules/bookings/Bookings.model.js");
      const booking = await Booking.findById(bookingId);

      if (!booking || !booking.notifiedProviders) return;

      const otherProviders = booking.notifiedProviders.filter(
        (id) => id.toString() !== acceptedProviderId.toString(),
      );

      const notifications = otherProviders.map((providerId) =>
        this.notifyProvider(providerId, {
          type: "booking_taken",
          bookingId,
          message: "This booking has been accepted by another provider",
        }),
      );

      await Promise.all(notifications);
    } catch (error) {
      console.error("Notify booking taken error:", error.message);
    }
  }

  async createNotification(recipientId, recipientModel, data) {
    try {
      const notification = await Notification.create({
        recipient: recipientId,
        recipientModel,
        type: data.type,
        title: data.title || this.getDefaultTitle(data.type),
        message: this.resolveNotificationMessage(data),
        data: {
          bookingId: data.bookingId,
          ...data,
        },
        isRead: false,
      });

      return notification;
    } catch (error) {
      this.logNotificationError(
        "createNotification",
        recipientId,
        recipientModel,
        error,
      );
      throw error;
    }
  }

  async sendPushNotification(recipientId, recipientModel, data) {
    try {
      if (!this.firebaseInitialized) {
        console.warn(
          `⚠️ Firebase not initialized. Push notification skipped for ${recipientModel}:${recipientId}`,
        );
        return;
      }

      let fcmToken;

      if (recipientModel === "Buyer") {
        const user = await Buyer.findById(recipientId).select("fcmToken");
        fcmToken = user?.fcmToken;
      } else if (recipientModel === "Business") {
        const business =
          await Business.findById(recipientId).select("fcmToken");
        fcmToken = business?.fcmToken;
      } else {
        const provider =
          await Provider.findById(recipientId).select("fcmToken");
        fcmToken = provider?.fcmToken;
      }

      if (!fcmToken) {
        console.log(`No FCM token for ${recipientModel}:${recipientId}`);
        return;
      }

      const message = {
        token: fcmToken,
        notification: {
          title: data.title || this.getDefaultTitle(data.type),
          body: this.resolveNotificationMessage(data),
        },
        data: {
          type: data.type,
          bookingId: data.bookingId?.toString() || "",
          campaignId: data.campaignId?.toString() || "",
          creditId: data.creditId?.toString() || "",
          amount: data.amount == null ? "" : String(data.amount),
          expiresAt: data.expiresAt
            ? new Date(data.expiresAt).toISOString()
            : "",
          click_action: "FLUTTER_NOTIFICATION_CLICK",
        },
        android: {
          priority: "high",
          notification: {
            sound:
              data.type === "new_booking_request" ? "booking_alert" : "default",
            channelId:
              data.type === "new_booking_request" ? "booking_alerts" : "bookings",
          },
        },
        apns: {
          payload: {
            aps: {
              sound:
                data.type === "new_booking_request"
                  ? "booking_alert.wav"
                  : "default",
              badge: 1,
            },
          },
        },
      };

      await admin.messaging().send(message);
      console.log(
        `✅ Push notification sent to ${recipientModel}:${recipientId}`,
      );
    } catch (error) {
      this.logNotificationError(
        "sendPushNotification",
        recipientId,
        recipientModel,
        error,
      );

      if (
        error.code === "messaging/invalid-registration-token" ||
        error.code === "messaging/registration-token-not-registered"
      ) {
        await this.removeInvalidFCMToken(recipientId, recipientModel);
      }

      throw error;
    }
  }

  async sendIncomingCallPush(recipientId, recipientModel, data) {
    try {
      if (!this.firebaseInitialized) return;
      const Model =
        recipientModel === "Buyer"
          ? Buyer
          : recipientModel === "Business"
            ? Business
            : Provider;
      const recipient = await Model.findById(recipientId).select("fcmToken");
      if (!recipient?.fcmToken) return;
      await admin.messaging().send({
        token: recipient.fcmToken,
        data: Object.fromEntries(
          Object.entries(data).map(([key, value]) => [key, String(value ?? "")]),
        ),
        android: { priority: "high" },
        apns: { headers: { "apns-priority": "10" }, payload: { aps: { "content-available": 1 } } },
      });
    } catch (error) {
      this.logNotificationError("sendIncomingCallPush", recipientId, recipientModel, error);
      if (error.code === "messaging/invalid-registration-token" || error.code === "messaging/registration-token-not-registered") {
        await this.removeInvalidFCMToken(recipientId, recipientModel);
      }
    }
  }

  async removeInvalidFCMToken(recipientId, recipientModel) {
    try {
      if (recipientModel === "Buyer") {
        await Buyer.findByIdAndUpdate(recipientId, { $unset: { fcmToken: 1 } });
      } else if (recipientModel === "Business") {
        await Business.findByIdAndUpdate(recipientId, {
          $unset: { fcmToken: 1 },
        });
      } else {
        await Provider.findByIdAndUpdate(recipientId, {
          $unset: { fcmToken: 1 },
        });
      }
    } catch (error) {
      console.error("Remove FCM token error:", error.message);
    }
  }

  getDefaultTitle(type) {
    const titles = {
      new_booking_request: "🔔 New Booking Request",
      provider_accepted: "✅ Provider Accepted",
      booking_selected: "🎉 You've Been Selected",
      booking_taken: "⚠️ Booking Taken",
      booking_cancelled: "❌ Booking Cancelled",
      payment_received: "💰 Payment Received",
      booking_completed: "✅ Booking Completed",
      booking_disputed: "⚠️ Booking Disputed",
      booking_auto_completed: " ⚠️ Booking Auto completed",
      booking_completed_awaiting_acceptance:
        "⚠️ Booking Completed - Awaiting Your Acceptance",
      driver_invitation_received: "🚚 New Fleet Invitation",
      driver_invitation_accepted: "✅ Driver Accepted Invitation",
      driver_invitation_rejected: "❌ Driver Declined Invitation",
    };

    return titles[type] || "Notification";
  }

  async markAsRead(notificationId, recipientId, recipientModel) {
    if (!notificationId || !recipientId || !recipientModel) {
      throw new Error("Notification and recipient are required");
    }

    const result = await Notification.findOneAndUpdate(
      {
        _id: notificationId,
        recipient: recipientId,
        recipientModel,
      },
      {
        isRead: true,
        readAt: new Date(),
      },
      { new: true },
    );
    return Boolean(result);
  }
}

module.exports = new NotificationService();
