const test = require("node:test");
const assert = require("node:assert/strict");

const ProductOrder = require("../src/modules/products/productOrder.model");
const Call = require("../src/modules/call/Call.model");
const chatService = require("../src/modules/chat/chat.service");

const BUYER_ID = "64e000000000000000000001";
const SELLER_ID = "64c000000000000000000001";
const ORDER_ID = "64f000000000000000000001";

const withOrder = async (order, run) => {
  const originalFindById = ProductOrder.findById;
  ProductOrder.findById = async () => order;
  try {
    await run();
  } finally {
    ProductOrder.findById = originalFindById;
  }
};

test("product-order chat access allows the buyer and provider for eligible statuses", async () => {
  for (const status of [
    "paid",
    "processing",
    "shipped",
    "ready_for_pickup",
    "delivered",
  ]) {
    await withOrder(
      {
        _id: ORDER_ID,
        buyer: BUYER_ID,
        seller: SELLER_ID,
        sellerModel: "Provider",
        status,
      },
      async () => {
        assert.equal(
          (await chatService.canAccessProductOrderChat(
            ORDER_ID,
            BUYER_ID,
            "buyer",
          )).isCustomer,
          true,
        );
        assert.equal(
          (await chatService.canAccessProductOrderChat(
            ORDER_ID,
            SELLER_ID,
            "provider",
          )).isSeller,
          true,
        );
      },
    );
  }
});

test("product-order chat access supports business sellers and rejects other roles", async () => {
  await withOrder(
    {
      _id: ORDER_ID,
      buyer: BUYER_ID,
      seller: SELLER_ID,
      sellerModel: "Business",
      status: "paid",
    },
    async () => {
      assert.equal(
        (await chatService.canAccessProductOrderChat(
          ORDER_ID,
          SELLER_ID,
          "businessOwner",
        )).isSeller,
        true,
      );
      await assert.rejects(
        chatService.canAccessProductOrderChat(
          ORDER_ID,
          SELLER_ID,
          "provider",
        ),
        /not authorized/,
      );
    },
  );
});

test("product-order chat access rejects disallowed order statuses", async () => {
  for (const status of ["pending_payment", "disputed", "completed"]) {
    await withOrder(
      {
        _id: ORDER_ID,
        buyer: BUYER_ID,
        seller: SELLER_ID,
        sellerModel: "Provider",
        status,
      },
      () =>
        assert.rejects(
          chatService.canAccessProductOrderChat(
            ORDER_ID,
            BUYER_ID,
            "buyer",
          ),
          /Chat not available for product order status/,
        ),
    );
  }
});

test("call records support product orders and business-owner participants", () => {
  const call = new Call({
    bookingId: ORDER_ID,
    contextType: "productOrder",
    callerId: BUYER_ID,
    callerType: "buyer",
    receiverId: SELLER_ID,
    receiverType: "businessOwner",
    offer: { type: "offer" },
    expiresAt: new Date(Date.now() + 40_000),
  });

  assert.equal(call.validateSync(), undefined);
});
