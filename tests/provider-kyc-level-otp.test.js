const test = require("node:test");
const assert = require("node:assert/strict");

const emailVerification = require("../src/config/emailVerification");
let sentOtp;
let sendOtpBehavior = async (email, otp) => {
  sentOtp = { email, otp };
};
emailVerification.sendEmailOtp = (...args) => sendOtpBehavior(...args);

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

const installProvider = (provider) => {
  const originalFindOne = Provider.findOne;
  Provider.findOne = () => ({ select: async () => provider });
  return () => {
    Provider.findOne = originalFindOne;
  };
};

test("getKycLevel emails an OTP to providers at KYC level 1 or 2", async () => {
  const originalSendOtpBehavior = sendOtpBehavior;
  const provider = {
    email: "provider@example.com",
    kycLevel: 2,
    kycCompleted: false,
    kycVerified: false,
    isActive: true,
    isDeleted: false,
    async save() {},
  };
  const restoreProvider = installProvider(provider);
  sendOtpBehavior = async (email, otp) => {
    sentOtp = { email, otp };
  };
  sentOtp = null;

  try {
    const response = createResponse();
    await providerController.getKycLevel(
      { body: { email: " PROVIDER@example.com " } },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data.otpSent, true);
    assert.equal(response.body.data.kycLevel, 2);
    assert.deepEqual(sentOtp, { email: provider.email, otp: provider.otp });
    assert.match(provider.otp, /^\d{6}$/);
    assert.ok(provider.otpExpiresAt > new Date());
  } finally {
    restoreProvider();
    sendOtpBehavior = originalSendOtpBehavior;
  }
});

test("getKycLevel does not send an OTP to providers outside KYC levels 1 and 2", async () => {
  const originalSendOtpBehavior = sendOtpBehavior;
  const provider = {
    email: "provider@example.com",
    kycLevel: 3,
    kycCompleted: true,
    kycVerified: false,
    isActive: true,
    isDeleted: false,
    async save() {
      assert.fail("provider should not be updated");
    },
  };
  const restoreProvider = installProvider(provider);
  sendOtpBehavior = async () => {
    assert.fail("OTP should not be sent");
  };

  try {
    const response = createResponse();
    await providerController.getKycLevel(
      { body: { email: provider.email } },
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data.otpSent, false);
    assert.equal(response.body.data.kycLevel, 3);
  } finally {
    restoreProvider();
    sendOtpBehavior = originalSendOtpBehavior;
  }
});

test("getKycLevel rate limits repeat OTP requests for the same provider", async () => {
  const originalSendOtpBehavior = sendOtpBehavior;
  const provider = {
    email: "provider@example.com",
    kycLevel: 1,
    lastVerificationOtpSentAt: new Date(Date.now() - 30_000),
    isActive: true,
    isDeleted: false,
  };
  const restoreProvider = installProvider(provider);
  sendOtpBehavior = async () => {
    assert.fail("OTP should not be sent during the cooldown");
  };

  try {
    const response = createResponse();
    await providerController.getKycLevel(
      { body: { email: provider.email } },
      response,
    );

    assert.equal(response.statusCode, 429);
  } finally {
    restoreProvider();
    sendOtpBehavior = originalSendOtpBehavior;
  }
});
