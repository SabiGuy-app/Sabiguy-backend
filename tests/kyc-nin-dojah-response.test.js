const test = require("node:test");
const assert = require("node:assert/strict");

const Provider = require("../models/ServiceProvider");
const dojahService = require("../src/services/dojah.service");
const kycController = require("../src/modules/kyc/kyc.controller");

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

test("verifyNin accepts Dojah entity without a returned nin and stores the submitted NIN", async () => {
  const originals = {
    findOneAndUpdate: Provider.findOneAndUpdate,
    updateOne: Provider.updateOne,
    findById: Provider.findById,
    verifyNin: dojahService.verifyNin,
  };
  const accountId = "provider-id";
  const submittedNin = "12345678901";
  const account = {
    _id: accountId,
    fullName: "John Doe Musa",
    ninDetails: [],
  };
  let savedFields;

  Provider.findOneAndUpdate = () => ({
    select: async () => account,
  });
  Provider.updateOne = async (filter, update) => {
    if (update.$set.ninDetails) {
      savedFields = update.$set;
    }
    return { matchedCount: 1 };
  };
  Provider.findById = () => ({
    select: async () => ({ ninDetails: savedFields?.ninDetails || [] }),
  });
  dojahService.verifyNin = async () => ({
    entity: {
      first_name: "John",
      last_name: "Musa",
      gender: "Male",
      middle_name: "Doe",
      date_of_birth: "1982-01-01",
      phone_number: "08012345678",
    },
  });

  try {
    const response = createResponse();
    await kycController.verifyNin(
      { body: { nin: submittedNin }, user: { id: accountId, role: "provider" } },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data.ninVerified, true);
    assert.ok(response.body.data.ninVerifiedAt instanceof Date);
    assert.equal(savedFields.nin, submittedNin);
    assert.equal(savedFields.ninDetails[0].nin, submittedNin);
    assert.equal(savedFields.ninDetails[0].first_name, "John");
    assert.equal(savedFields.ninDetails[0].last_name, "Musa");
  } finally {
    Provider.findOneAndUpdate = originals.findOneAndUpdate;
    Provider.updateOne = originals.updateOne;
    Provider.findById = originals.findById;
    dojahService.verifyNin = originals.verifyNin;
  }
});

test("verifyNin rejects a returned NIN that differs from the submitted NIN", async () => {
  const originals = {
    findOneAndUpdate: Provider.findOneAndUpdate,
    updateOne: Provider.updateOne,
    verifyNin: dojahService.verifyNin,
  };
  const account = {
    _id: "provider-id",
    fullName: "John Musa",
    ninDetails: [],
  };

  Provider.findOneAndUpdate = () => ({
    select: async () => account,
  });
  Provider.updateOne = async () => ({ matchedCount: 1 });
  dojahService.verifyNin = async () => ({
    entity: {
      nin: "10987654321",
      first_name: "John",
      last_name: "Musa",
    },
  });

  try {
    const response = createResponse();
    await kycController.verifyNin(
      {
        body: { nin: "12345678901" },
        user: { id: "provider-id", role: "provider" },
      },
      response,
    );

    assert.equal(response.statusCode, 422);
    assert.match(response.body.message, /could not verify the supplied NIN/i);
  } finally {
    Provider.findOneAndUpdate = originals.findOneAndUpdate;
    Provider.updateOne = originals.updateOne;
    dojahService.verifyNin = originals.verifyNin;
  }
});
