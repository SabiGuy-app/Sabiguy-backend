const express = require("express");
const router = express.Router();
const rateLimit = require("express-rate-limit");
const authMiddleware = require("../../../middleware/authMiddleware");
const AdminController = require("./admin.controller");
const onlyRole = require("../../../middleware/roleMiddleware");
const AdminWalletFundingController = require("../wallet/adminWalletFunding.controller");
const ProductOrderController = require("../products/productOrder.controller");

const adminCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many requests, please try again later." },
});

const adminAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many authentication requests, please try again later.",
  },
});

const adminVerifyKycLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many KYC verification requests, please try again later.",
  },
});

const adminPaymentVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many payment verification requests, please try again later.",
  },
});

/**
 * @swagger
 * tags:
 *   name: Admins
 *   description: Admin endpoints
 */

/**
 * @swagger
 * /api/v1/admin/create:
 *   post:
 *     summary: Create admin account
 *     tags: [Admins]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *               - fullName
 *             properties:
 *               email:
 *                 type: string
 *                 example: "admin@example.com"
 *               password:
 *                 type: string
 *                 example: "StrongPassword123"
 *               fullName:
 *                 type: string
 *                 example: "Jane Admin"
 *     responses:
 *       201:
 *         description: Admin created successfully
 *       400:
 *         description: Invalid payload
 *       403:
 *         description: Admin access required
 */
router.post(
  "/create",
  adminCreateLimiter,
  adminAuthLimiter,
  AdminController.createAdmin,
);

/**
 * @swagger
 * /api/v1/admin/invitations:
 *   post:
 *     summary: Invite an admin
 *     description: Sends an email invitation to create an admin account with the selected role. Requires a super admin.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, adminRole]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: "verification@example.com"
 *               adminRole:
 *                 type: string
 *                 enum: [super_admin, verification_admin, operations_admin, support_admin, finance_admin]
 *                 example: verification_admin
 *               fullName:
 *                 type: string
 *                 example: "Jane Admin"
 *     responses:
 *       201:
 *         description: Admin invitation sent
 *       400:
 *         description: Email or admin role is invalid
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Super admin access required
 *       409:
 *         description: Email is already in use or the super admin limit is reached
 *       500:
 *         description: Invitation could not be sent
 */
router.post("/invitations", adminAuthLimiter, authMiddleware, onlyRole("admin"), AdminController.inviteAdmin);

/**
 * @swagger
 * /api/v1/admin/emails/send:
 *   post:
 *     summary: Send a supported email template to one or more recipients
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [emails, template]
 *             properties:
 *               emails:
 *                 oneOf:
 *                   - type: string
 *                     format: email
 *                   - type: array
 *                     maxItems: 100
 *                     items:
 *                       type: string
 *                       format: email
 *               template:
 *                 type: string
 *                 enum: [NinVerificationMail, CompleteKycMail, AddServicesAndProductsMail, CustomReminderMail]
 *               firstName:
 *                 type: string
 *                 example: Ada
 *               senderName:
 *                 type: string
 *                 maxLength: 80
 *                 description: Required for CustomReminderMail; also used as the sender display name.
 *                 example: Queen
 *               body:
 *                 type: string
 *                 description: Required for CustomReminderMail. Use 1-4 non-empty lines, each up to 250 characters.
 *                 example: |-
 *                   Please add the services you offer and their prices.
 *                   If applicable, add your products and prices too.
 *     responses:
 *       200:
 *         description: Delivery result for each recipient
 *       400:
 *         description: Invalid recipients or unsupported template
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 */
router.post("/emails/send", adminAuthLimiter, authMiddleware, onlyRole("admin"), AdminController.sendCampaignEmail);

/**
 * @swagger
 * /api/v1/admin/emails/send:
 *   get:
 *     summary: List email sends made through the admin email endpoint
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *       - in: query
 *         name: email
 *         schema:
 *           type: string
 *           format: email
 *       - in: query
 *         name: template
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [pending, sent, failed]
 *     responses:
 *       200:
 *         description: Paginated email send history
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 */
router.get("/emails/send", adminAuthLimiter, authMiddleware, onlyRole("admin"), AdminController.getCampaignEmailLogs);

/**
 * @swagger
 * /api/v1/admin/emails/{emailLogId}:
 *   get:
 *     summary: Get details for one admin email send
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: emailLogId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Email send details
 *       400:
 *         description: Invalid history record ID
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       404:
 *         description: History record not found
 */
router.get("/emails/:emailLogId", adminAuthLimiter, authMiddleware, onlyRole("admin"), AdminController.getCampaignEmailLog);

/**
 * @swagger
 * /api/v1/admin/invitations/accept:
 *   post:
 *     summary: Accept an admin invitation
 *     description: Uses the invitation token from the email to set the admin password and activate the account.
 *     tags: [Admins]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, password]
 *             properties:
 *               token:
 *                 type: string
 *                 example: "invitation-token-from-email"
 *               password:
 *                 type: string
 *                 minLength: 8
 *                 example: "StrongPassword123"
 *               fullName:
 *                 type: string
 *                 example: "Jane Admin"
 *     responses:
 *       200:
 *         description: Invitation accepted; admin can log in
 *       400:
 *         description: Invitation token is invalid or expired, or password is too short
 *       500:
 *         description: Invitation could not be accepted
 */
router.post("/invitations/accept", adminAuthLimiter, AdminController.acceptAdminInvitation);

/**
 * @swagger
 * /api/v1/admin/{bookingId}/delete-booking:
 *   delete:
 *     summary: Delete booking
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: bookingId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *           example: "booking123"
 *     responses:
 *       200:
 *         description: Booking deleted successfully
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Booking not found
 */

router.delete(
  "/:bookingId/delete-booking",
  authMiddleware,
  onlyRole("admin"),
  AdminController.deleteBooking,
);

/**
 * @swagger
 * /api/v1/admin/bookings/{bookingId}/payment/verify:
 *   patch:
 *     summary: Verify and reconcile a booking payment
 *     description: Verifies the payment with Paystack and reconciles the booking and escrow, including bookings that expired before verification completed.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *         description: Booking ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *                 example: "Customer paid on Paystack but callback never completed"
 *               reference:
 *                 type: string
 *                 example: "PAY_1784037255021_JDTLLA"
 *                 description: Optional Paystack transaction reference
 *     responses:
 *       200:
 *         description: Payment verified with Paystack and booking reconciled to paid escrow
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Booking or payment reference not found
 */
router.patch(
  "/bookings/:bookingId/payment/verify",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminPaymentVerifyLimiter,
  AdminController.verifyPayment,
);

/**
 * @swagger
 * /api/v1/admin/withdrawals/{reference}/reconcile:
 *   post:
 *     summary: Reconcile an unresolved wallet withdrawal
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Withdrawal status reconciled with Paystack
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Withdrawal could not be reconciled
 */
router.post(
  "/withdrawals/:reference/reconcile",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminPaymentVerifyLimiter,
  AdminController.reconcileWithdrawal,
);

/**
 * @swagger
 * /api/v1/admin/login:
 *   post:
 *     summary: Admin login
 *     tags: [Admins]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 example: "admin@example.com"
 *               password:
 *                 type: string
 *                 example: "StrongPassword123"
 *     responses:
 *       200:
 *         description: Login successful
 *       400:
 *         description: Invalid credentials
 *       403:
 *         description: Email not verified
 */
router.post("/login", adminAuthLimiter, AdminController.loginAdmin);

/**
 * @swagger
 * /api/v1/admin/dashboard/stats:
 *   get:
 *     summary: Get admin dashboard statistics
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Dashboard statistics retrieved successfully
 *       403:
 *         description: Admin access required
 */
router.get(
  "/dashboard/stats",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.getDashboardStats,
);

/**
 * @swagger
 * /api/v1/admin/online-providers:
 *   get:
 *     summary: Get online providers
 *     description: Returns providers whose location was updated within the configured freshness window and includes their latest current location.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           example: 1
 *         description: Page number
 *       - name: limit
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           example: 20
 *         description: Items per page
 *     responses:
 *       200:
 *         description: Online providers retrieved successfully
 *       500:
 *         description: Server error
 */
router.get(
  "/online-providers",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getOnlineProviders,
);

/**
 * @swagger
 * /api/v1/admin/bookings/{bookingId}/approve-cancellation:
 *   patch:
 *     summary: Approve a booking cancellation
 *     description: Approves a pending cancellation request, cancels the booking, credits the refund to the buyer's wallet, and sends a separate message to each party.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *         description: Booking ID with a pending cancellation request
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - buyerMessage
 *               - providerMessage
 *             properties:
 *               buyerMessage:
 *                 type: string
 *                 example: Your cancellation is approved. The refund has been credited to your wallet.
 *               providerMessage:
 *                 type: string
 *                 example: This booking has been cancelled following an approved request.
 *     responses:
 *       200:
 *         description: Cancellation approved and refund credited to the buyer's wallet
 *       400:
 *         description: Missing messages or invalid refund amount
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Pending cancellation request not found
 *       500:
 *         description: Failed to approve cancellation
 */
router.patch(
  "/bookings/:bookingId/approve-cancellation",
  authMiddleware,
  onlyRole("admin"),
  AdminController.approveBookingCancellation,
);

/**
 * @swagger
 * /api/v1/admin/bookings/{bookingId}/reject-cancellation:
 *   patch:
 *     summary: Reject a booking cancellation
 *     description: Rejects a pending cancellation request and restores the booking's previous status.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [buyerMessage, providerMessage]
 *             properties:
 *               buyerMessage:
 *                 type: string
 *               providerMessage:
 *                 type: string
 *     responses:
 *       200:
 *         description: Cancellation rejected and booking restored
 *       400:
 *         description: Missing messages
 *       404:
 *         description: Pending cancellation request not found
 *       409:
 *         description: Previous booking status is unavailable
 */
router.patch(
  "/bookings/:bookingId/reject-cancellation",
  authMiddleware,
  onlyRole("admin"),
  AdminController.rejectBookingCancellation,
);

/**
 * @swagger
 * /api/v1/admin/providers/by-service:
 *   get:
 *     summary: Get providers by job service
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: service
 *         required: true
 *         schema:
 *           type: string
 *         description: Exact provider job service name, matched without case sensitivity
 *         example: Plumbing
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Providers retrieved successfully
 *       400:
 *         description: Missing service query parameter
 *       403:
 *         description: Admin access required
 */
router.get(
  "/providers/by-service",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getProvidersByJobService,
);

/**
 * @swagger
 * /api/v1/admin/businesses/by-category:
 *   get:
 *     summary: Get businesses by category
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: businessCategory
 *         required: true
 *         schema:
 *           type: string
 *         description: Exact business category, matched without case sensitivity
 *         example: Catering
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Businesses retrieved successfully
 *       400:
 *         description: Missing businessCategory query parameter
 *       403:
 *         description: Admin access required
 */
router.get(
  "/businesses/by-category",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getBusinessesByCategory,
);

/**
 * @swagger
 * /api/v1/admin/online-buyers:
 *   get:
 *     summary: Get online buyers
 *     description: Returns buyers whose location was updated within the configured freshness window and includes their latest current location.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           example: 1
 *         description: Page number
 *       - name: limit
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           example: 20
 *         description: Items per page
 *     responses:
 *       200:
 *         description: Online buyers retrieved successfully
 *       500:
 *         description: Server error
 */
router.get(
  "/online-buyers",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getOnlineBuyers,
);

/**
 * @swagger
 * /api/v1/admin/online-business:
 *   get:
 *     summary: Get online businesses
 *     description: Returns active businesses whose location was updated within the configured online window. Results are sorted by most recent location update.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *         description: Page number
 *       - name: limit
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *         description: Number of businesses per page (maximum 100)
 *     responses:
 *       200:
 *         description: Online businesses retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 count:
 *                   type: integer
 *                   description: Number of businesses on this page
 *                 total:
 *                   type: integer
 *                   description: Total number of matching businesses
 *                 page:
 *                   type: integer
 *                 totalPages:
 *                   type: integer
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       _id:
 *                         type: string
 *                       fullName:
 *                         type: string
 *                       BusinessName:
 *                         type: string
 *                       email:
 *                         type: string
 *                         format: email
 *                       phoneNumber:
 *                         type: string
 *                       online:
 *                         type: boolean
 *                         example: true
 *                       locationFresh:
 *                         type: boolean
 *                         example: true
 *                       locationAgeMinutes:
 *                         type: integer
 *                         nullable: true
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Server error
 * /api/v1/admin/online-businesses:
 *   get:
 *     summary: Get online businesses
 *     description: Alias for GET /api/v1/admin/online-business.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *         description: Page number
 *       - name: limit
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *         description: Number of businesses per page (maximum 100)
 *     responses:
 *       200:
 *         description: Online businesses retrieved successfully
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Server error
 */
router.get(
  "/online-business",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getOnlineBusiness,
);

router.get(
  "/online-businesses",
  authMiddleware,
  onlyRole("admin"),
  AdminController.getOnlineBusiness,
);

/**
 * @swagger
 * /api/v1/admin/platform-fee-report:
 *   get:
 *     summary: Get platform fee report for dashboard
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         required: false
 *         schema:
 *           type: string
 *         description: Optional booking status filter
 *       - in: query
 *         name: page
 *         required: false
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         required: false
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: Platform fee report retrieved successfully
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Server error
 */
router.get(
  "/platform-fee-report",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.getPlatformFeeReport,
);

/**
 * @swagger
 * /api/v1/admin/platform-balance:
 *   get:
 *     summary: Get platform wallet balance
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Platform balance retrieved successfully
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Server error
 */
router.get(
  "/platform-balance",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.getPlatformBalance,
);

/**
 * @swagger
 * /api/v1/admin/user-wallet-balances:
 *   get:
 *     summary: Fetch customer wallet balances
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: email
 *         schema: { type: string, format: email }
 *       - in: query
 *         name: userId
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *     responses:
 *       200:
 *         description: Wallet balance or paginated wallet list
 *       400:
 *         description: Invalid filters
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       404:
 *         description: User or wallet not found
 */
router.get(
  "/user-wallet-balances",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.getUserWalletBalances,
);

/**
 * @swagger
 * /api/v1/admin/user-wallet-balances/clear:
 *   post:
 *     summary: Clear one or more customer wallets by email
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               emails:
 *                 type: array
 *                 maxItems: 100
 *                 items:
 *                   type: string
 *                   format: email
 *             example:
 *               emails: ["user@example.com", "provider@example.com"]
 *     responses:
 *       200:
 *         description: Per-email wallet clearing results
 *       400:
 *         description: Invalid email input
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Wallet clearing failed
 */
router.post(
  "/user-wallet-balances/clear",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.clearUserWallets,
);

/**
 * @swagger
 * /api/v1/admin/users/{userType}/{userId}/deactivate:
 *   patch:
 *     summary: Deactivate or activate a user
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [buyer, provider, businessOwner, admin]
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isActive:
 *                 type: boolean
 *                 example: false
 *     responses:
 *       200:
 *         description: User status updated
 *       403:
 *         description: Admin access required
 *       404:
 *         description: User not found
 */
router.patch(
  "/users/:userType/:userId/deactivate",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.deactivateUser,
);

/**
 * @swagger
 * /api/v1/admin/users/{userType}/{userId}:
 *   delete:
 *     summary: Soft or hard delete a user
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [buyer, provider, admin]
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: mode
 *         required: false
 *         schema:
 *           type: string
 *           enum: [soft, hard]
 *         description: Deletion mode (default soft)
 *     responses:
 *       200:
 *         description: User deleted
 *       403:
 *         description: Admin access required
 *       404:
 *         description: User not found
 */
router.delete(
  "/users/:userType/:userId",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.deleteUser,
);

/**
 * @swagger
 * /api/v1/admin/deleted-accounts:
 *   get:
 *     summary: List deleted accounts (buyers/providers/businesses/admins)
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: userType
 *         required: false
 *         schema:
 *           type: string
 *           enum: [buyer, provider, businessOwner, admin]
 *       - in: query
 *         name: email
 *         required: false
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         required: false
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         required: false
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: Deleted accounts
 *       403:
 *         description: Admin access required
 */
router.get(
  "/deleted-accounts",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminController.getDeletedAccounts,
);

/**
 * @swagger
 * /api/v1/admin/providers/{providerId}/kyc/verify:
 *   patch:
 *     summary: Verify provider KYC and enable availability
 *     description: Verifies the provider's KYC and turns on account availability.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: providerId
 *         required: true
 *         schema:
 *           type: string
 *         description: Provider ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *                 example: "Verified documents and identity"
 *     responses:
 *       200:
 *         description: KYC verified and provider availability enabled
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Provider not found
 */
router.patch(
  "/providers/:providerId/kyc/verify",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminVerifyKycLimiter,
  AdminController.verifyKyc,
);

/**
 * @swagger
 * /api/v1/admin/buyers/{buyerId}/kyc/verify:
 *   patch:
 *     summary: Verify buyer KYC
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: buyerId
 *         required: true
 *         schema:
 *           type: string
 *         description: Buyer ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *                 example: "Verified buyer NIN details"
 *     responses:
 *       200:
 *         description: Buyer KYC verified successfully
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Buyer not found
 */
router.patch(
  "/buyers/:buyerId/kyc/verify",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminVerifyKycLimiter,
  AdminController.verifyBuyerKyc,
);

/**
 * @swagger
 * /api/v1/admin/businesses/{businessId}/kyc/verify:
 *   patch:
 *     summary: Verify business KYC and enable availability
 *     description: Verifies the business's KYC and turns on account availability.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: businessId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: Business ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *                 example: "Verified business registration documents"
 *     responses:
 *       200:
 *         description: KYC verified and business availability enabled
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Business not found
 */
router.patch(
  "/businesses/:businessId/kyc/verify",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminVerifyKycLimiter,
  AdminController.verifyBusinessKyc,
);

/**
 * @swagger
 * /api/v1/admin/providers/{providerId}/kyc/dispute:
 *   patch:
 *     summary: Reject/dispute provider KYC
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: providerId
 *         required: true
 *         schema:
 *           type: string
 *         description: Provider ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - reason
 *             properties:
 *               reason:
 *                 type: string
 *                 example: "Documents do not match identity requirements"
 *               note:
 *                 type: string
 *                 example: "Please resubmit with clearer images"
 *     responses:
 *       200:
 *         description: KYC disputed successfully
 *       400:
 *         description: Missing required fields
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Provider not found
 */
router.patch(
  "/providers/:providerId/kyc/dispute",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminVerifyKycLimiter,
  AdminController.disputeKyc,
);

/**
 * @swagger
 * /api/v1/admin/businesses/{businessId}/kyc/dispute:
 *   patch:
 *     summary: Reject/dispute business KYC
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: businessId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: Business ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - reason
 *             properties:
 *               reason:
 *                 type: string
 *                 example: "CAC documents could not be verified"
 *               note:
 *                 type: string
 *                 example: "Please resubmit a clearer copy of the registration documents"
 *     responses:
 *       200:
 *         description: Business KYC disputed successfully
 *       400:
 *         description: Missing required fields
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Business not found
 */
router.patch(
  "/businesses/:businessId/kyc/dispute",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  adminVerifyKycLimiter,
  AdminController.disputeBusinessKyc,
);

/**
 * @swagger
 * /api/v1/admin/wallet/funding-batches:
 *   post:
 *     summary: Create a Paystack checkout to fund one or more buyer wallets
 *     description: Creates one checkout for the sum of all per-buyer amounts. All buyers are validated before checkout and all wallets are credited together after verified payment.
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [entries, reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 example: Customer support wallet adjustment
 *               entries:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 50
 *                 description: Duplicate buyer emails are not allowed; amounts are in whole NGN.
 *                 items:
 *                   type: object
 *                   required: [email, amount]
 *                   properties:
 *                     email:
 *                       type: string
 *                       format: email
 *                     amount:
 *                       type: integer
 *                       description: Amount in whole naira
 *                       example: 5000
 *     responses:
 *       201:
 *         description: Checkout created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminWalletFundingBatchResponse'
 *       401:
 *         description: Authentication required
 *       400:
 *         description: Invalid email, amount, duplicate recipient, or missing reason
 *       403:
 *         description: Finance admin access required
 *       404:
 *         description: A buyer does not exist or is inactive
 *       429:
 *         description: Too many requests
 *       502:
 *         description: Paystack checkout initialization failed
 *       503:
 *         description: Paystack is not configured
 */
router.post(
  "/wallet/funding-batches",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminWalletFundingController.createBatch,
);

/**
 * @swagger
 * /api/v1/admin/wallet/funding-batches/paystack-callback:
 *   get:
 *     summary: Process the Paystack return for a wallet funding batch
 *     description: Paystack redirects the payer here after checkout. The backend verifies the payment and redirects to FRONTEND_URL with walletFundingReference and walletFundingStatus query parameters. This route does not require a bearer token.
 *     tags: [Admins]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: reference
 *         required: true
 *         schema:
 *           type: string
 *         description: Paystack transaction reference
 *     responses:
 *       200:
 *         description: Payment verified when FRONTEND_URL is not configured
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 reference:
 *                   type: string
 *                 status:
 *                   type: string
 *       202:
 *         description: Payment is not yet confirmed when FRONTEND_URL is not configured
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 reference:
 *                   type: string
 *                 status:
 *                   type: string
 *       303:
 *         description: Redirect to FRONTEND_URL with the batch reference and status
 *         headers:
 *           Location:
 *             schema:
 *               type: string
 *               format: uri
 *       400:
 *         description: Paystack reference is missing
 *       404:
 *         description: Funding batch was not found
 */
router.get(
  "/wallet/funding-batches/paystack-callback",
  AdminWalletFundingController.paystackCallback,
);

/**
 * @swagger
 * /api/v1/admin/wallet/funding-batches/{reference}:
 *   get:
 *     summary: Get the status of an admin wallet funding batch
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Current payment and credit status
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminWalletFundingBatchResponse'
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Finance admin access required
 *       404:
 *         description: Funding batch was not found
 */
router.get(
  "/wallet/funding-batches/:reference",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminWalletFundingController.getBatchStatus,
);

/**
 * @swagger
 * /api/v1/admin/wallet/funding-batches/{reference}/verify:
 *   post:
 *     summary: Verify Paystack payment and credit the buyer wallets
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: reference
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Payment verified and all buyer wallets credited
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminWalletFundingBatchResponse'
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Finance admin access required
 *       404:
 *         description: Funding batch was not found
 *       409:
 *         description: Payment has not succeeded or batch cannot be verified
 *       429:
 *         description: Too many verification requests
 *       502:
 *         description: Paystack could not verify the payment
 */
router.post(
  "/wallet/funding-batches/:reference/verify",
  adminPaymentVerifyLimiter,
  authMiddleware,
  onlyRole("admin"),
  AdminWalletFundingController.verifyBatch,
);

/**
 * @swagger
 * /api/v1/admin/product-orders:
 *   get:
 *     summary: List all product orders for admin review
 *     tags: [Admins]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         description: Optional order lifecycle status filter
 *         schema:
 *           type: string
 *           enum: [pending_payment, paid, processing, shipped, ready_for_pickup, delivered, disputed, completed]
 *       - in: query
 *         name: fulfillmentType
 *         description: Optional fulfillment method filter
 *         schema: { type: string, enum: [delivery, pickup] }
 *       - in: query
 *         name: sellerType
 *         description: Optional seller account type filter
 *         schema: { type: string, enum: [provider, business] }
 *       - in: query
 *         name: paymentMethod
 *         description: Optional payment method filter
 *         schema: { type: string, enum: [paystack, wallet] }
 *       - in: query
 *         name: buyerId
 *         description: Filter by buyer account ID
 *         schema: { type: string }
 *       - in: query
 *         name: sellerId
 *         description: Filter by seller account ID
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         description: Case-insensitive search by order number
 *         schema: { type: string }
 *       - in: query
 *         name: fromDate
 *         description: Include orders created at or after this ISO 8601 date/time
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: toDate
 *         description: Include orders created at or before this ISO 8601 date/time
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *     responses:
 *       200:
 *         description: Paginated product orders across all buyers and sellers
 *       400:
 *         description: Invalid filter value or date range
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin account required
 */
router.get(
  "/product-orders",
  adminAuthLimiter,
  authMiddleware,
  onlyRole("admin"),
  ProductOrderController.getAllOrdersForAdmin,
);

module.exports = router;
