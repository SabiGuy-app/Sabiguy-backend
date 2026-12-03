const test = require("node:test");
const assert = require("node:assert/strict");

const Provider = require("../models/ServiceProvider");
const providerController = require("../src/modules/provider/provider.controller");

const createResponse = () => ({
  statusCode: null,
  body: null,
  status(statusCode) {
    this.statusCode = statusCode;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("updateProfileDetails patches allowed fields and preserves omitted values", async () => {
  const originalFindById = Provider.findById;
  let saveCalled = false;
  const provider = {
    fullName: "Old Name",
    city: "Lagos",
    address: "Old address",
    async save() {
      saveCalled = true;
    },
  };
  Provider.findById = async () => provider;

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      {
        user: { id: "provider-id" },
        body: { fullName: "  Ada Okafor  ", dateOfBirth: "1995-06-15" },
      },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(provider.fullName, "Ada Okafor");
    assert.equal(provider.dateOfBirth, "1995-06-15");
    assert.equal(provider.city, "Lagos");
    assert.equal(provider.address, "Old address");
    assert.equal(saveCalled, true);
    assert.deepEqual(response.body.data, {
      fullName: "Ada Okafor",
      dateOfBirth: "1995-06-15",
      gender: null,
      city: "Lagos",
      address: "Old address",
      jobTitle: null,
    });
  } finally {
    Provider.findById = originalFindById;
  }
});

test("updateProfileDetails rejects empty payload without database access", async () => {
  const originalFindById = Provider.findById;
  let findCalled = false;
  Provider.findById = async () => {
    findCalled = true;
  };

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      { user: { id: "provider-id" }, body: {} },
      response,
    );

    assert.equal(response.statusCode, 400);
    assert.equal(findCalled, false);
  } finally {
    Provider.findById = originalFindById;
  }
});

test("updateProfileDetails rejects protected fields", async () => {
  const originalFindById = Provider.findById;
  let findCalled = false;
  Provider.findById = async () => {
    findCalled = true;
  };

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      { user: { id: "provider-id" }, body: { nin: "12345678901" } },
      response,
    );

    assert.equal(response.statusCode, 400);
    assert.equal(findCalled, false);
  } finally {
    Provider.findById = originalFindById;
  }
});

test("updateProfileDetails rejects invalid names and dates", async () => {
  const response = createResponse();

  await providerController.updateProfileDetails(
    { user: { id: "provider-id" }, body: { fullName: "  " } },
    response,
  );
  assert.equal(response.statusCode, 400);
  assert.match(response.body.message, /fullName must be a non-empty string/);

  const invalidDateResponse = createResponse();
  await providerController.updateProfileDetails(
    { user: { id: "provider-id" }, body: { dateOfBirth: "2023-02-29" } },
    invalidDateResponse,
  );
  assert.equal(invalidDateResponse.statusCode, 400);
  assert.match(invalidDateResponse.body.message, /dateOfBirth must be a valid date/);
});
