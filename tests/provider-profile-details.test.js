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

test("updateProfileDetails updates profile fields and resets verification when identity data changes", async () => {
  const originalFindById = Provider.findById;
  let saveCalled = false;
  const provider = {
    fullName: "Old Name",
    city: "Lagos",
    address: "Old address",
    kycVerified: true,
    kycVerifiedAt: new Date("2025-01-01T00:00:00.000Z"),
    ninVerified: true,
    ninVerifiedAt: new Date("2025-01-01T00:00:00.000Z"),
    async save() {
      saveCalled = true;
    },
  };
  Provider.findById = () => ({ select: async () => provider });

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      {
        user: { id: "provider-id" },
        body: {
          fullName: "  Ada Okafor  ",
          phoneNumber: "+2348012345678",
          profilePicture: "https://cdn.com/profile/ada.jpg",
          dateOfBirth: "1995-06-15",
          gender: "female",
          city: "Abuja",
          nin: "12345678901",
          ninImage: "https://cdn.com/identity/nin.jpg",
          facialCapture: "https://cdn.com/identity/face.jpg",
        },
      },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(provider.fullName, "Ada Okafor");
    assert.equal(provider.phoneNumber, "+2348012345678");
    assert.equal(provider.profilePicture, "https://cdn.com/profile/ada.jpg");
    assert.equal(provider.dateOfBirth, "1995-06-15");
    assert.equal(provider.gender, "female");
    assert.equal(provider.city, "Abuja");
    assert.equal(provider.address, "Old address");
    assert.equal(provider.nin, "12345678901");
    assert.equal(provider.ninImage, "https://cdn.com/identity/nin.jpg");
    assert.equal(provider.facialCapture, "https://cdn.com/identity/face.jpg");
    assert.equal(provider.kycVerified, false);
    assert.equal(provider.kycVerifiedAt, null);
    assert.equal(provider.ninVerified, false);
    assert.equal(provider.ninVerifiedAt, null);
    assert.equal(saveCalled, true);
    assert.deepEqual(response.body.data, {
      fullName: "Ada Okafor",
      phoneNumber: "+2348012345678",
      profilePicture: "https://cdn.com/profile/ada.jpg",
      dateOfBirth: "1995-06-15",
      gender: "female",
      city: "Abuja",
      address: "Old address",
      jobTitle: null,
      nin: "12345678901",
      ninImage: "https://cdn.com/identity/nin.jpg",
      facialCapture: "https://cdn.com/identity/face.jpg",
      ninVerified: false,
      ninVerifiedAt: null,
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

test("updateProfileDetails does not allow clients to set verification status", async () => {
  const originalFindById = Provider.findById;
  let findCalled = false;
  Provider.findById = () => {
    findCalled = true;
  };

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      { user: { id: "provider-id" }, body: { ninVerified: true } },
      response,
    );

    assert.equal(response.statusCode, 400);
    assert.equal(findCalled, false);
  } finally {
    Provider.findById = originalFindById;
  }
});

test("updateProfileDetails preserves the verification requirement for profile pictures", async () => {
  const originalFindById = Provider.findById;
  const provider = {
    kycVerified: false,
    profilePicture: "https://cdn.com/profile/old.jpg",
    async save() {
      assert.fail("provider must not be saved");
    },
  };
  Provider.findById = () => ({ select: async () => provider });

  try {
    const response = createResponse();
    await providerController.updateProfileDetails(
      {
        user: { id: "provider-id" },
        body: { profilePicture: "https://cdn.com/profile/new.jpg" },
      },
      response,
    );

    assert.equal(response.statusCode, 403);
    assert.equal(provider.profilePicture, "https://cdn.com/profile/old.jpg");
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
