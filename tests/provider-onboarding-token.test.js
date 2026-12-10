const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

const Provider = require("../models/ServiceProvider");
const authMiddleware = require("../middleware/authMiddleware");
const {
  createProviderOnboardingToken,
  providerOnboardingAuth,
} = require("../middleware/providerOnboardingAuth");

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

const provider = {
  _id: "provider-id",
  email: "provider@example.com",
  role: "provider",
  isActive: true,
  isDeleted: false,
};

const onboardingRequest = (overrides = {}) => ({
  headers: {},
  baseUrl: "/api/v1/provider",
  method: "POST",
  path: "/job-service",
  params: {},
  ...overrides,
});

test("onboarding token is limited to the configured provider onboarding routes", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = createProviderOnboardingToken(provider);
    const allowedResponse = createResponse();
    const allowedRequest = onboardingRequest({
      headers: { authorization: `Bearer ${token}` },
    });
    let allowedNextCalled = false;

    await providerOnboardingAuth(allowedRequest, allowedResponse, () => {
      allowedNextCalled = true;
    });

    assert.equal(allowedNextCalled, true);
    assert.equal(allowedRequest.user.id, provider._id);
    assert.equal(allowedRequest.user.role, "provider");

    const deniedResponse = createResponse();
    await providerOnboardingAuth(
      onboardingRequest({
        headers: { authorization: `Bearer ${token}` },
        method: "PUT",
        path: "/bank-info",
      }),
      deniedResponse,
      () => assert.fail("onboarding token must not access bank details"),
    );

    assert.equal(deniedResponse.statusCode, 403);
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("onboarding token can access provider profile details", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = createProviderOnboardingToken(provider);
    const request = onboardingRequest({
      headers: { authorization: `Bearer ${token}` },
      method: "PATCH",
      path: "/profile-details",
    });
    let nextCalled = false;

    await providerOnboardingAuth(request, createResponse(), () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(request.user.id, provider._id);
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("onboarding token can access the provider profile info endpoint", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = createProviderOnboardingToken(provider);
    const request = onboardingRequest({
      headers: { authorization: `Bearer ${token}` },
      method: "POST",
      path: "/",
    });
    let nextCalled = false;

    await providerOnboardingAuth(request, createResponse(), () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(request.user.id, provider._id);
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("onboarding token can access both NIN verification routes", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = createProviderOnboardingToken(provider);
    for (const path of ["/nin", "/nin/reverify"]) {
      const request = onboardingRequest({
        headers: { authorization: `Bearer ${token}` },
        baseUrl: "/api/v1/kyc",
        method: "POST",
        path,
      });
      let nextCalled = false;

      await providerOnboardingAuth(request, createResponse(), () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true, `${path} should accept onboarding token`);
      assert.equal(request.user.id, provider._id);
      assert.equal(request.user.role, "provider");
    }
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("onboarding token file uploads are limited to the provider email and onboarding categories", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = createProviderOnboardingToken(provider);
    const request = onboardingRequest({
      headers: { authorization: `Bearer ${token}` },
      baseUrl: "/api/v1/file",
      method: "POST",
      path: "/provider@example.com/identity_docs",
      params: { email: "provider@example.com", category: "identity_docs" },
    });
    let nextCalled = false;

    await providerOnboardingAuth(request, createResponse(), () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);

    const mismatchResponse = createResponse();
    await providerOnboardingAuth(
      onboardingRequest({
        headers: { authorization: `Bearer ${token}` },
        baseUrl: "/api/v1/file",
        method: "POST",
        path: "/someone-else@example.com/identity_docs",
        params: {
          email: "someone-else@example.com",
          category: "identity_docs",
        },
      }),
      mismatchResponse,
      () => assert.fail("onboarding token must not upload for another email"),
    );
    assert.equal(mismatchResponse.statusCode, 403);

    const categoryResponse = createResponse();
    await providerOnboardingAuth(
      onboardingRequest({
        headers: { authorization: `Bearer ${token}` },
        baseUrl: "/api/v1/file",
        method: "POST",
        path: "/provider@example.com/productImages",
        params: {
          email: "provider@example.com",
          category: "productImages",
        },
      }),
      categoryResponse,
      () => assert.fail("onboarding token must not upload non-onboarding files"),
    );
    assert.equal(categoryResponse.statusCode, 403);
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("general authentication rejects provider onboarding tokens", async () => {
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";

  try {
    const token = createProviderOnboardingToken(provider);
    const response = createResponse();
    let nextCalled = false;

    await authMiddleware(
      { headers: { authorization: `Bearer ${token}` } },
      response,
      () => {
        nextCalled = true;
      },
    );

    assert.equal(response.statusCode, 403);
    assert.equal(nextCalled, false);
  } finally {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("standard provider access tokens remain usable on onboarding routes", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFindById = Provider.findById;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";
  Provider.findById = async () => provider;

  try {
    const token = jwt.sign(
      { id: provider._id, role: "provider", email: provider.email },
      process.env.JWT_SECRET,
    );
    let nextCalled = false;

    await providerOnboardingAuth(
      onboardingRequest({
        headers: { authorization: `Bearer ${token}` },
        method: "PATCH",
        path: "/profile-details",
      }),
      createResponse(),
      () => {
        nextCalled = true;
      },
    );

    assert.equal(nextCalled, true);
  } finally {
    Provider.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});
