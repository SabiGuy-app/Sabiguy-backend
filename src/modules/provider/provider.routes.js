const express = require('express');
const router = express.Router();
const authMiddleware = require('../../../middleware/authMiddleware');
const onlyRole = require('../../../middleware/roleMiddleware');
const {
  providerOnboardingAuth,
} = require('../../../middleware/providerOnboardingAuth');
const ProviderController = require('./provider.controller');
const { readLimiter } = require('../../../middleware/rateLimiter');
const rateLimit = require('express-rate-limit');

const kycLevelLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many requests, please try again later.' },
});

const providerUpdateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many requests, please try again later.' },
});

/**
 * @swagger
 * tags:
 *   name: Provider
 *   description: Endpoints for provider profile, onboarding, jobs, bookings, and payouts
 */

/**
 * @swagger
 * /api/v1/provider/nearby:
 *   post:
 *     summary: Find nearby providers and businesses
 *     description: >-
 *       Public lookup for active, non-deleted providers and businesses that
 *       have a saved location. Providers whose job.service is "transport" and
 *       businesses categorized as Transport & Logistics are excluded. Results
 *       are ordered nearest first and limited to a 50 km
 *       straight-line radius. Accounts are returned regardless of availability
 *       or online status; the online field uses the same freshness rules as the
 *       general booking search. Exact coordinates are not returned.
 *     tags: [Provider]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [latitude, longitude]
 *             properties:
 *               latitude: { type: number, minimum: -90, maximum: 90, example: 6.5244 }
 *               longitude: { type: number, minimum: -180, maximum: 180, example: 3.3792 }
 *     responses:
 *       200:
 *         description: Nearby providers and businesses with distance in kilometers and pagination metadata
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [success, count, data, pagination, radiusKm]
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 count: { type: integer, example: 2 }
 *                 radiusKm: { type: number, example: 50 }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [id, accountType, distanceKm, online]
 *                     properties:
 *                       id: { type: string }
 *                       accountType: { type: string, enum: [provider, business] }
 *                       providerAccountType: { type: string, nullable: true, description: Present for provider accounts }
 *                       fullName: { type: string, nullable: true }
 *                       BusinessName: { type: string, nullable: true }
 *                       profilePicture: { type: string, nullable: true }
 *                       rating: { type: object }
 *                       services: { type: array, items: { type: object } }
 *                       jobs: { type: array, items: { type: object } }
 *                       businessCategory: { type: string, nullable: true, description: Present for business accounts }
 *                       distanceKm: { type: number, example: 2.45 }
 *                       online: { type: boolean, description: Providers require availability enabled and a fresh location heartbeat; businesses require a fresh location heartbeat. }
 *                 pagination:
 *                   type: object
 *                   required: [page, limit, total, totalPages]
 *                   properties:
 *                     page: { type: integer, example: 1 }
 *                     limit: { type: integer, example: 20 }
 *                     total: { type: integer, example: 2 }
 *                     totalPages: { type: integer, example: 1 }
 *       400:
 *         description: Invalid latitude or longitude
 *       429:
 *         description: Request rate limit exceeded
 *       500:
 *         description: Nearby provider lookup failed
 */
router.post('/nearby', readLimiter, ProviderController.getNearbyProviders);

/**
 * @swagger
 * /api/v1/provider/account-type:
 *   post:
 *     summary: Update provider account type
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - accountType
 *             properties:
 *               accountType:
 *                 type: string
 *                 example: personal
 *     responses:
 *       200:
 *         description: Account type updated successfully
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post('/account-type', authMiddleware, ProviderController.AccountType);

/**
 * @swagger
 * /api/v1/provider:
 *   post:
 *     summary: Update provider personal profile information
 *     description: Accepts a normal provider access token or the limited onboarding token.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               gender:
 *                 type: string
 *                 example: "female"
 *               city:
 *                 type: string
 *                 example: "Lagos"
 *               address:
 *                 type: string
 *                 example: "12 Opebi Street, Ikeja"
 *               ninSlip:
 *                 type: string
 *                 example: "https://cdn.com/nin-slip.jpg"
 *               imageUrl:
 *                 type: string
 *                 example: "https://cdn.com/profile.jpg"
 *                 description: Profile picture URL
 *     responses:
 *       200:
 *         description: Profile info updated successfully
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post(
  '/',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.ProfileInfo,
);

/**
 * @swagger
 * /api/v1/provider/profile-details:
 *   patch:
 *     summary: Update provider personal profile details
 *     description: Partially updates provider profile details. Accepts a normal provider access token or the limited onboarding token. KYC verification state is managed by the server; changing identity verification details invalidates existing verification.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               fullName:
 *                 type: string
 *                 example: "Ada Okafor"
 *               phoneNumber:
 *                 type: string
 *                 example: "+2348012345678"
 *               profilePicture:
 *                 type: string
 *                 example: "https://cdn.com/profile/ada.jpg"
 *               dateOfBirth:
 *                 type: string
 *                 format: date
 *                 example: "1995-06-15"
 *               gender:
 *                 type: string
 *                 example: "female"
 *               city:
 *                 type: string
 *                 example: "Lagos"
 *               address:
 *                 type: string
 *                 example: "12 Opebi Street, Ikeja"
 *               jobTitle:
 *                 type: string
 *                 example: "Hair stylist"
 *               nin:
 *                 type: string
 *                 example: "12345678901"
 *               ninImage:
 *                 type: string
 *                 example: "https://cdn.com/identity/nin.jpg"
 *               facialCapture:
 *                 type: string
 *                 example: "https://cdn.com/identity/face.jpg"
 *               ninVerified:
 *                 type: boolean
 *                 readOnly: true
 *               ninVerifiedAt:
 *                 type: string
 *                 format: date-time
 *                 readOnly: true
 *     responses:
 *       200:
 *         description: Provider profile updated successfully
 *       400:
 *         description: Empty or invalid profile details
 *       403:
 *         description: Provider access only, or account must be verified before updating the profile picture
 *       409:
 *         description: Phone number is already in use
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.patch(
  '/profile-details',
  providerUpdateLimiter,
  providerOnboardingAuth,
  onlyRole('provider'),
  ProviderController.updateProfileDetails,
);

/**
 * @swagger
 * /api/v1/provider/business:
 *   post:
 *     summary: Update provider business information
 *     description: Stores the provider business name, registration number, business address, and CAC file.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               BusinessName:
 *                 type: string
 *                 example: "Queen's Glam Studio"
 *               regNumber:
 *                 type: string
 *                 example: "RC-1234567"
 *               BusinessAddress:
 *                 type: string
 *                 example: "123 Allen Avenue, Ikeja, Lagos"
 *               cacFile:
 *                 type: string
 *                 example: "https://cloudstorage.com/cacfile.pdf"
 *     responses:
 *       200:
 *         description: Business info updated successfully
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post('/business', authMiddleware, ProviderController.BusinessInfo);

/**
 * @swagger
 * /api/v1/provider/job-service:
 *   post:
 *     summary: Add or update provider jobs, services, work visuals, and transport details
 *     description: |
 *       Updates the provider's `job` and/or `service` arrays. You can send either field or both.
 *       Also accepts `workVisuals` and transport profile fields in the same request.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               job:
 *                 type: array
 *                 description: List of jobs the provider offers
 *                 items:
 *                   type: object
 *                   properties:
 *                     service:
 *                       type: string
 *                       example: "Transport & Logistics or Beauty & Personal Care "
 *                     title:
 *                       type: string
 *                       example: "car driver"
 *               workVisuals:
 *                 type: array
 *                 description: Work visuals to attach to the provider profile
 *                 items:
 *                   type: object
 *                   properties:
 *                     pictures:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["https://cdn.com/work1.jpg"]
 *                     videos:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["https://cdn.com/demo1.mp4"]
 *               driverLicenseNumber:
 *                 type: string
 *                 example: "LAG-DRV-123456"
 *               vehicleProductionYear:
 *                 type: string
 *                 example: "2022"
 *               vehicleColor:
 *                 type: string
 *                 example: "Blue"
 *               vehicleRegNo:
 *                 type: string
 *                 example: "LND-482XY"
 *               vehicleName:
 *                 type: string
 *                 example: "Toyota Corolla"
 *     responses:
 *       200:
 *         description: Provider job/service info updated successfully
 *       400:
 *         description: Invalid payload (e.g., missing both job and service, or wrong array types)
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post(
  '/job-service',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.JobAndService,
);

/**
 * @swagger
 * /api/v1/provider/service-details:
 *   post:
 *     summary: Add or update provider service details
 *     description: Stores services, optional priced sub-services, experience, working days, business hours, and work visuals for the authenticated provider.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               service:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     serviceName:
 *                       type: string
 *                     description:
 *                       type: string
 *                       example: "Professional birthday photography services"
 *                     duration:
 *                       type: string
 *                     subServices:
 *                       type: array
 *                       items:
 *                         type: object
 *                         required: [subService]
 *                         properties:
 *                           subService:
 *                             type: string
 *                             example: "Children Birthday Photography"
 *                           duration:
 *                             type: string
 *                             example: "1 hour"
 *                           description:
 *                             type: string
 *                             example: "Bright children photography"
 *                           pricingModel:
 *                             type: object
 *                             properties:
 *                               walk_in:
 *                                 type: number
 *                               provider_address:
 *                                 type: number
 *                               customer_address:
 *                                 type: number
 *                     pricingModel:
 *                       type: object
 *                       properties:
 *                         walk_in:
 *                           type: number
 *                         provider_address:
 *                           type: number
 *                         customer_address:
 *                           type: number
 *                     fixedPrice:
 *                       type: number
 *               yearsOfExperience:
 *                 type: number
 *               availableDays:
 *                 type: array
 *                 items:
 *                   type: string
 *               businessHours:
 *                 type: object
 *                 properties:
 *                   start:
 *                     type: string
 *                   end:
 *                     type: string
 *               servicePlace:
 *                 type: array
 *                 description: Places where the provider offers services
 *                 items:
 *                   type: string
 *                 example: ["Provider's location", "Customer address"]
 *               workVisuals:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     pictures:
 *                       type: array
 *                       items:
 *                         type: string
 *                     videos:
 *                       type: array
 *                       items:
 *                         type: string
 *               businessAddress:
 *                 type: string
 *                 description: Provider's business address
 *                 example: "12 Allen Avenue, Ikeja"
 *               businessName:
 *                 type: string
 *                 description: Provider's business name
 *                 example: "SabiGuy Home Services"
 *               cacFile:
 *                 type: string
 *                 format: uri
 *                 description: URL of the provider's CAC document
 *                 example: "https://res.cloudinary.com/demo/raw/upload/v123456/cac.pdf"
 *     responses:
 *       200:
 *         description: Service details added successfully
 *       400:
 *         description: Invalid service details payload
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post(
  '/service-details',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.addServiceDetails,
);

/**
 * @swagger
 * /api/v1/provider/service-details:
 *   patch:
 *     summary: Update provider service details
 *     description: Updates only the submitted fields. If service is supplied, it replaces the provider's service list. Each service can contain multiple subServices with their own duration, description, and pricingModel.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               service:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     serviceName:
 *                       type: string
 *                     description:
 *                       type: string
 *                       example: "Professional birthday photography services"
 *                     duration:
 *                       type: string
 *                     subServices:
 *                       type: array
 *                       items:
 *                         type: object
 *                         required: [subService]
 *                         properties:
 *                           subService:
 *                             type: string
 *                             example: "Children Birthday Photography"
 *                           duration:
 *                             type: string
 *                             example: "1 hour"
 *                           description:
 *                             type: string
 *                             example: "Bright children photography"
 *                           pricingModel:
 *                             type: object
 *                             properties:
 *                               walk_in:
 *                                 type: number
 *                               provider_address:
 *                                 type: number
 *                               customer_address:
 *                                 type: number
 *                     pricingModel:
 *                       type: object
 *                       properties:
 *                         walk_in:
 *                           type: number
 *                         provider_address:
 *                           type: number
 *                         customer_address:
 *                           type: number
 *                     fixedPrice:
 *                       type: number
 *               yearsOfExperience:
 *                 type: number
 *               availableDays:
 *                 type: array
 *                 items:
 *                   type: string
 *               businessHours:
 *                 type: object
 *                 properties:
 *                   start:
 *                     type: string
 *                   end:
 *                     type: string
 *               servicePlace:
 *                 type: array
 *                 items:
 *                   type: string
 *               workVisuals:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     pictures:
 *                       type: array
 *                       items:
 *                         type: string
 *                     videos:
 *                       type: array
 *                       items:
 *                         type: string
 *               businessAddress:
 *                 type: string
 *               businessName:
 *                 type: string
 *               cacFile:
 *                 type: string
 *     responses:
 *       200:
 *         description: Service details updated successfully
 *       400:
 *         description: Invalid service details payload
 *       404:
 *         description: Provider not found
 */
router.patch(
  '/service-details',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.addServiceDetails,
);

/**
 * @swagger
 * /api/v1/provider/work-visuals:
 *   put:
 *     summary: Upload or update provider work visuals (images and videos)
 *     description: Replaces the provider's work visuals array with the supplied list.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               workVisuals:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     pictures:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["https://cdn.com/work1.jpg", "https://cdn.com/work2.jpg"]
 *                     videos:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["https://cdn.com/demo1.mp4"]
 *     responses:
 *       200:
 *         description: Work visuals updated successfully
 *       404:
 *         description: Provider not found
 *       400:
 *         description: Work visuals must be an array
 *       500:
 *         description: Server error
 */
router.put(
  '/work-visuals',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.updateWorkVisuals,
);

/**
 * @swagger
 * /api/v1/provider/bank-info:
 *   put:
 *     summary: Update provider bank details
 *     description: Stores the provider's payout account details directly on the profile.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               accountName:
 *                 type: string
 *                 example: "Queen Samuel"
 *               accountNumber:
 *                 type: string
 *                 example: "0123456789"
 *               bankName:
 *                 type: string
 *                 example: "Access Bank"
 *               bankCode:
 *                 type: string
 *                 example: "4444"
 *     responses:
 *       200:
 *         description: Bank info updated successfully
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.put('/bank-info', authMiddleware, ProviderController.BankInfo);

/**
 * @swagger
 * /api/v1/provider/profile-pic:
 *   put:
 *     summary: Update provider profile picture
 *     description: Updates only the provider's profile picture URL.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               imageUrl:
 *                 type: string
 *                 example: "https://cdn.com/profile/queen.jpg"
 *     responses:
 *       200:
 *         description: Profile picture updated successfully
 *       400:
 *         description: Image URL missing
 *       403:
 *         description: Account must be verified before updating the profile picture
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.put(
  '/profile-pic',
  providerUpdateLimiter,
  authMiddleware,
  ProviderController.editProfilePicture,
);

/**
 * @swagger
 * /api/v1/provider/facial-capture:
 *   post:
 *     summary: Add provider facial capture
 *     description: Adds a new facial capture URL for the provider.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               imageUrl:
 *                 type: string
 *                 example: "https://cdn.com/profile/queen.jpg"
 *     responses:
 *       200:
 *         description: Facial capture added successfully
 *       400:
 *         description: Image URL missing
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post(
  '/facial-capture',
  providerUpdateLimiter,
  providerOnboardingAuth,
  ProviderController.addFacialCapture,
);

/**
 * @swagger
 * /api/v1/provider/kyc-level:
 *   post:
 *     summary: Get provider KYC level
 *     description: Returns the provider KYC status and sends an email OTP when the provider is at KYC level 1 or 2. Verify the OTP through POST /api/v1/auth/email to receive the onboarding token.
 *     tags: [Provider]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 example: "provider@example.com"
 *     responses:
 *       200:
 *         description: KYC level fetched successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     kycLevel:
 *                       type: number
 *                       example: 2
 *                     kycCompleted:
 *                       type: boolean
 *                       example: false
 *                     kycVerified:
 *                       type: boolean
 *                       example: false
 *                     otpSent:
 *                       type: boolean
 *                       description: True when an OTP was sent because the provider is at KYC level 1 or 2.
 *       404:
 *         description: Provider not found
 *       403:
 *         description: Email does not match authenticated user
 *       429:
 *         description: Please wait before requesting another OTP
 *       400:
 *         description: Email is required
 *       500:
 *         description: Server error
 */
router.post('/kyc-level', kycLevelLimiter, ProviderController.getKycLevel);

/**
 * @swagger
 * /api/v1/provider/dashboard/stats:
 *   get:
 *     summary: Get provider dashboard statistics
 *     description: Returns booking counts, earnings breakdown, response time metrics, and peak-hour analysis.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [week, month, year]
 *           default: week
 *         description: Select the revenue chart range. The selected average response time uses 7 days for week, 30 days for month, and 3 months for year.
 *     responses:
 *       200:
 *         description: Dashboard statistics retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     totalBookings:
 *                       type: integer
 *                       example: 50
 *                     activeBookings:
 *                       type: integer
 *                       example: 5
 *                     completedBookings:
 *                       type: integer
 *                       example: 45
 *                     availableEarnings:
 *                       type: number
 *                       example: 400000
 *                     pendingEarnings:
 *                       type: number
 *                       example: 50000
 *                     bonusEarnings:
 *                       type: number
 *                       example: 12500
 *                     totalEarnings:
 *                       type: number
 *                       example: 450000
 *                     totalWithdrawals:
 *                       type: number
 *                       example: 100000
 *                     revenueOverview:
 *                       type: object
 *                       description: Revenue totals and chart series; chart contains the selected period and byPeriod contains daily week/month and monthly year breakdowns.
 *                     averageResponseTimeMinutes:
 *                       type: number
 *                       description: Average response time for the selected period.
 *                     averageResponseTimeByPeriodMinutes:
 *                       type: object
 *                     bookingsByDayOfWeek:
 *                       type: array
 *                     peakHourAnalysis:
 *                       type: object
 *       500:
 *         description: Server error
 */
router.get(
  '/dashboard/stats',
  authMiddleware,
  ProviderController.getDashboardStats,
);

/**
 * @swagger
 * /api/v1/provider/location:
 *   put:
 *     summary: Update provider location
 *     description: Updates the provider's current location and last location update timestamp.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - latitude
 *               - longitude
 *               - address
 *             properties:
 *               address:
 *                 type: string
 *                 example: Ikeja, Lagos
 *               latitude:
 *                 type: number
 *                 example: 6.5244
 *               longitude:
 *                 type: number
 *                 example: 3.3792
 *     responses:
 *       200:
 *         description: Location updated successfully
 *       400:
 *         description: Latitude and longitude required
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.put('/location', authMiddleware, ProviderController.updateLocation);

/**
 * @swagger
 * /api/v1/provider/all:
 *   get:
 *     summary: Get providers, optionally filtered by job service
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: service
 *         in: query
 *         required: false
 *         schema:
 *           type: string
 *         description: Exact, case-insensitive job.service value; use "all" or omit to list all providers
 *       - name: serviceName
 *         in: query
 *         schema:
 *           type: string
 *         description: Exact, case-insensitive service.serviceName value
 *       - name: price
 *         in: query
 *         schema:
 *           type: string
 *         description: Exact service.price value
 *       - name: rating
 *         in: query
 *         schema:
 *           type: number
 *           minimum: 0
 *           maximum: 5
 *         description: Minimum average provider rating
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *           default: 1
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Providers retrieved successfully
 *       500:
 *         description: Server error
 */
router.get('/all', authMiddleware, ProviderController.getAllProviders);

/**
 * @swagger
 * /api/v1/provider/{id}:
 *   get:
 *     summary: Get a provider profile by ID
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Provider profile retrieved successfully
 *       400:
 *         description: Invalid provider ID
 *       404:
 *         description: Provider not found
 */
// /**
//  * @swagger
//  * /api/v1/provider/online:
//  *   get:
//  *     summary: Get online providers
//  *     description: Returns providers whose location was updated within the configured freshness window and includes their latest current location.
//  *     tags: [Provider]
//  *     security:
//  *       - bearerAuth: []
//  *     parameters:
//  *       - name: page
//  *         in: query
//  *         required: false
//  *         schema:
//  *           type: integer
//  *           example: 1
//  *         description: Page number
//  *       - name: limit
//  *         in: query
//  *         required: false
//  *         schema:
//  *           type: integer
//  *           example: 20
//  *         description: Items per page
//  *     responses:
//  *       200:
//  *         description: Online providers retrieved successfully
//  *       500:
//  *         description: Server error
//  */
// router.get("/online", authMiddleware, ProviderController.getOnlineProviders);

/**
 * @swagger
 * /api/v1/provider/availability/toggle:
 *   put:
 *     summary: Toggle provider availability
 *     description: Requires KYC verification before availability can be changed.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - isAvailable
 *             properties:
 *               isAvailable:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       200:
 *         description: Availability updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Availability set to available
 *                 data:
 *                   type: object
 *                   properties:
 *                     isAvailable:
 *                       type: boolean
 *                       example: true
 *       400:
 *         description: isAvailable (boolean) is required
 *       403:
 *         description: KYC verification required to toggle availability
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.put(
  '/availability/toggle',
  authMiddleware,
  ProviderController.toggleAvailability,
);

/**
 * @swagger
 * /api/v1/provider/bookings:
 *   get:
 *     summary: Get provider bookings
 *     description: Returns bookings for the authenticated provider with pricing metadata attached to each record.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [pending_providers, provider_selected, payment_pending, paid_escrow, paid_escrow_scheduled, start_job_pending, in_progress, awaiting_provider_acceptance, completed, cancelled, funds_released]
 *         description: Filter by booking status
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Items per page
 *     responses:
 *       200:
 *         description: Bookings retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Booking'
 *                 totalPages:
 *                   type: integer
 *                 currentPage:
 *                   type: integer
 *                 total:
 *                   type: integer
 *       500:
 *         description: Server error
 */
router.get('/bookings', authMiddleware, ProviderController.getBookings);

/**
 * @swagger
 * /api/v1/provider/business-bookings:
 *   get:
 *     summary: Get business bookings assigned to the authenticated provider
 *     description: Returns business bookings whose assigned staff entry matches the authenticated provider.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: businessStatus
 *         schema:
 *           type: string
 *           enum: [booking_requested, assigned, staff_assigned, in_progress, completed, cancelled]
 *         description: Filter by the business booking lifecycle status
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Assigned business bookings retrieved successfully
 *       500:
 *         description: Server error
 */
router.get(
  '/business-bookings',
  authMiddleware,
  ProviderController.getAssignedBusinessBookings,
);

/**
 * @swagger
 * /api/v1/provider/business-dashboard/stats:
 *   get:
 *     summary: Get dashboard statistics for the authenticated business staff member
 *     description: Returns statistics from business bookings assigned to the authenticated provider.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Business staff dashboard stats retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     bookingsToday:
 *                       type: object
 *                       properties:
 *                         total: { type: integer }
 *                         completed: { type: integer }
 *                         active: { type: integer }
 *                     totalAssignedBookings: { type: integer }
 *                     activeBookings: { type: integer }
 *                     completedBookings: { type: integer }
 *                     cancelledBookings: { type: integer }
 *                     rating:
 *                       type: object
 *                       properties:
 *                         average: { type: number }
 *                         count: { type: integer }
 *       400:
 *         description: Invalid provider ID
 *       401:
 *         description: Invalid or missing token
 *       500:
 *         description: Server error
 */
router.get(
  '/business-dashboard/stats',
  authMiddleware,
  ProviderController.getBusinessStaffDashboardStats,
);

// /**
//  * @swagger
//  * /api/v1/provider/bookings/{bookingId}:
//  *   get:
//  *     summary: Get booking details
//  *     tags: [Provider]
//  *     security:
//  *       - bearerAuth: []
//  *     parameters:
//  *       - in: path
//  *         name: bookingId
//  *         required: true
//  *         schema:
//  *           type: string
//  *         description: Booking ID
//  *     responses:
//  *       200:
//  *         description: Booking details retrieved
//  *       404:
//  *         description: Booking not found
//  *       500:
//  *         description: Server error
//  */
// router.get('/bookings/:bookingId', authMiddleware, ProviderController.getBookingDetails);

/**
 * @swagger
 * /api/v1/provider/{id}/accept:
 *   patch:
 *     summary: Accept a booking (Provider - Fastest Finger)
 *     description: Assigns the booking to the authenticated provider if the booking is still available.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Booking ID
 *     responses:
 *       200:
 *         description: Booking accepted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Booking accepted successfully
 *                 data:
 *                   $ref: '#/components/schemas/Booking'
 *       409:
 *         description: Booking already taken by another provider
 *       403:
 *         description: This booking was assigned to a different provider
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.patch('/:id/accept', authMiddleware, ProviderController.acceptBooking);
/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/cancel:
 *   patch:
 *     summary: Cancel an assigned booking
 *     description: Cancels an unpaid assigned booking or submits a paid booking cancellation for admin review.
 *     tags: [Provider]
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
 *             required:
 *               - reason
 *             properties:
 *               reason:
 *                 type: string
 *                 example: Not available at this time
 *     responses:
 *       200:
 *         description: Booking declined successfully
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.patch(
  '/bookings/:bookingId/cancel',
  authMiddleware,
  onlyRole('provider'),
  ProviderController.cancelBooking,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/decline:
 *   patch:
 *     summary: Decline an available booking
 *     description: Declines a booking only while it is awaiting provider acceptance or pending provider selection.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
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
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Booking declined
 *       404:
 *         description: Booking not found or status is not eligible
 */

router.patch(
  '/bookings/:bookingId/decline',
  authMiddleware,
  onlyRole('provider'),
  ProviderController.declineBooking,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/counter-offer:
 *   patch:
 *     summary: Send counter offer to user
 *     description: Sends a counter-offer against a pending booking request.
 *     tags: [Provider]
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
 *             required:
 *               - offerAmount
 *             properties:
 *               offerAmount:
 *                 type: number
 *                 example: 7000
 *                 description: Counter offer amount
 *     responses:
 *       200:
 *         description: Counter offer sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     originalBudget:
 *                       type: number
 *                     counterOffer:
 *                       type: number
 *       404:
 *         description: Booking not found
 *       400:
 *         description: Valid offer amount is required
 *       500:
 *         description: Server error
 */
router.patch(
  '/bookings/:bookingId/counter-offer',
  authMiddleware,
  ProviderController.sendCounterOffer,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/start:
 *   patch:
 *     summary: Start a job
 *     description: Moves a booking from paid escrow into the in-progress state.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Job started successfully
 *       400:
 *         description: Payment must be completed before starting
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.patch(
  '/bookings/:bookingId/start',
  authMiddleware,
  ProviderController.startJob,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/status:
 *   patch:
 *     summary: Update transport booking status
 *     description: Updates a transport booking to the next allowed status.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         required: true
 *         schema:
 *           type: string
 *           enum: [arrived_at_pickup, enroute_to_dropoff, arrived_at_dropoff]
 *         description: New booking status
 *     responses:
 *       200:
 *         description: Booking status updated successfully
 *       400:
 *         description: Invalid status or invalid current booking state
 *       404:
 *         description: Booking not found
 *       500:
 *         description: Server error
 */
router.patch(
  '/bookings/:bookingId/status',
  authMiddleware,
  ProviderController.updateBookingStatus,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/complete:
 *   patch:
 *     summary: Mark job as complete
 *     description: Marks a booking complete after the provider reaches the final dropoff state.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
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
 *               pictures:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Optional image URLs documenting the completed job
 *               videos:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Optional video URLs documenting the completed job
 *               jobCompletedNotes:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Optional notes about the completed job
 *     responses:
 *       200:
 *         description: Job marked as complete
 *       404:
 *         description: Booking not found or not in progress
 *       500:
 *         description: Server error
 */
router.patch(
  '/bookings/:bookingId/complete',
  authMiddleware,
  ProviderController.markJobComplete,
);

/**
 * @swagger
 * /api/v1/provider/bookings/{bookingId}/rate-user:
 *   post:
 *     summary: Rate a user after completing their booking
 *     description: The assigned provider may submit one rating for a completed booking.
 *     tags: [Provider]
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
 *             required: [score]
 *             properties:
 *               score:
 *                 type: number
 *                 minimum: 1
 *                 maximum: 5
 *                 example: 5
 *               review:
 *                 type: string
 *                 example: "Clear communication and punctual."
 *     responses:
 *       201:
 *         description: User rated successfully
 *       400:
 *         description: Invalid rating score
 *       404:
 *         description: Completed booking or user not found
 *       409:
 *         description: User has already been rated for this booking
 */
router.post(
  '/bookings/:bookingId/rate-user',
  authMiddleware,
  ProviderController.rateUser,
);

/**
 * @swagger
 * /api/v1/provider/earnings:
 *   get:
 *     summary: Get provider earnings
 *     description: Returns aggregate earnings from completed bookings for the authenticated provider.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for earnings calculation
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for earnings calculation
 *     responses:
 *       200:
 *         description: Earnings retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     totalEarnings:
 *                       type: number
 *                       example: 500000
 *                     platformFees:
 *                       type: number
 *                       example: 50000
 *                     netEarnings:
 *                       type: number
 *                       example: 450000
 *                     count:
 *                       type: integer
 *                       example: 50
 *       500:
 *         description: Server error
 */
router.get('/earnings', authMiddleware, ProviderController.getEarnings);

/**
 * @swagger
 * /api/v1/provider/bank-account:
 *   post:
 *     summary: Add bank account for payouts
 *     description: Verifies the account with Paystack, then stores it on the provider profile unless verifyOnly is set.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - accountNumber
 *               - bankCode
 *             properties:
 *               accountNumber:
 *                 type: string
 *                 example: "0123456789"
 *               bankCode:
 *                 type: string
 *                 example: "058"
 *                 description: Bank code (e.g., GTBank = 058)
 *     responses:
 *       200:
 *         description: Bank account added successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     accountNumber:
 *                       type: string
 *                     accountName:
 *                       type: string
 *                     bankCode:
 *                       type: string
 *                     bankName:
 *                       type: string
 *                     recipientCode:
 *                       type: string
 *                 verificationDetails:
 *                   type: object
 *                   description: Full bank verification payload returned by Paystack
 *       400:
 *         description: Invalid account details
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.post('/bank-account', authMiddleware, ProviderController.addBankAccount);

/**
 * @swagger
 * /api/v1/provider/bank-account/verify:
 *   post:
 *     summary: Verify bank account
 *     description: Verifies bank details without saving them to the provider profile.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - accountNumber
 *               - bankCode
 *             properties:
 *               accountNumber:
 *                 type: string
 *                 example: "0123456789"
 *               bankCode:
 *                 type: string
 *                 example: "058"
 *     responses:
 *       200:
 *         description: Bank account verified
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     account_name:
 *                       type: string
 *                       example: John Doe
 *                     account_number:
 *                       type: string
 *                     bank_name:
 *                       type: string
 *       400:
 *         description: Invalid account
 *       500:
 *         description: Server error
 */
router.post(
  '/bank-account/verify',
  authMiddleware,
  ProviderController.verifyBankAccount,
);

/**
 * @swagger
 * /api/v1/provider/reviews:
 *   get:
 *     summary: Get provider reviews
 *     description: Returns the provider's reviews ordered from newest to oldest, plus summary rating metadata.
 *     tags: [Provider]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *     responses:
 *       200:
 *         description: Reviews retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       rating:
 *                         type: object
 *                         properties:
 *                           score:
 *                             type: number
 *                           review:
 *                             type: string
 *                           ratedAt:
 *                             type: string
 *                             format: date-time
 *                       serviceType:
 *                         type: string
 *                       userId:
 *                         type: object
 *                         properties:
 *                           firstName:
 *                             type: string
 *                           lastName:
 *                             type: string
 *                           avatar:
 *                             type: string
 *                 totalPages:
 *                   type: integer
 *                 currentPage:
 *                   type: integer
 *                 total:
 *                   type: integer
 *       404:
 *         description: Provider not found
 *       500:
 *         description: Server error
 */
router.get('/reviews', authMiddleware, ProviderController.getReviews);

router.get('/:id', authMiddleware, ProviderController.getProviderById);

module.exports = router;
