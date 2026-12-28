const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

test("transaction controller registers Platform for dynamic user population", () => {
  require("../src/modules/transactions/transactions.controller");

  assert.ok(mongoose.models.Platform);
  assert.ok(mongoose.models.Buyer);
  assert.ok(mongoose.models.Provider);
  assert.ok(mongoose.models.Business);
});
