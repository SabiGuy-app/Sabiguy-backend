const chatService = require("./chat.service");

const getProductOrderChatErrorStatus = (error) => {
  if (error.message === "Product order not found") return 404;
  if (
    error.message.startsWith("Chat not available for product order status:") ||
    error.message.startsWith("You are not authorized to access")
  ) {
    return 403;
  }
  return 500;
};

class ChatController {
  async sendMessage(req, res) {
    try {
      const userModel =
        req.user.role === "provider" ? "Provider" : "Buyer";
      const result = await chatService.sendMessage(
        req.params.bookingId,
        req.user.id,
        userModel,
        req.body,
      );
      return res.status(200).json({
        success: true,
        message: "Message sent",
        data: result.message,
      });
    } catch (error) {
      console.error("Send message error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to send message",
      });
    }
  }

  async getMessages(req, res) {
    try {
      const result = await chatService.getMessages(
        req.params.bookingId,
        req.user.id,
        {
          page: parseInt(req.query.page),
          limit: parseInt(req.query.limit),
          status: req.query.status,
        },
      );
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      console.error("Get messages error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to get messages",
      });
    }
  }

  async getUserChats(req, res) {
    try {
      const userModel =
        req.user.role === "provider"
          ? "Provider"
          : req.user.role === "businessOwner"
            ? "Business"
            : "Buyer";
      const chats = await chatService.getUserChats(
        req.user.id,
        userModel,
        {
          statusCategory:
            req.query.statusCategory || req.query.bookingStatusCategory,
        },
      );
      return res.status(200).json({ success: true, data: chats });
    } catch (error) {
      console.error("Get user chats error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to get chats",
      });
    }
  }

  async markAsRead(req, res) {
    try {
      await chatService.markAsRead(req.params.bookingId, req.user.id);
      return res.status(200).json({
        success: true,
        message: "Messages marked as read",
      });
    } catch (error) {
      console.error("Mark as read error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to mark as read",
      });
    }
  }

  async sendProductOrderMessage(req, res) {
    try {
      const senderModel =
        req.user.role === "provider"
          ? "Provider"
          : req.user.role === "businessOwner"
            ? "Business"
            : "Buyer";
      const result = await chatService.sendProductOrderMessage(
        req.params.orderId,
        req.user.id,
        senderModel,
        req.body,
      );
      return res.status(200).json({
        success: true,
        message: "Message sent",
        data: result.message,
      });
    } catch (error) {
      console.error("Send product order message error:", error);
      return res.status(getProductOrderChatErrorStatus(error)).json({
        success: false,
        message: error.message || "Failed to send message",
      });
    }
  }

  async getProductOrderMessages(req, res) {
    try {
      const result = await chatService.getProductOrderMessages(
        req.params.orderId,
        req.user.id,
        req.user.role,
        {
          page: req.query.page ? parseInt(req.query.page) : undefined,
          limit: req.query.limit ? parseInt(req.query.limit) : undefined,
        },
      );
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      console.error("Get product order messages error:", error);
      return res.status(getProductOrderChatErrorStatus(error)).json({
        success: false,
        message: error.message || "Failed to get messages",
      });
    }
  }

  async markProductOrderMessagesAsRead(req, res) {
    try {
      await chatService.markProductOrderMessagesAsRead(
        req.params.orderId,
        req.user.id,
        req.user.role,
      );
      return res.status(200).json({
        success: true,
        message: "Messages marked as read",
      });
    } catch (error) {
      console.error("Mark product order messages as read error:", error);
      return res.status(getProductOrderChatErrorStatus(error)).json({
        success: false,
        message: error.message || "Failed to mark messages as read",
      });
    }
  }
}

module.exports = new ChatController();
