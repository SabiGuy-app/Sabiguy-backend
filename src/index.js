const dotenv = require("dotenv");
dotenv.config();

const { createApp } = require("./app");
const app = createApp();

const connectToDB = require("../utils/db");
const http = require("http");
const socketIO = require("socket.io");
const redis = require("redis");
const { createAdapter } = require("@socket.io/redis-adapter");
const notificationService = require("./services/notification.service");
const turnService = require("./modules/call/call.service");
const Call = require("./modules/call/Call.model");
const Buyer = require("../models/ServiceUser");
const Provider = require("../models/ServiceProvider");
const Business = require("./modules/business/business.model");
const {
  startBookingExpiryJob,
} = require("./modules/bookings/booking-expiry.job");
const REDIS_MAX_RECONNECT_ATTEMPTS = Number(
  process.env.REDIS_MAX_RECONNECT_ATTEMPTS || 5,
);
const REDIS_ERROR_LOG_INTERVAL_MS = Number(
  process.env.REDIS_ERROR_LOG_INTERVAL_MS || 60000,
);

const getErrorMessage = (error) =>
  error?.message || error?.code || error?.name || "Unknown error";

const server = http.createServer(app);

const io = socketIO(server, {
  cors: {
    origin: [
      "http://localhost:5173",
      // "http://localhost:3001",
      "https://sabi-admin-two.vercel.app",
      "https://sabiguy.vercel.app",
      "https://www.sabiguy.com",
    ],
    allowedHeaders: ["Content-Type", "Authorization", "x-client-platform"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ["websocket", "polling"],
});

// Setup Redis adapter for Socket.io
const createThrottledRedisErrorLogger = (clientName) => {
  let lastLoggedAt = 0;
  let suppressedCount = 0;

  return (error) => {
    const now = Date.now();
    const shouldLog = now - lastLoggedAt >= REDIS_ERROR_LOG_INTERVAL_MS;

    if (!shouldLog) {
      suppressedCount += 1;
      return;
    }

    const suppressedMessage =
      suppressedCount > 0
        ? ` (${suppressedCount} similar error(s) suppressed)`
        : "";

    console.error(
      `Redis ${clientName} client error: ${getErrorMessage(error)}${suppressedMessage}`,
    );

    lastLoggedAt = now;
    suppressedCount = 0;
  };
};

const safeDestroyRedisClient = async (client) => {
  try {
    await client.destroy();
  } catch (error) {
    if (error?.name !== "ClientClosedError") {
      throw error;
    }
  }
};

const initRedisAdapter = async () => {
  const redisHost = process.env.REDIS_HOST;
  const redisPort = Number(process.env.REDIS_PORT || 6379);

  if (!redisHost) {
    console.warn(
      "⚠️ REDIS_HOST is not set. Socket.IO will run without the Redis adapter.",
    );
    return;
  }

  const pubClient = redis.createClient({
    socket: {
      host: redisHost,
      port: redisPort,
      connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS || 5000),
      reconnectStrategy: (retries, cause) => {
        if (retries >= REDIS_MAX_RECONNECT_ATTEMPTS) {
          return new Error(
            `Redis reconnect stopped after ${retries} attempt(s): ${getErrorMessage(cause)}`,
          );
        }

        return Math.min(retries * 500, 5000);
      },
    },
  });
  const subClient = pubClient.duplicate();

  pubClient.on("error", createThrottledRedisErrorLogger("pub"));
  subClient.on("error", createThrottledRedisErrorLogger("sub"));

  try {
    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(createAdapter(pubClient, subClient));
    console.log("✅ Redis adapter connected to Socket.IO");
  } catch (error) {
    console.warn(
      `⚠️ Redis unavailable. Socket.IO will continue without clustering support: ${error.message}`,
    );
    await Promise.allSettled([
      safeDestroyRedisClient(pubClient),
      safeDestroyRedisClient(subClient),
    ]);
  }
};

initRedisAdapter();

notificationService.setSocketIO(io);

// Make Socket.io instance available to routes (for broadcasting from cron)
app.set("io", io);

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth.token;
    if (!token) {
      return next(new Error("Authentication error: Token required"));
    }
    const jwt = require("jsonwebtoken");
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.tokenUse) {
      return next(new Error("Authentication error: Full access token required"));
    }
    socket.userId = decoded.id;
    socket.userType = decoded.role;
    next();
  } catch (error) {
    next(new Error("Authentication error: Invalid token"));
  }
});

io.on("connection", (socket) => {
  console.log(` Client connected: ${socket.id}`);
  console.log(`   User: ${socket.userId} (${socket.userType})`);

  const room = `${socket.userType}:${socket.userId}`;
  socket.join(room);
  console.log(`   Joined room: ${room}`);

  socket.emit("connected", {
    message: "Successfully connected to notification server",
    userId: socket.userId,
    userType: socket.userType,
  });

  const getConversationContext = (data = {}) => {
    const orderId = data.orderId || data.productOrderId;
    return orderId
      ? { contextType: "productOrder", contextId: orderId, orderId }
      : { contextType: "booking", contextId: data.bookingId, bookingId: data.bookingId };
  };
  const getCallContextFilter = (contextType, contextId) => ({
    bookingId: contextId,
    ...(contextType === "productOrder"
      ? { contextType }
      : { $or: [{ contextType: "booking" }, { contextType: { $exists: false } }] }),
  });
  const getSocketUserModel = () =>
    socket.userType === "provider"
      ? "Provider"
      : socket.userType === "businessOwner"
        ? "Business"
        : "Buyer";
  const authorizeOrderParticipant = (orderId) =>
    require("./modules/chat/chat.service").canAccessProductOrderChat(
      orderId,
      socket.userId,
      socket.userType,
    );
  const authorizeOrderCallPeer = async (data) => {
    const { orderId } = getConversationContext(data);
    const access = await authorizeOrderParticipant(orderId);
    return access.isCustomer
      ? {
          id: access.order.seller,
          type:
            access.order.sellerModel === "Business"
              ? "businessOwner"
              : "provider",
        }
      : { id: access.order.buyer, type: "buyer" };
  };
  const authorizeCallPeer = async (data, peerId, peerType) => {
    const { contextType, contextId, bookingId } = getConversationContext(data);
    if (!contextId) {
      throw new Error("bookingId or orderId is required");
    }

    let peer;
    if (contextType === "productOrder") {
      peer = await authorizeOrderCallPeer(data);
    } else {
      const { booking } = await require("./modules/chat/chat.service").canAccessChat(
        bookingId,
        socket.userId,
      );
      const isBuyer =
        socket.userType === "buyer" &&
        String(booking.userId?._id || booking.userId) ===
          String(socket.userId);
      const isProvider =
        socket.userType === "provider" &&
        String(booking.providerId?._id || booking.providerId) ===
          String(socket.userId);
      if (!isBuyer && !isProvider) {
        throw new Error("You are not authorized to call this booking participant");
      }
      peer = isBuyer
        ? {
            id: booking.providerId?._id || booking.providerId,
            type: "provider",
          }
        : {
            id: booking.userId?._id || booking.userId,
            type: "buyer",
          };
    }

    if (
      !peer.id ||
      String(peer.id) !== String(peerId) ||
      peer.type !== peerType
    ) {
      throw new Error("You are not authorized to interact with this call peer");
    }
    return peer;
  };
  const findActiveCallWithPeer = async (data, peer, statuses) => {
    const { contextType, contextId } = getConversationContext(data);
    const now = new Date();
    return Call.findOne({
      ...getCallContextFilter(contextType, contextId),
      status: { $in: statuses },
      $and: [
        {
          $or: [
            { status: "accepted" },
            { status: "ringing", expiresAt: { $gt: now } },
          ],
        },
        {
          $or: [
            {
              callerId: socket.userId,
              callerType: socket.userType,
              receiverId: peer.id,
              receiverType: peer.type,
            },
            {
              callerId: peer.id,
              callerType: peer.type,
              receiverId: socket.userId,
              receiverType: socket.userType,
            },
          ],
        },
      ],
    });
  };

  socket.on("update_location", async (data) => {
    try {
      if (socket.userType === "businessOwner") {
        const businessService = require("./modules/business/business.service");
        await businessService.updateBusinessLocation(socket.userId, data);
        console.log(`📍 Business ${socket.userId} location updated`);
        return;
      }
      if (socket.userType !== "provider") return;
      const { latitude, longitude } = data;
      const Provider = require("../models/ServiceProvider");
      await Provider.findByIdAndUpdate(socket.userId, {
        "currentLocation.type": "Point",
        "currentLocation.coordinates": [longitude, latitude],
        lastLocationUpdate: new Date(),
      });
      console.log(`📍 Provider ${socket.userId} location updated`);
    } catch (error) {
      console.error("Update location error:", error.message);
    }
  });

  socket.on("set_availability", async (data) => {
    try {
      if (socket.userType === "businessOwner") {
        const businessService = require("./modules/business/business.service");
        const result = await businessService.setBusinessAvailability(
          socket.userId,
          data,
        );
        socket.emit("availability_updated", {
          isAvailable: result.availability.isAvailable,
        });
        console.log(
          `🟢 Business ${socket.userId} availability: ${result.availability.isAvailable}`,
        );
        return;
      }
      if (socket.userType !== "provider") return;
      const { isAvailable } = data;
      const Provider = require("../models/ServiceProvider");
      await Provider.findByIdAndUpdate(socket.userId, {
        "availability.isAvailable": isAvailable,
        "availability.lastUpdated": new Date(),
        isOnline: isAvailable,
      });
      socket.emit("availability_updated", { isAvailable });
      console.log(`🟢 Provider ${socket.userId} availability: ${isAvailable}`);
    } catch (error) {
      console.error("Set availability error:", error.message);
      socket.emit("error", { message: error.message });
    }
  });

  socket.on("join_chat", async (data) => {
    try {
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const chatService = require("./modules/chat/chat.service");
      const access =
        contextType === "productOrder"
          ? await authorizeOrderParticipant(orderId)
          : await chatService.canAccessChat(bookingId, socket.userId);
      if (!access.allowed) {
        socket.emit("error", {
          message: "Cannot access this chat",
        });
        return;
      }
      const chatRoom = `${contextType === "productOrder" ? "productOrder" : "booking"}:${contextId}`;
      socket.join(chatRoom);
      console.log(
        `💬 ${socket.userType} ${socket.userId} joined chat: ${chatRoom}`,
      );
      socket.to(chatRoom).emit("user_joined_chat", {
        userId: socket.userId,
        userType: socket.userType,
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
      });
      socket.emit("chat_joined", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        room: chatRoom,
        chatAvailable: true,
      });
    } catch (error) {
      console.error("Join chat error:", error);
      socket.emit("error", { message: error.message });
    }
  });

  socket.on("send_message", async (data) => {
    try {
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      if (!contextId) throw new Error("bookingId or orderId is required");
      const { message, messageType, attachments } = data;
      const chatService = require("./modules/chat/chat.service");
      const userModel = getSocketUserModel();
      const result =
        contextType === "productOrder"
          ? await chatService.sendProductOrderMessage(
              orderId,
              socket.userId,
              userModel,
              { message, messageType, attachments },
            )
          : await chatService.sendMessage(
              bookingId,
              socket.userId,
              userModel,
              { message, messageType, attachments },
            );
      const chatRoom = `${contextType === "productOrder" ? "productOrder" : "booking"}:${contextId}`;
      io.to(chatRoom).emit("new_message", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        message: result.message,
        sender: {
          id: socket.userId,
          type: socket.userType,
        },
      });
      console.log(`📨 Message sent in ${chatRoom}`);
    } catch (error) {
      console.error("Send message error:", error);
      socket.emit("error", { message: error.message });
    }
  });

  socket.on("typing", (data) => {
    void (async () => {
      try {
        const { contextType, contextId, bookingId, orderId } =
          getConversationContext(data);
        if (contextType === "productOrder") {
          await authorizeOrderParticipant(orderId);
        } else {
          await require("./modules/chat/chat.service").canAccessChat(
            bookingId,
            socket.userId,
          );
        }
        const chatRoom = `${contextType === "productOrder" ? "productOrder" : "booking"}:${contextId}`;
        socket.to(chatRoom).emit("user_typing", {
          userId: socket.userId,
          userType: socket.userType,
          isTyping: data.isTyping,
          ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        });
      } catch (error) {
        socket.emit("error", { message: error.message });
      }
    })();
  });

  socket.on("mark_read", async (data) => {
    try {
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const chatService = require("./modules/chat/chat.service");
      if (contextType === "productOrder") {
        await chatService.markProductOrderMessagesAsRead(
          orderId,
          socket.userId,
          socket.userType,
        );
      } else {
        await chatService.markAsRead(bookingId, socket.userId);
      }
      const chatRoom = `${contextType === "productOrder" ? "productOrder" : "booking"}:${contextId}`;
      socket.to(chatRoom).emit("messages_read", {
        userId: socket.userId,
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
      });
    } catch (error) {
      console.error("Mark read error:", error);
    }
  });

  socket.on("mark_notification_read", async (data) => {
    try {
      const { notificationId } = data;
      const marked = await notificationService.markAsRead(
        notificationId,
        socket.userId,
        getSocketUserModel(),
      );
      if (!marked) {
        socket.emit("error", { message: "Notification not found" });
        return;
      }
      socket.emit("notification_read", { notificationId });
    } catch (error) {
      console.error("Mark notification read error:", error);
      socket.emit("error", { message: "Failed to mark notification as read" });
    }
  });

  socket.on("leave_chat", (data) => {
    const { contextType, contextId, bookingId, orderId } =
      getConversationContext(data);
    const chatRoom = `${contextType === "productOrder" ? "productOrder" : "booking"}:${contextId}`;
    socket.leave(chatRoom);
    console.log(
      `👋 ${socket.userType} ${socket.userId} left chat: ${chatRoom}`,
    );
    socket.to(chatRoom).emit("user_left_chat", {
      userId: socket.userId,
      ...(contextType === "productOrder" ? { orderId } : { bookingId }),
    });
  });

  // Replace your existing call:initiate and call:offer with this single event
  socket.on(
    "call:initiate",
    async (data) => {
      try {
        const { targetId, targetType, offer } = data;
        const { contextType, contextId, bookingId, orderId } =
          getConversationContext(data);
        if (!contextId) throw new Error("bookingId or orderId is required");

        const chatService = require("./modules/chat/chat.service");
        let callerIsBuyer = false;
        let callerIsSeller = false;
        let expectedTargetType;
        let expectedTargetId;
        let receiverIsBuyer;
        let receiverIsSeller;

        if (contextType === "productOrder") {
          const access = await chatService.canAccessProductOrderChat(
            orderId,
            socket.userId,
            socket.userType,
          );
          const { order } = access;
          callerIsBuyer = access.isCustomer;
          callerIsSeller = access.isSeller;
          expectedTargetType = callerIsBuyer
            ? order.sellerModel === "Business"
              ? "businessOwner"
              : "provider"
            : "buyer";
          expectedTargetId = callerIsBuyer ? order.seller : order.buyer;
          receiverIsBuyer = callerIsSeller;
          receiverIsSeller = callerIsBuyer;
        } else {
          const { booking } = await chatService.canAccessChat(
            bookingId,
            socket.userId,
          );
          callerIsBuyer =
            socket.userType === "buyer" &&
            String(booking.userId?._id || booking.userId) ===
              String(socket.userId);
          callerIsSeller =
            socket.userType === "provider" &&
            String(booking.providerId?._id || booking.providerId) ===
              String(socket.userId);
          expectedTargetType = callerIsBuyer
            ? "provider"
            : callerIsSeller
              ? "buyer"
              : null;
          expectedTargetId = callerIsBuyer
            ? booking.providerId?._id || booking.providerId
            : callerIsSeller
              ? booking.userId?._id || booking.userId
              : null;
          receiverIsBuyer = targetType === "buyer";
          receiverIsSeller = targetType === "provider";
        }

        if (
          !expectedTargetType ||
          targetType !== expectedTargetType ||
          String(targetId) !== String(expectedTargetId)
        ) {
          throw new Error(
            "You are not authorized to call this user for this booking",
          );
        }

        const iceServers = await turnService.getIceServers();
        const receiverRoom = `${targetType}:${targetId}`;

        // Persist a mobile recovery copy of the offer. The existing socket payload stays unchanged.
        try {
          const callerModel =
            socket.userType === "buyer"
              ? Buyer
              : socket.userType === "businessOwner"
                ? Business
                : Provider;
          const caller = await callerModel
            .findById(socket.userId)
            .select("fullName firstName lastName BusinessName")
            .lean();
          if (offer && (callerIsBuyer || callerIsSeller)) {
            const callerName = caller?.fullName || [caller?.firstName, caller?.lastName].filter(Boolean).join(" ") || "";
            const displayName = callerName || caller?.BusinessName || "";
            const expiresAt = new Date(Date.now() + 40000);
            await Call.updateMany(
              { ...getCallContextFilter(contextType, contextId), status: "ringing" },
              { $set: { status: "cancelled" } },
            );
            await Call.create({
              bookingId: contextId,
              contextType,
              callerId: socket.userId,
              callerType: socket.userType,
              callerName: displayName,
              receiverId: targetId,
              receiverType: targetType,
              offer,
              iceServers,
              expiresAt,
            });
            const recipientModel = receiverIsBuyer
              ? "Buyer"
              : receiverIsSeller && targetType === "businessOwner"
                ? "Business"
                : "Provider";
            void notificationService.sendIncomingCallPush(targetId, recipientModel, {
              type: "incoming_call",
              ...(contextType === "productOrder"
                ? { orderId }
                : { bookingId }),
              callerId: socket.userId,
              callerType: socket.userType,
              callerName: displayName,
              timestamp: new Date().toISOString(),
            });
            setTimeout(async () => {
              try {
                const expiredCall = await Call.findOneAndUpdate(
                  { ...getCallContextFilter(contextType, contextId), callerId: socket.userId, receiverId: targetId, status: "ringing", expiresAt: { $lte: new Date() } },
                  { $set: { status: "expired" } },
                  { new: true },
                );
                if (expiredCall) io.to(`${socket.userType}:${socket.userId}`).emit("call:timeout", contextType === "productOrder" ? { orderId } : { bookingId });
              } catch (error) {
                console.error("Call expiry update error:", error.message);
              }
            }, 40000).unref?.();
          }
        } catch (error) {
          console.error("Mobile call setup fallback error:", error.message);
        }

        // Forward everything in one shot — no race condition
        io.to(receiverRoom).emit("call:incoming", {
          ...(contextType === "productOrder" ? { orderId } : { bookingId }),
          callerId: socket.userId,
          callerType: socket.userType,
          iceServers,
          offer, // ← offer included from the start
        });

        // Confirm to caller with ICE servers
        socket.emit("call:initiated", {
          ...(contextType === "productOrder" ? { orderId } : { bookingId }),
          iceServers,
        });

        console.log(
          `📞 Call initiated: ${socket.userId} → ${targetId} [${contextType}: ${contextId}]`,
        );
      } catch (error) {
        console.error("call:initiate error:", error.message);
        socket.emit("error", { message: error.message || "Failed to initiate call" });
      }
    },
  );

  // call:offer event no longer needed — remove it

  // 2. Receiver answers the call
  socket.on("call:answer", async (data) => {
    try {
      const callerId = data.callerId || data.targetId;
      const callerType = data.callerType || data.targetType;
      const { answer } = data;
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const peer = await authorizeCallPeer(data, callerId, callerType);
      const incomingCall = await Call.findOne({
        ...getCallContextFilter(contextType, contextId),
        callerId: peer.id,
        callerType: peer.type,
        receiverId: socket.userId,
        receiverType: socket.userType,
        status: "ringing",
        expiresAt: { $gt: new Date() },
      });
      if (!incomingCall) {
        throw new Error("No ringing call found for this participant");
      }
      const acceptedCall = await Call.findOneAndUpdate(
        {
          _id: incomingCall._id,
          receiverId: socket.userId,
          receiverType: socket.userType,
          status: "ringing",
          expiresAt: { $gt: new Date() },
        },
        { $set: { status: "accepted" } },
        { new: true },
      );
      if (!acceptedCall) throw new Error("Call is no longer ringing");

      const callerRoom = `${peer.type}:${peer.id}`;
      const answerPayload = {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        answer,
        answererId: socket.userId,
      };
      io.to(callerRoom).emit("call:answered", answerPayload);
      io.to(callerRoom).emit("call:answer", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        answer,
        fromId: socket.userId,
        fromType: socket.userType,
      });

      console.log(
        `✅ Call answered: ${socket.userId} → ${callerId} [${contextType}: ${contextId}]`,
      );
    } catch (error) {
      socket.emit("error", { message: error.message });
    }
  });

  // 3. Exchange ICE candidates (WebRTC handshake)
  socket.on("call:ice-candidate", async (data) => {
    try {
      const { targetId, targetType, candidate } = data;
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const peer = await authorizeCallPeer(data, targetId, targetType);
      const activeCall = await findActiveCallWithPeer(
        data,
        peer,
        ["ringing", "accepted"],
      );
      if (!activeCall) throw new Error("No active call found");
      const targetRoom = `${peer.type}:${peer.id}`;
      io.to(targetRoom).emit("call:ice-candidate", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        candidate,
        fromId: socket.userId,
      });
    } catch (error) {
      socket.emit("error", { message: error.message });
    }
  });

  // 4. Receiver rejects the call
  socket.on("call:reject", async (data) => {
    try {
      const { callerId, callerType } = data;
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const peer = await authorizeCallPeer(data, callerId, callerType);
      const ringingCall = await Call.findOne({
        ...getCallContextFilter(contextType, contextId),
        callerId: peer.id,
        callerType: peer.type,
        receiverId: socket.userId,
        receiverType: socket.userType,
        status: "ringing",
        expiresAt: { $gt: new Date() },
      });
      if (!ringingCall) {
        throw new Error("No ringing call found for this participant");
      }
      const rejectedCall = await Call.findOneAndUpdate(
        {
          _id: ringingCall._id,
          receiverId: socket.userId,
          receiverType: socket.userType,
          status: "ringing",
          expiresAt: { $gt: new Date() },
        },
        { $set: { status: "rejected" } },
        { new: true },
      );
      if (!rejectedCall) throw new Error("Call is no longer ringing");

      const callerRoom = `${peer.type}:${peer.id}`;
      io.to(callerRoom).emit("call:rejected", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        rejectedBy: socket.userId,
      });

      console.log(
        `❌ Call rejected by ${socket.userId} [${contextType}: ${contextId}]`,
      );
    } catch (error) {
      socket.emit("error", { message: error.message });
    }
  });

  // 5. Either party ends the call
  socket.on("call:end", async (data) => {
    try {
      const { targetId, targetType } = data;
      const { contextType, contextId, bookingId, orderId } =
        getConversationContext(data);
      const peer = await authorizeCallPeer(data, targetId, targetType);
      const activeCall = await findActiveCallWithPeer(
        data,
        peer,
        ["ringing", "accepted"],
      );
      if (!activeCall) throw new Error("No active call found");

      const isCaller = String(activeCall.callerId) === String(socket.userId);
      const endingCall = await Call.findOneAndUpdate(
        {
          _id: activeCall._id,
          status: { $in: ["ringing", "accepted"] },
          $or: [
            { status: "accepted" },
            { status: "ringing", expiresAt: { $gt: new Date() } },
          ],
        },
        {
          $set: {
            status:
              isCaller && activeCall.status === "ringing"
                ? "cancelled"
                : "ended",
          },
        },
        { new: true },
      );
      if (!endingCall) throw new Error("Call is no longer active");

      const targetRoom = `${peer.type}:${peer.id}`;
      io.to(targetRoom).emit("call:ended", {
        ...(contextType === "productOrder" ? { orderId } : { bookingId }),
        endedBy: socket.userId,
      });
      if (endingCall.status === "cancelled") {
        const recipientModel =
          endingCall.receiverType === "buyer"
            ? "Buyer"
            : endingCall.receiverType === "businessOwner"
              ? "Business"
              : "Provider";
        await notificationService.sendIncomingCallPush(
          endingCall.receiverId,
          recipientModel,
          {
            type: "call_cancelled",
            ...(contextType === "productOrder" ? { orderId } : { bookingId }),
            callerId: socket.userId,
            callerType: socket.userType,
            timestamp: new Date().toISOString(),
          },
        );
        io.to(targetRoom).emit("call:cancelled", {
          ...(contextType === "productOrder" ? { orderId } : { bookingId }),
          cancelledBy: socket.userId,
        });
      }

      console.log(
        `📵 Call ended by ${socket.userId} [${contextType}: ${contextId}]`,
      );
    } catch (error) {
      socket.emit("error", { message: error.message });
    }
  });

  socket.on("disconnect", async () => {
    console.log(`❌ Client disconnected: ${socket.id}`);
    console.log(`   User: ${socket.userId}`);
    if (socket.userType === "provider") {
      try {
        const Provider = require("../models/ServiceProvider");
        await Provider.findByIdAndUpdate(socket.userId, {
          isOnline: false,
          lastSeen: new Date(),
          // Keep the provider's chosen availability state intact across reconnects.
          // Only explicit toggle actions should change availability.isAvailable.
        });
        console.log(`🔴 Provider ${socket.userId} went offline`);
      } catch (error) {
        console.error("Update offline status error:", error.message);
      }
    } else if (socket.userType === "businessOwner") {
      try {
        const Business = require("./modules/business/business.model");
        // Like providers, availability.isAvailable survives reconnects.
        await Business.findByIdAndUpdate(socket.userId, {
          isOnline: false,
          lastSeenAt: new Date(),
        });
        console.log(`🔴 Business ${socket.userId} went offline`);
      } catch (error) {
        console.error("Update business offline status error:", error.message);
      }
    }
  });

  socket.on("error", (error) => {
    console.error("Socket error:", error);
  });
});

Port = process.env.PORT;

server.listen(Port, () => {
  console.log(`Server is running on port ${Port}`);
});

connectToDB().then(() => {
  startBookingExpiryJob();
});
