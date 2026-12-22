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

test("addServiceDetails saves multiple priced sub-services under a service", async () => {
  const originalFindById = Provider.findById;
  const originalFindByIdAndUpdate = Provider.findByIdAndUpdate;
  const provider = {
    kycCompleted: true,
    kycLevel: 4,
    service: [],
  };
  Provider.findById = async () => provider;
  Provider.findByIdAndUpdate = async (providerId, update) => {
    assert.equal(String(providerId), "provider-id");
    Object.assign(provider, update.$set);
    return provider;
  };

  const subServices = [
    {
      subService: "Children Birthday Photography",
      duration: "1 hour",
      description: "Bright children photography",
      pricingModel: {
        walk_in: 1000,
        provider_address: 5000,
        customer_address: 20000,
      },
    },
    {
      subService: "Family Birthday Photography",
      duration: "2 hours",
      description: "A family birthday session",
      pricingModel: {
        walk_in: 2000,
        provider_address: 6000,
        customer_address: 22000,
      },
    },
  ];

  try {
    const response = createResponse();
    await providerController.addServiceDetails(
      {
        method: "PATCH",
        user: { id: "provider-id" },
        body: {
          service: [
            {
              serviceName: "Birthday Photography",
              description: "Professional birthday photography services",
              subServices,
            },
          ],
        },
      },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(
      provider.service[0].description,
      "Professional birthday photography services",
    );
    assert.deepEqual(provider.service[0].subServices, subServices);
    assert.deepEqual(response.body.data.service[0].subServices, subServices);
  } finally {
    Provider.findById = originalFindById;
    Provider.findByIdAndUpdate = originalFindByIdAndUpdate;
  }
});

test("addServiceDetails rejects a sub-service without a name before database access", async () => {
  const originalFindById = Provider.findById;
  let findCalled = false;
  Provider.findById = async () => {
    findCalled = true;
  };

  try {
    const response = createResponse();
    await providerController.addServiceDetails(
      {
        method: "PATCH",
        user: { id: "provider-id" },
        body: {
          service: [
            {
              serviceName: "Birthday Photography",
              subServices: [{ duration: "1 hour" }],
            },
          ],
        },
      },
      response,
    );

    assert.equal(response.statusCode, 400);
    assert.equal(findCalled, false);
  } finally {
    Provider.findById = originalFindById;
  }
});
