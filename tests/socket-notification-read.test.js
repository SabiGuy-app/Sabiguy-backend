const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const Notification = require("../src/modules/notifications/notification.model");
const notificationService = require("../src/services/notification.service");

test("socket call handlers authorize participants and register answer once", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "index.js"),
    "utf8",
  );
  const events = [
    "call:answer",
    "call:ice-candidate",
    "call:reject",
    "call:end",
  ];

  for (const event of events) {
    const handlerPattern = new RegExp(
      `socket\\.on\\("${event}", async \\(data\\) => \\{([\\s\\S]*?)\\n  \\}\\);`,
      "g",
    );
    const handlers = [...source.matchAll(handlerPattern)];
    assert.equal(handlers.length, 1, `${event} should have one handler`);
    assert.match(handlers[0][1], /authorizeCallPeer/);
  }
});

test("socket notification reads are scoped to the authenticated recipient", async (t) => {
  const originalFindOneAndUpdate = Notification.findOneAndUpdate;
  const filters = [];
  Notification.findOneAndUpdate = async (filter, update, options) => {
    filters.push(filter);
    assert.equal(update.isRead, true);
    assert.ok(update.readAt instanceof Date);
    assert.deepEqual(options, { new: true });
    return { _id: filter._id };
  };
  t.after(() => {
    Notification.findOneAndUpdate = originalFindOneAndUpdate;
  });

  const marked = await notificationService.markAsRead(
    "notification-id",
    "authenticated-user-id",
    "Buyer",
  );

  assert.equal(marked, true);
  assert.deepEqual(filters, [
    {
      _id: "notification-id",
      recipient: "authenticated-user-id",
      recipientModel: "Buyer",
    },
  ]);
});

test("socket notification read returns false for another user's notification", async (t) => {
  const originalFindOneAndUpdate = Notification.findOneAndUpdate;
  let filter;
  Notification.findOneAndUpdate = async (query) => {
    filter = query;
    return null;
  };
  t.after(() => {
    Notification.findOneAndUpdate = originalFindOneAndUpdate;
  });

  const marked = await notificationService.markAsRead(
    "other-notification-id",
    "authenticated-user-id",
    "Provider",
  );

  assert.equal(marked, false);
  assert.equal(filter.recipient, "authenticated-user-id");
  assert.equal(filter.recipientModel, "Provider");
});
