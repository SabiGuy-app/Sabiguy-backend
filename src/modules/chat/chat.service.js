// const Chat = require ('../../models/Chat');

const Chat = require("./chat.model");
const notificationService = require("../../services/notification.service");
const Booking = require("../bookings/Bookings.model.js");
const ProductOrder = require("../products/productOrder.model");

const PRODUCT_ORDER_CHAT_STATUSES = new Set([
  "paid",
  "processing",
  "shipped",
  "ready_for_pickup",
  "delivered",
]);
const bookingChatFilter = (bookingId) => ({
  bookingId,
  $or: [{ contextType: "booking" }, { contextType: { $exists: false } }],
});

const ACTIVE_BOOKING_STATUSES = new Set([
  "paid_escrow",
  "paid_escrow_scheduled",
  "start_job_pending",
  "provider_accepted",
  "accept_selection",
  "in_progress",
  "arrived_at_pickup",
  "enroute_to_dropoff",
  "arrived_at_dropoff",
  "completed",
  "user_accepted_completion",
  "funds_released",
]);

const INACTIVE_BOOKING_STATUSES = new Set(["user_completion"]);

const CHAT_ACCESS_STATUSES = new Set([
  "provider_accepted",
  "confirmed",
  "in_progress",
  "completed",
  "awaiting_provider_acceptance",
  "pending_payment",
  "paid_escrow",
  "paid_escrow_scheduled",
  "start_job_pending",
  "arrived_at_pickup",
  "enroute_to_dropoff",
  "arrived_at_dropoff",
  "completed",
  "user_accepted_completion",
  "funds_released",
]);

const CHAT_SEND_STATUSES = new Set(
  [...CHAT_ACCESS_STATUSES].filter((status) => status !== "funds_released"),
);

class ChatService {
  normalizeBookingStatus(status) {
    if (!status) return "";
    return String(status)
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
  }

  normalizeStatusCategory(category) {
    if (!category) return "all";
    const normalized = String(category).trim().toLowerCase();
    if (
      normalized === "active" ||
      normalized === "inactive" ||
      normalized === "all"
    ) {
      return normalized;
    }
    return "all";
  }

  isChatInStatusCategory(status, category) {
    const normalizedStatus = this.normalizeBookingStatus(status);
    const normalizedCategory = this.normalizeStatusCategory(category);

    if (normalizedCategory === "active") {
      return (
        ACTIVE_BOOKING_STATUSES.has(normalizedStatus) ||
        PRODUCT_ORDER_CHAT_STATUSES.has(normalizedStatus)
      );
    }

    if (normalizedCategory === "inactive") {
      return INACTIVE_BOOKING_STATUSES.has(normalizedStatus);
    }

    return true;
  }

  async canAccessChat(bookingId, userId) {
    try {
      const booking = await Booking.findById(bookingId)
        .populate("userId", "fullName")
        .populate("providerId", "fullName");

      if (!booking) {
        throw new Error("Booking not found");
      }

      const bookingStatus = this.normalizeBookingStatus(booking.status);
      if (!CHAT_ACCESS_STATUSES.has(bookingStatus)) {
        throw new Error(
          `Chat not available for booking status: ${booking.status}`,
        );
      }

      // Check if user is either the customer or the provider
      const isCustomer = booking.userId._id.toString() === userId.toString();
      const isProvider =
        booking.providerId?._id.toString() === userId.toString();

      if (!isCustomer && !isProvider) {
        throw new Error("You are not authorized to access this chat");
      }

      return {
        allowed: true,
        booking,
        isCustomer,
        isProvider,
      };
    } catch (error) {
      console.error("Can access chat error:", error);
      throw error;
    }
  }

  async canAccessProductOrderChat(orderId, userId, userRole) {
    const order = await ProductOrder.findById(orderId);
    if (!order) {
      throw new Error("Product order not found");
    }

    const isBuyer =
      userRole === "buyer" && String(order.buyer) === String(userId);
    const isSeller =
      (order.sellerModel === "Provider" && userRole === "provider") ||
      (order.sellerModel === "Business" && userRole === "businessOwner");
    const isAuthorizedSeller =
      isSeller && String(order.seller) === String(userId);

    if (!isBuyer && !isAuthorizedSeller) {
      throw new Error(
        "You are not authorized to access this product order chat",
      );
    }

    if (!PRODUCT_ORDER_CHAT_STATUSES.has(order.status)) {
      throw new Error(
        `Chat not available for product order status: ${order.status}`,
      );
    }

    return {
      allowed: true,
      order,
      isCustomer: isBuyer,
      isSeller: isAuthorizedSeller,
    };
  }

  async getOrCreateProductOrderChat(orderId, userId, userRole) {
    const { order } = await this.canAccessProductOrderChat(
      orderId,
      userId,
      userRole,
    );
    let chat = await Chat.findOne({
      contextType: "productOrder",
      productOrderId: orderId,
    });

    if (!chat) {
      const populatedOrder = await ProductOrder.findById(orderId)
        .populate("buyer", "fullName profilePicture email")
        .populate("seller", "fullName BusinessName profilePicture email");
      const sellerModel =
        populatedOrder.sellerModel === "Business" ? "Business" : "Provider";
      const seller = populatedOrder.seller;
      const sellerName =
        seller.fullName || seller.BusinessName || seller.email || "Seller";
      const buyer = populatedOrder.buyer;

      try {
        chat = await Chat.create({
          // Keep the legacy required unique key populated for existing chat indexes.
          bookingId: order._id,
          contextType: "productOrder",
          productOrderId: order._id,
          participants: [
            {
              userId: buyer._id,
              userModel: "Buyer",
              name: buyer.fullName,
              avatar: buyer.profilePicture,
            },
            {
              userId: seller._id,
              userModel: sellerModel,
              name: sellerName,
              avatar: seller.profilePicture,
            },
          ],
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        chat = await Chat.findOne({
          contextType: "productOrder",
          productOrderId: orderId,
        });
        if (!chat) throw error;
      }
    }

    return chat;
  }

  async sendProductOrderMessage(
    orderId,
    senderId,
    senderModel,
    messageData,
  ) {
    if (!["Buyer", "Provider", "Business"].includes(senderModel)) {
      throw new Error("You are not authorized to access this product order chat");
    }
    const userRole =
      senderModel === "Provider"
        ? "provider"
        : senderModel === "Business"
          ? "businessOwner"
          : "buyer";
    await this.canAccessProductOrderChat(orderId, senderId, userRole);
    const chat = await this.getOrCreateProductOrderChat(
      orderId,
      senderId,
      userRole,
    );
    const { message, messageType = "text", attachments = [] } = messageData;

    chat.messages.push({
      senderId,
      senderModel,
      message,
      messageType,
      attachments,
      readBy: [{ userId: senderId, readAt: new Date() }],
    });
    chat.lastMessage = { text: message, senderId, timestamp: new Date() };
    await chat.save();

    const savedMessage = chat.messages[chat.messages.length - 1];
    const receiver = chat.participants.find(
      (participant) => String(participant.userId) !== String(senderId),
    );
    const sender = chat.participants.find(
      (participant) => String(participant.userId) === String(senderId),
    );
    if (receiver) {
      await notificationService.sendNotification(
        receiver.userId,
        receiver.userModel,
        {
          type: "new_message",
          title: "💬 New Message",
          message: `${sender?.name || "User"}: ${message.substring(0, 50)}${message.length > 50 ? "..." : ""}`,
          productOrderId: orderId,
          chatId: chat._id,
          data: {
            messageId: savedMessage._id,
            senderId,
            senderName: sender?.name,
            productOrderId: orderId,
          },
        },
      );
    }

    return { chat, message: savedMessage };
  }

  async getProductOrderMessages(orderId, userId, userRole, options = {}) {
    const { order } = await this.canAccessProductOrderChat(
      orderId,
      userId,
      userRole,
    );
    const { page = 1, limit = 50 } = options;
    const chat = await Chat.findOne({
      contextType: "productOrder",
      productOrderId: orderId,
    });
    if (!chat) {
      return {
        messages: [],
        pagination: { page, limit, total: 0, pages: 0 },
        participants: [],
        productOrderId: orderId,
        orderStatus: order.status,
        chatAvailable: false,
      };
    }

    const totalMessages = chat.messages.length;
    const skip = (page - 1) * limit;
    return {
      messages: chat.messages
        .slice(Math.max(0, totalMessages - skip - limit), totalMessages - skip)
        .reverse(),
      pagination: {
        page,
        limit,
        total: totalMessages,
        pages: Math.ceil(totalMessages / limit),
      },
      participants: chat.participants,
      productOrderId: order._id,
      orderStatus: order.status,
      chatAvailable: true,
    };
  }

  async markProductOrderMessagesAsRead(orderId, userId, userRole) {
    await this.canAccessProductOrderChat(orderId, userId, userRole);
    const chat = await Chat.findOne({
      contextType: "productOrder",
      productOrderId: orderId,
    });
    if (!chat) {
      throw new Error("Chat not found");
    }

    let updated = false;
    chat.messages.forEach((message) => {
      if (
        !message.readBy.some((read) => String(read.userId) === String(userId))
      ) {
        message.readBy.push({ userId, readAt: new Date() });
        updated = true;
      }
    });
    const participant = chat.participants.find(
      (entry) => String(entry.userId) === String(userId),
    );
    if (participant) {
      participant.lastReadAt = new Date();
      updated = true;
    }
    if (updated) await chat.save();
    return chat;
  }

  async canSendMessage(bookingId, userId) {
    const access = await this.canAccessChat(bookingId, userId);
    const bookingStatus = this.normalizeBookingStatus(access.booking.status);

    if (!CHAT_SEND_STATUSES.has(bookingStatus)) {
      throw new Error(
        `Chat is read-only for booking status: ${access.booking.status}`,
      );
    }

    return access;
  }

  async getOrCreateChat(bookingId, userId = null) {
    try {
      // Get booking details
      const booking = await Booking.findById(bookingId)
        .populate("userId", "fullName profilePicture email")
        .populate("providerId", "fullName profilePicture email");

      if (!booking) {
        throw new Error("Booking not found");
      }

      // Check if chat already exists
      let chat = await Chat.findOne(bookingChatFilter(bookingId));

      if (!chat) {
        // Only create chat if provider has been assigned
        if (!booking.providerId) {
          throw new Error("Chat not available - no provider assigned yet");
        }

        // Create participants array
        const participants = [
          {
            userId: booking.userId._id,
            userModel: "Buyer",
            name: booking.userId.fullName,
            avatar: booking.userId.profilePicture,
          },
          {
            userId: booking.providerId._id,
            userModel: "Provider",
            name: booking.providerId.fullName,
            avatar: booking.providerId.profilePicture,
          },
        ];

        chat = await Chat.create({
          bookingId,
          contextType: "booking",
          participants,
        });

        console.log(`✅ Chat created for booking: ${bookingId}`);
      }

      return chat;
    } catch (error) {
      console.error("Get or create chat error:", error);
      throw error;
    }
  }

  /**
   * Send a message
   */
  async sendMessage(bookingId, senderId, senderModel, messageData) {
    try {
      const { message, messageType = "text", attachments = [] } = messageData;

      // Check if the user can participate and this booking still accepts messages.
      await this.canSendMessage(bookingId, senderId);

      // Get or create chat
      const chat = await this.getOrCreateChat(bookingId, senderId);

      // Create new message
      const newMessage = {
        senderId,
        senderModel,
        message,
        messageType,
        attachments,
        readBy: [{ userId: senderId, readAt: new Date() }],
      };

      chat.messages.push(newMessage);
      chat.lastMessage = {
        text: message,
        senderId,
        timestamp: new Date(),
      };

      await chat.save();

      const savedMessage = chat.messages[chat.messages.length - 1];

      // Get receiver info
      const receiver = chat.participants.find(
        (p) => p.userId.toString() !== senderId.toString(),
      );

      const sender = chat.participants.find(
        (p) => p.userId.toString() === senderId.toString(),
      );

      // Send notification to receiver
      if (receiver) {
        await notificationService.sendNotification(
          receiver.userId,
          receiver.userModel,
          {
            type: "new_message",
            title: "💬 New Message",
            message: `${sender?.name}: ${message.substring(0, 50)}${message.length > 50 ? "..." : ""}`,
            bookingId,
            chatId: chat._id,
            data: {
              messageId: savedMessage._id,
              senderId,
              senderName: sender?.name,
            },
          },
        );
      }

      return {
        chat,
        message: savedMessage,
      };
    } catch (error) {
      console.error("Send message error:", error);
      throw error;
    }
  }

  /**
   * Get chat messages with access validation
   */
  async getMessages(bookingId, userId, options = {}) {
    try {
      const { page = 1, limit = 50, status } = options;

      // Check access
      const access = await this.canAccessChat(bookingId, userId);
      const requestedStatus = this.normalizeBookingStatus(status);
      const bookingStatus = this.normalizeBookingStatus(access.booking.status);

      if (requestedStatus && requestedStatus !== bookingStatus) {
        return {
          messages: [],
          pagination: { page, limit, total: 0, pages: 0 },
          participants: [],
          bookingId: access.booking._id,
          bookingStatus: access.booking.status,
          chatAvailable: false,
          statusFilter: status,
          statusMatched: false,
        };
      }

      const chat = await Chat.findOne(bookingChatFilter(bookingId));

      if (!chat) {
        // Return empty chat if it doesn't exist yet
        return {
          messages: [],
          pagination: { page, limit, total: 0, pages: 0 },
          participants: [],
          bookingId,
          bookingStatus: access.booking.status,
          chatAvailable: false,
        };
      }

      // Get paginated messages
      const totalMessages = chat.messages.length;
      const skip = (page - 1) * limit;
      const messages = chat.messages
        .slice(Math.max(0, totalMessages - skip - limit), totalMessages - skip)
        .reverse();

      return {
        messages,
        pagination: {
          page,
          limit,
          total: totalMessages,
          pages: Math.ceil(totalMessages / limit),
        },
        participants: chat.participants,
        bookingId: chat.bookingId,
        bookingStatus: access.booking.status,
        chatAvailable: true,
      };
    } catch (error) {
      console.error("Get messages error:", error);
      throw error;
    }
  }

  /**
   * Mark messages as read
   */
  async markAsRead(bookingId, userId) {
    try {
      await this.canAccessChat(bookingId, userId);

      const chat = await Chat.findOne(bookingChatFilter(bookingId));

      if (!chat) {
        throw new Error("Chat not found");
      }

      let updated = false;

      chat.messages.forEach((msg) => {
        const alreadyRead = msg.readBy.some(
          (r) => r.userId.toString() === userId.toString(),
        );

        if (!alreadyRead) {
          msg.readBy.push({ userId, readAt: new Date() });
          updated = true;
        }
      });

      // Update last read timestamp for participant
      const participant = chat.participants.find(
        (p) => p.userId.toString() === userId.toString(),
      );

      if (participant) {
        participant.lastReadAt = new Date();
      }

      if (updated) {
        await chat.save();
      }

      return chat;
    } catch (error) {
      console.error("Mark as read error:", error);
      throw error;
    }
  }
  async getUserChats(userId, userModel, options = {}) {
    try {
      const statusCategory = this.normalizeStatusCategory(
        options.statusCategory,
      );
      const chats = await Chat.find({
        "participants.userId": userId,
        status: "active",
      })
        .populate({
          path: "participants.userId",
          select: "fullName profilePicture email avatar", // ✅ Add the fields you need
        })
        .sort({ "lastMessage.timestamp": -1 })
        .lean();
      const bookingIds = chats
        .filter((chat) => chat.contextType !== "productOrder")
        .map((chat) => chat.bookingId);
      const bookings = bookingIds.length
        ? await Booking.find({ _id: { $in: bookingIds } })
            .select("serviceType status subCategory")
            .lean()
        : [];
      const bookingById = new Map(
        bookings.map((booking) => [String(booking._id), booking]),
      );
      chats.forEach((chat) => {
        if (chat.contextType !== "productOrder") {
          chat.bookingId =
            bookingById.get(String(chat.bookingId)) || null;
        }
      });
      const productOrderIds = chats
        .filter((chat) => chat.contextType === "productOrder" && chat.productOrderId)
        .map((chat) => chat.productOrderId);
      const productOrders = productOrderIds.length
        ? await ProductOrder.find({ _id: { $in: productOrderIds } })
            .populate("seller", "fullName BusinessName profilePicture email")
            .select("orderNumber status items fulfillmentType seller sellerModel")
            .lean()
        : [];
      const productOrderById = new Map(
        productOrders.map((order) => [String(order._id), order]),
      );

      // Add unread count for each chat
      const chatsWithUnread = chats
        .filter((chat) => {
          const contextStatus =
            chat.contextType === "productOrder"
              ? productOrderById.get(String(chat.productOrderId))?.status
              : chat.bookingId?.status;
          if (
            chat.contextType === "productOrder" &&
            !PRODUCT_ORDER_CHAT_STATUSES.has(
              this.normalizeBookingStatus(contextStatus),
            )
          ) {
            return false;
          }
          return this.isChatInStatusCategory(contextStatus, statusCategory);
        })
        .map((chat) => {
          const unreadCount = chat.messages.filter((msg) => {
            const isRead = msg.readBy.some(
              (r) => r.userId.toString() === userId.toString(),
            );
            return !isRead && msg.senderId.toString() !== userId.toString();
          }).length;

          const otherParticipant = chat.participants.find(
            (p) => p.userId.toString() !== userId.toString(),
          );

          return {
            ...chat,
            ...(chat.contextType === "productOrder"
              ? {
                  orderId: chat.productOrderId,
                  productOrder: productOrderById.get(
                    String(chat.productOrderId),
                  ),
                }
              : {}),
            unreadCount,
            otherParticipant,
            lastMessageTime: chat.lastMessage?.timestamp,
          };
        });

      return chatsWithUnread;
    } catch (error) {
      console.error("Get user chats error:", error);
      throw error;
    }
  }
}

module.exports = new ChatService();
