const express = require("express");
const rateLimit = require("express-rate-limit");
const {
  providerOnboardingAuth,
} = require("../../../middleware/providerOnboardingAuth");
const kycController = require("./kyc.controller");

const router = express.Router();
const ninVerificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many NIN verification requests, please try again later." },
});

/**
 * @swagger
 * /api/v1/kyc/nin:
 *   post:
 *     summary: Verify the authenticated buyer, provider, or business owner's NIN with Dojah
 *     tags: [KYC]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [nin]
 *             properties:
 *               nin:
 *                 type: string
 *                 pattern: '^\\d{11}$'
 *                 example: '70123456789'
 *     responses:
 *       200:
 *         description: NIN verified successfully
 *       400:
 *         description: Invalid NIN format
 *       422:
 *         description: Dojah details were saved, but the name does not match; use the reverify endpoint
 *       409:
 *         description: NIN details already exist or verification is in progress
 *       503:
 *         description: Dojah credentials are not configured
 */
router.post(
  "/nin",
  providerOnboardingAuth,
  ninVerificationLimiter,
  kycController.verifyNin,
);

/**
 * @swagger
 * /api/v1/kyc/nin/reverify:
 *   post:
 *     summary: Recheck saved NIN names against the authenticated account profile
 *     description: Uses the saved Dojah response and does not call Dojah. Two failed checks are allowed.
 *     tags: [KYC]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: NIN name matches and the account is verified
 *       422:
 *         description: Name does not match; one recheck remains
 *       423:
 *         description: Recheck limit reached; contact customer support
 *       409:
 *         description: NIN has not been submitted yet
 */
router.post(
  "/nin/reverify",
  providerOnboardingAuth,
  ninVerificationLimiter,
  kycController.reverifyNin,
);

module.exports = router;
