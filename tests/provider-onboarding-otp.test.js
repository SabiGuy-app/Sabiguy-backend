const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

const emailVerification = require("../src/config/emailVerification");
emailVerification.sendWelcomeEmail = async () => {};
emailVerification.sendEmailOtp = async () => {};

const identityService = require("../src/services/identity.service");
identityService.findEmailProfiles = async () => [];

const adminNotification = require("../src/services/adminNotification.service");
adminNotification.notifyAdminTeam = async () => {};

const Provider = require("../models/ServiceProvider");
const authController = require("../src/modules/auth/auth.controller");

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

test("provider email OTP verification returns a scoped onboarding token", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalBuyerFindOne = require("../models/ServiceUser").findOne;
  const originalProviderFindOne = Provider.findOne;
  process.env.JWT_SECRET = "test-provider-onboarding-secret";

  const provider = {
    _id: "provider-id",
    email: "provider@example.com",
    role: "provider",
    otp: "123456",
    otpExpiresAt: new Date(Date.now() + 60_000),
    emailVerified: true,
    kycLevel: 2,
    authMethods: [],
    async save() {},
  };
  require("../models/ServiceUser").findOne = async () => null;
  Provider.findOne = async () => provider;

  try {
    const response = createResponse();
    await authController.verifyEmail({ body: { otp: "123456" } }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.token, response.body.onboardingToken);
    assert.equal(provider.kycLevel, 2);

    const claims = jwt.verify(response.body.onboardingToken, process.env.JWT_SECRET, {
      audience: "provider-onboarding",
    });
    assert.equal(claims.tokenUse, "provider-onboarding");
    assert.equal(claims.role, "provider");
    assert.ok(claims.scope.includes("provider:job-service"));
    assert.ok(!claims.scope.includes("provider:profile-details"));
  } finally {
    require("../models/ServiceUser").findOne = originalBuyerFindOne;
    Provider.findOne = originalProviderFindOne;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});

test("provider registration sends an OTP without issuing an access token", async () => {
  const originalFindOne = Provider.findOne;
  const originalSave = Provider.prototype.save;
  Provider.findOne = async () => null;
  Provider.prototype.save = async () => {};

  try {
    const response = createResponse();
    await authController.registerProvider(
      {
        body: { email: "new-provider@example.com", fullName: "New Provider" },
        get: () => "",
      },
      response,
    );

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.provider.email, "new-provider@example.com");
    assert.match(response.body.message, /OTP sent to email/);
    assert.equal(response.body.token, undefined);
  } finally {
    Provider.findOne = originalFindOne;
    Provider.prototype.save = originalSave;
  }
});
