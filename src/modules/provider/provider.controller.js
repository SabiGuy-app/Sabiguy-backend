const { randomInt } = require('crypto');
const mongoose = require('mongoose');
const Provider = require('../../../models/ServiceProvider');
const Business = require('../business/business.model');
const Product = require('../products/product.model');
const Buyer = require('../../../models/ServiceUser');
const Booking = require('../bookings/Bookings.model.js');
const Staff = require('../business/staff.model.js');
const notificationService = require('../../services/notification.service');
const {
  notifyKycCompleted,
} = require('../../services/adminNotification.service');
const paymentService = require('../payment/payment.service');
const geolocationService = require('../../services/geolocation.service');
const pricingService = require('../../services/pricing.service');
const {
  BOOKING_ACCEPTANCE_WINDOW_MS,
  PAYMENT_WINDOW_MS,
} = require('../bookings/booking-expiry.config');
const {
  findProviderScheduleConflict,
} = require('../bookings/booking-scheduling.service');
const { sendEmailOtp } = require('../../config/emailVerification');
const { getPagination } = require('../../shared/utils/pagination');
const {
  parseCoordinates,
  metersToKilometers,
  buildNearbyAccountsPipeline,
} = require('../../shared/utils/geo');

const STALE_LOCATION_MINUTES = Number(process.env.STALE_LOCATION_MINUTES || 10);
const NEARBY_RADIUS_METERS = 50 * 1000;
const TRANSPORT_LOGISTICS_BUSINESS_CATEGORY = {
  $regex:
    '^\\s*(?:transport\\s*&\\s*logistics|transport\\s+and\\s+logistics|transport-logistics)\\s*$',
  $options: 'i',
};
const PROVIDER_DIRECTORY_FIELDS =
  'fullName email profilePicture job service servicePlace availableDays businessHours currentLocation rating reviews completedJobs city BusinessName yearsOfExperience workVisuals availability kycVerified';

class ProviderController {
  async AccountType(req, res) {
    try {
      const { accountType } = req.body;
      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      provider.accountType = accountType;
      await provider.save();

      res.status(200).json({
        success: true,
        message: 'Account type updated successfully',
        data: provider,
      });
    } catch (err) {
      console.error('Account type update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async ProfileInfo(req, res) {
    try {
      const { gender, city, address, nin, imageUrl } = req.body;

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      const wasKycCompleted = Boolean(provider.kycCompleted);
      provider.gender = gender;
      provider.city = city;
      provider.address = address;
      provider.nin = nin;
      provider.profilePicture = imageUrl;
      provider.kycLevel = Math.max(provider.kycLevel || 0, 2);

      await provider.save();
      await notifyKycCompleted('provider', provider, wasKycCompleted);

      res.status(200).json({
        success: true,
        message: 'Profile info updated successfully',
        data: provider,
      });
    } catch (err) {
      console.error('Profile update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async updateProfileDetails(req, res) {
    const editableFields = [
      'fullName',
      'phoneNumber',
      'profilePicture',
      'dateOfBirth',
      'gender',
      'city',
      'address',
      'jobTitle',
      'nin',
      'ninImage',
      'facialCapture',
    ];
    const body = req.body || {};
    const fields = Object.keys(body);

    if (fields.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one profile field must be provided',
      });
    }

    const unsupportedField = fields.find(
      (field) => !editableFields.includes(field),
    );
    if (unsupportedField) {
      return res.status(400).json({
        success: false,
        message: `Field '${unsupportedField}' cannot be updated through this endpoint`,
      });
    }

    for (const [field, value] of Object.entries(body)) {
      if (typeof value !== 'string') {
        return res.status(400).json({
          success: false,
          message: `${field} must be a string`,
        });
      }

      if (field === 'fullName' && value.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: 'fullName must be a non-empty string',
        });
      }

      if (field === 'phoneNumber' && value.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: 'phoneNumber must be a non-empty string',
        });
      }

      if (field === 'nin' && value !== '' && !/^\d{11}$/.test(value.trim())) {
        return res.status(400).json({
          success: false,
          message: 'nin must be exactly 11 digits',
        });
      }

      if (
        field === 'dateOfBirth' &&
        value !== '' &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) ||
          new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !==
            value)
      ) {
        return res.status(400).json({
          success: false,
          message: 'dateOfBirth must be a valid date in YYYY-MM-DD format',
        });
      }
    }

    try {
      const provider = await Provider.findById(req.user.id).select('+nin');
      if (!provider) {
        return res
          .status(404)
          .json({ success: false, message: 'Provider not found' });
      }

      if (fields.includes('profilePicture') && !provider.kycVerified) {
        return res.status(403).json({
          success: false,
          message:
            'You will only be able to update your profile picture once your account is verified',
        });
      }

      for (const field of fields) {
        provider[field] = body[field].trim();
      }

      if (
        fields.some((field) =>
          ['nin', 'ninImage', 'facialCapture'].includes(field),
        )
      ) {
        provider.kycVerified = false;
        provider.kycVerifiedAt = null;
      }
      if (fields.some((field) => ['nin', 'ninImage'].includes(field))) {
        provider.ninVerified = false;
        provider.ninVerifiedAt = null;
      }

      await provider.save();

      const data = {};
      for (const field of [...editableFields, 'ninVerified', 'ninVerifiedAt']) {
        data[field] = provider[field] ?? null;
      }

      return res.status(200).json({
        success: true,
        message: 'Provider profile updated successfully',
        data,
      });
    } catch (err) {
      if (err.code === 11000 && err.keyPattern?.phoneNumber) {
        return res.status(409).json({
          success: false,
          message: 'phoneNumber is already in use',
        });
      }
      console.error('Provider profile details update error:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  async BusinessInfo(req, res) {
    try {
      const { BusinessName, regNumber, BusinessAddress, cacFile } = req.body;

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      provider.BusinessName = BusinessName;
      provider.regNumber = regNumber;
      provider.BusinessAddress = BusinessAddress;
      provider.cacFile = cacFile;

      await provider.save();

      res.status(200).json({
        success: true,
        message: 'Business info updated successfully',
        data: provider,
      });
    } catch (err) {
      console.error('Business update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async JobAndService(req, res) {
    try {
      const {
        job,
        service,
        workVisuals,
        driverLicenseNumber,
        vehicleProductionYear,
        vehicleColor,
        vehicleRegNo,
        vehicleName,
      } = req.body;

      if (!job) {
        return res.status(400).json({ message: 'Please provide job data' });
      }

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      const wasKycCompleted = Boolean(provider.kycCompleted);

      if (job) {
        if (!Array.isArray(job)) {
          return res.status(400).json({ message: 'Job must be an array' });
        }

        provider.job = job.map((item) => ({
          service: item.service,
          title: item.title,
          tagLine: item.tagLine,
          startingPrice: item.startingPrice,
        }));
      }

      // if (service) {
      //   if (!Array.isArray(service)) {
      //     return res.status(400).json({ message: "Service must be an array" });
      //   }

      //   provider.service = service.map((item) => ({
      //     serviceName: item.serviceName,
      //     pricingModel: item.pricingModel,
      //     price: item.price,
      //   }));
      // }

      if (workVisuals) {
        if (!Array.isArray(workVisuals)) {
          return res
            .status(400)
            .json({ message: 'Work visuals must be an array' });
        }

        provider.workVisuals = workVisuals.map((item) => ({
          pictures: Array.isArray(item.pictures) ? item.pictures : [],
          videos: Array.isArray(item.videos) ? item.videos : [],
        }));
      }

      // Update vehicle-related fields
      const vehicleFields = {
        driverLicenseNumber,
        vehicleProductionYear,
        vehicleColor,
        vehicleRegNo,
        vehicleName,
      };

      Object.entries(vehicleFields).forEach(([key, value]) => {
        if (value) {
          provider[key] = value;
        }
      });
      provider.kycCompleted = true;
      provider.kycLevel = Math.max(provider.kycLevel || 0, 4);

      await provider.save();
      await notifyKycCompleted('provider', provider, wasKycCompleted);

      res.status(200).json({
        success: true,
        message: 'Provider job/service info updated successfully',
        data: provider,
      });
    } catch (err) {
      console.error('Update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async addServiceDetails(req, res) {
    try {
      const {
        service,
        yearsOfExperience,
        availableDays,
        businessHours,
        servicePlace,
        workVisuals,
        businessAddress,
        businessName,
        cacFile,
      } = req.body || {};

      if (service !== undefined && !Array.isArray(service)) {
        return res.status(400).json({ message: 'Service must be an array' });
      }

      if (
        Array.isArray(service) &&
        service.some(
          (item) =>
            item?.subServices !== undefined &&
            (!Array.isArray(item.subServices) ||
              item.subServices.some(
                (subService) =>
                  !subService ||
                  typeof subService !== 'object' ||
                  Array.isArray(subService) ||
                  typeof subService.subService !== 'string' ||
                  !subService.subService.trim(),
              )),
        )
      ) {
        return res.status(400).json({
          message:
            'Each service subServices value must be an array of objects with a non-empty subService',
        });
      }

      if (
        yearsOfExperience !== undefined &&
        (typeof yearsOfExperience !== 'number' || yearsOfExperience < 0)
      ) {
        return res.status(400).json({
          message: 'Years of experience must be a non-negative number',
        });
      }

      if (availableDays !== undefined && !Array.isArray(availableDays)) {
        return res
          .status(400)
          .json({ message: 'Available days must be an array' });
      }

      if (
        businessHours !== undefined &&
        (typeof businessHours !== 'object' ||
          businessHours === null ||
          Array.isArray(businessHours))
      ) {
        return res
          .status(400)
          .json({ message: 'Business hours must be an object' });
      }

      if (servicePlace !== undefined && !Array.isArray(servicePlace)) {
        return res
          .status(400)
          .json({ message: 'Service place must be an array' });
      }

      if (workVisuals !== undefined && !Array.isArray(workVisuals)) {
        return res
          .status(400)
          .json({ message: 'Work visuals must be an array' });
      }

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      const wasKycCompleted = Boolean(provider.kycCompleted);
      const updates = {};

      if (service !== undefined) {
        updates.service = service.map((item = {}) => ({
          serviceName: item.serviceName,
          description: item.description,
          duration: item.duration,
          subServices: (item.subServices || []).map((subService) => ({
            subService: subService.subService,
            duration: subService.duration,
            description: subService.description,
            pricingModel: {
              walk_in: subService.pricingModel?.walk_in,
              provider_address: subService.pricingModel?.provider_address,
              customer_address: subService.pricingModel?.customer_address,
            },
          })),
          pricingModel: {
            walk_in: item.pricingModel?.walk_in,
            provider_address: item.pricingModel?.provider_address,
            customer_address: item.pricingModel?.customer_address,
          },
          fixedPrice: item.fixedPrice,
        }));
      }

      if (yearsOfExperience !== undefined) {
        updates.yearsOfExperience = yearsOfExperience;
      }

      if (availableDays !== undefined) {
        updates.availableDays = availableDays;
      }

      if (businessHours !== undefined) {
        updates.businessHours = {
          start: businessHours.start,
          end: businessHours.end,
        };
      }

      if (servicePlace !== undefined) {
        updates.servicePlace = servicePlace;
      }

      const businessFields = {
        BusinessAddress: businessAddress,
        BusinessName: businessName,
        cacFile,
      };

      Object.entries(businessFields).forEach(([key, value]) => {
        if (value !== undefined) {
          updates[key] = value;
        }
      });

      if (workVisuals !== undefined) {
        updates.workVisuals = workVisuals.map((item = {}) => ({
          pictures: Array.isArray(item.pictures) ? item.pictures : [],
          videos: Array.isArray(item.videos) ? item.videos : [],
        }));
      }

      updates.kycCompleted = true;

      const updatedProvider = await Provider.findByIdAndUpdate(
        req.user.id,
        {
          $set: updates,
          $max: { kycLevel: 4 },
        },
        { new: true, runValidators: true },
      );

      if (!updatedProvider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      await notifyKycCompleted(
        'provider',
        updatedProvider,
        wasKycCompleted,
      );

      return res.status(200).json({
        success: true,
        message:
          req.method === 'PATCH'
            ? 'Service details updated successfully'
            : 'Service details added successfully',
        data: {
          service: updatedProvider.service,
          yearsOfExperience: updatedProvider.yearsOfExperience,
          availableDays: updatedProvider.availableDays,
          businessHours: updatedProvider.businessHours,
          servicePlace: updatedProvider.servicePlace,
          businessAddress: updatedProvider.BusinessAddress,
          businessName: updatedProvider.BusinessName,
          cacFile: updatedProvider.cacFile,
          workVisuals: updatedProvider.workVisuals,
        },
      });
    } catch (err) {
      console.error('Add service details error:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  async updateWorkVisuals(req, res) {
    try {
      const { workVisuals } = req.body;
      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      if (!Array.isArray(workVisuals)) {
        return res
          .status(400)
          .json({ message: 'Work visuals must be an array' });
      }

      provider.workVisuals = workVisuals.map((item) => ({
        pictures: Array.isArray(item.pictures) ? item.pictures : [],
        videos: Array.isArray(item.videos) ? item.videos : [],
      }));

      await provider.save();

      res.status(200).json({
        success: true,
        message: 'Work visuals updated successfully',
        data: provider.workVisuals,
      });
    } catch (err) {
      console.error('Update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async addFacialCapture(req, res) {
    try {
      const { imageUrl } = req.body;

      if (!imageUrl) {
        return res.status(400).json({ message: 'Image URL is required' });
      }

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      const wasKycCompleted = Boolean(provider.kycCompleted);
      // Update the provider's facial capture
      provider.facialCapture = imageUrl;
      provider.kycLevel = Math.max(provider.kycLevel || 0, 3);

      await provider.save();
      await notifyKycCompleted('provider', provider, wasKycCompleted);

      res.status(200).json({
        success: true,
        message: 'Facial capture updated successfully',
        facialCapture: provider.facialCapture,
      });
    } catch (err) {
      console.error('Facial capture error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async editProfilePicture(req, res) {
    try {
      const { imageUrl } = req.body;

      if (!imageUrl) {
        return res.status(400).json({ message: 'Image URL is required' });
      }

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      if (!provider.kycVerified) {
        return res.status(403).json({
          success: false,
          message:
            'You will only be able to update your profile picture once your account is verified',
        });
      }

      // Update the provider's profile picture
      provider.profilePicture = imageUrl;
      await provider.save();

      res.status(200).json({
        success: true,
        message: 'Profile picture edited successfully',
        profilePicture: provider.profilePicture,
      });
    } catch (err) {
      console.error('Profile picture error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async BankInfo(req, res) {
    try {
      const { accountName, accountNumber, bankName, bankCode } = req.body;

      const provider = await Provider.findById(req.user.id);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      provider.accountName = accountName;
      provider.accountNumber = accountNumber;
      provider.bankName = bankName;
      provider.bankCode = bankCode;

      await provider.save();

      res.status(200).json({
        success: true,
        message: 'Account info updated successfully',
        data: {
          accountName: provider.accountName,
          accountNumber: provider.accountNumber,
          bankName: provider.bankName,
          bankCode: provider.bankCode,
        },
      });
    } catch (err) {
      console.error('Account update error:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async getDashboardStats(req, res) {
    try {
      const providerId = req.user.id;
      const period = String(req.query.period || 'week').toLowerCase();
      const periodDays = { week: 7, month: 30, year: 90 };
      if (!periodDays[period]) {
        return res.status(400).json({
          success: false,
          message: 'period must be one of: week, month, year',
        });
      }

      // Get wallet balance (more accurate!)
      const walletService = require('../wallet/wallet.service');
      const walletBalance = await walletService.getBalance(
        providerId,
        'Provider',
      );

      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      const yearAgo = new Date(
        now.getFullYear() - 1,
        now.getMonth(),
        now.getDate(),
      );

      // Get booking statistics + analytics
      const [
        totalBookings,
        activeBookings,
        completedBookings,
        revenueOverview,
        averageResponse,
        bookingsByDay,
        peakHourBuckets,
      ] = await Promise.all([
        Booking.countDocuments({ providerId }),
        Booking.countDocuments({
          providerId,
          status: {
            $in: [
              'in_progress',
              'paid_escrow',
              'paid_escrow_scheduled',
              'start_job_pending',
            ],
          },
        }),
        Booking.countDocuments({
          providerId,
          status: { $in: ['completed', 'funds_released'] },
        }),
        Booking.aggregate([
          {
            $match: {
              providerId,
              status: { $in: ['completed', 'funds_released'] },
            },
          },
          {
            $project: {
              createdAt: 1,
              providerNet: {
                $subtract: [
                  '$agreedPrice',
                  { $ifNull: ['$providerCommission', 0] },
                ],
              },
            },
          },
          {
            $facet: {
              total: [
                { $group: { _id: null, amount: { $sum: '$providerNet' } } },
              ],
              last7Days: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                { $group: { _id: null, amount: { $sum: '$providerNet' } } },
              ],
              last30Days: [
                { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                { $group: { _id: null, amount: { $sum: '$providerNet' } } },
              ],
              dailyWeek: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                {
                  $group: {
                    _id: {
                      $dateToString: { format: '%Y-%m-%d', date: '$createdAt' },
                    },
                    amount: { $sum: '$providerNet' },
                  },
                },
                { $sort: { _id: 1 } },
              ],
              dailyMonth: [
                { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                {
                  $group: {
                    _id: {
                      $dateToString: { format: '%Y-%m-%d', date: '$createdAt' },
                    },
                    amount: { $sum: '$providerNet' },
                  },
                },
                { $sort: { _id: 1 } },
              ],
              monthlyYear: [
                { $match: { createdAt: { $gte: yearAgo } } },
                {
                  $group: {
                    _id: {
                      $dateToString: { format: '%Y-%m', date: '$createdAt' },
                    },
                    amount: { $sum: '$providerNet' },
                  },
                },
                { $sort: { _id: 1 } },
              ],
            },
          },
        ]),
        Booking.aggregate([
          { $match: { providerId, acceptedAt: { $exists: true, $ne: null } } },
          {
            $project: {
              createdAt: 1,
              responseMinutes: {
                $divide: [
                  { $subtract: ['$acceptedAt', '$createdAt'] },
                  1000 * 60,
                ],
              },
            },
          },
          {
            $facet: {
              week: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                {
                  $group: { _id: null, average: { $avg: '$responseMinutes' } },
                },
              ],
              month: [
                { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                {
                  $group: { _id: null, average: { $avg: '$responseMinutes' } },
                },
              ],
              year: [
                { $match: { createdAt: { $gte: ninetyDaysAgo } } },
                {
                  $group: { _id: null, average: { $avg: '$responseMinutes' } },
                },
              ],
            },
          },
        ]),
        Booking.aggregate([
          { $match: { providerId } },
          {
            $group: {
              _id: { $dayOfWeek: '$createdAt' },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ]),
        Booking.aggregate([
          { $match: { providerId } },
          {
            $group: {
              _id: { $hour: '$createdAt' },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ]),
      ]);

      const revenueFacet = revenueOverview?.[0] || {};
      const totalRevenue = revenueFacet.total?.[0]?.amount || 0;
      const last7DaysRevenue = revenueFacet.last7Days?.[0]?.amount || 0;
      const last30DaysRevenue = revenueFacet.last30Days?.[0]?.amount || 0;
      const averageFacet = averageResponse?.[0] || {};
      const averageResponseByPeriod = {
        week: averageFacet.week?.[0]?.average || 0,
        month: averageFacet.month?.[0]?.average || 0,
        threeMonths: averageFacet.year?.[0]?.average || 0,
      };
      const averageResponseMinutes =
        period === 'year'
          ? averageResponseByPeriod.threeMonths
          : averageResponseByPeriod[period];

      const fillSeries = (rows, startDate, count, unit) => {
        const amounts = new Map(rows.map((row) => [row._id, row.amount]));
        return Array.from({ length: count }, (_, index) => {
          const date = new Date(startDate);
          if (unit === 'day') date.setUTCDate(date.getUTCDate() + index);
          else date.setUTCMonth(date.getUTCMonth() + index);
          const key =
            unit === 'day'
              ? date.toISOString().slice(0, 10)
              : date.toISOString().slice(0, 7);
          return { period: key, amount: amounts.get(key) || 0 };
        });
      };
      const weekRevenue = fillSeries(
        revenueFacet.dailyWeek || [],
        new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - 6,
          ),
        ),
        7,
        'day',
      );
      const monthRevenue = fillSeries(
        revenueFacet.dailyMonth || [],
        new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - 29,
          ),
        ),
        30,
        'day',
      );
      const yearRevenue = fillSeries(
        revenueFacet.monthlyYear || [],
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1)),
        12,
        'month',
      );

      const dayNames = [
        'Sunday',
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday',
      ];
      const bookingsByDayOfWeek = bookingsByDay.map((item) => ({
        day: dayNames[(item._id || 1) - 1],
        dayIndex: item._id,
        count: item.count,
      }));

      let peakHour = null;
      let peakHourCount = 0;
      peakHourBuckets.forEach((bucket) => {
        if (bucket.count > peakHourCount) {
          peakHourCount = bucket.count;
          peakHour = bucket._id;
        }
      });

      return res.status(200).json({
        success: true,
        data: {
          totalBookings,
          activeBookings,
          completedBookings,

          availableEarnings: walletBalance.available,
          pendingEarnings: walletBalance.pending, // In escrow
          bonusEarnings: walletBalance.bonus, // Performance bonus
          totalEarnings: walletBalance.totalEarnings, // All time
          totalWithdrawals: walletBalance.totalWithdrawals,
          revenueOverview: {
            total: totalRevenue,
            last7Days: last7DaysRevenue,
            last30Days: last30DaysRevenue,
            period,
            chart:
              period === 'week'
                ? weekRevenue
                : period === 'month'
                  ? monthRevenue
                  : yearRevenue,
            byPeriod: {
              week: weekRevenue,
              month: monthRevenue,
              year: yearRevenue,
            },
          },
          averageResponseTimeMinutes:
            Math.round(averageResponseMinutes * 100) / 100,
          averageResponseTimeByPeriodMinutes: {
            week: Math.round(averageResponseByPeriod.week * 100) / 100,
            month: Math.round(averageResponseByPeriod.month * 100) / 100,
            threeMonths:
              Math.round(averageResponseByPeriod.threeMonths * 100) / 100,
          },
          bookingsByDayOfWeek,
          peakHourAnalysis: {
            peakHour,
            peakHourCount,
            buckets: peakHourBuckets.map((bucket) => ({
              hour: bucket._id,
              count: bucket.count,
            })),
          },
        },
      });
    } catch (error) {
      console.error('Get dashboard stats error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching dashboard statistics',
        error: error.message,
      });
    }
  }

  async getKycLevel(req, res) {
    try {
      const { email } = req.body;
      if (!email) {
        return res.status(400).json({ message: 'Email is required' });
      }

      const normalizedEmail = String(email).trim().toLowerCase();
      const authEmail = req.user?.email
        ? String(req.user.email).trim().toLowerCase()
        : null;
      if (authEmail && authEmail !== normalizedEmail) {
        return res
          .status(403)
          .json({ message: 'Email does not match authenticated user' });
      }

      const provider = await Provider.findOne({
        email: normalizedEmail,
      }).select(
        'kycLevel kycCompleted kycVerified email lastVerificationOtpSentAt isActive isDeleted',
      );
      if (!provider) {
        return res.status(200).json({ message: 'This is a new customer' });
      }
      if (provider.isDeleted) {
        return res
          .status(403)
          .json({ success: false, message: 'Account deleted' });
      }
      if (provider.isActive === false) {
        return res
          .status(403)
          .json({ success: false, message: 'Account deactivated' });
      }

      const kycLevel = provider.kycLevel || 0;
      let otpSent = false;
      if (kycLevel === 1 || kycLevel === 2) {
        const now = new Date();
        const lastOtpSentAt = provider.lastVerificationOtpSentAt
          ? new Date(provider.lastVerificationOtpSentAt).getTime()
          : 0;
        if (lastOtpSentAt && now.getTime() - lastOtpSentAt < 60_000) {
          return res.status(429).json({
            success: false,
            message: 'Please wait before requesting another OTP',
          });
        }

        const otp = String(randomInt(100000, 1000000));
        provider.otp = otp;
        provider.otpExpiresAt = new Date(now.getTime() + 10 * 60 * 1000);
        provider.lastVerificationOtpSentAt = now;
        await provider.save();

        try {
          await sendEmailOtp(provider.email, otp);
          otpSent = true;
        } catch (deliveryError) {
          provider.otp = null;
          provider.otpExpiresAt = null;
          provider.lastVerificationOtpSentAt = null;
          try {
            await provider.save();
          } catch (cleanupError) {
            console.error(
              'Failed to clear provider OTP after email delivery failure:',
              cleanupError,
            );
          }
          throw deliveryError;
        }
      }

      return res.status(200).json({
        success: true,
        message: otpSent
          ? 'OTP sent to provider email'
          : 'KYC level fetched successfully',
        data: {
          kycLevel,
          kycCompleted: !!provider.kycCompleted,
          kycVerified: !!provider.kycVerified,
          otpSent,
        },
      });
    } catch (error) {
      console.error('Get KYC level error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching KYC level',
        error: error.message,
      });
    }
  }

  // async updateLocation(req, res) {
  //   try {
  //     const providerId = req.user.id;
  //     const { latitude, longitude, address } = req.body;

  //     if (!latitude || !longitude) {
  //       return res.status(400).json({
  //         success: false,
  //         message: "Latitude and longitude are required",
  //       });
  //     }

  //     // Validate coordinates
  //     if (
  //       latitude < -90 ||
  //       latitude > 90 ||
  //       longitude < -180 ||
  //       longitude > 180
  //     ) {
  //       return res.status(400).json({
  //         success: false,
  //         message: "Invalid coordinates",
  //       });
  //     }

  //     // Get existing provider to check if geocoding is needed
  //     const existingProvider = await Provider.findById(providerId);
  //     if (!existingProvider) {
  //       return res.status(404).json({
  //         success: false,
  //         message: "Provider not found",
  //       });
  //     }

  //     let finalAddress = address || existingProvider.currentLocation?.address;
  //     const shouldReverseGeocode = !finalAddress;

  //     // Smart reverse geocoding: Only call if coordinates moved significantly
  //     if (shouldReverseGeocode) {
  //       try {
  //         const oldCoords = existingProvider.currentLocation?.coordinates || [
  //           0, 0,
  //         ];
  //         const [oldLng, oldLat] = oldCoords;

  //         // Calculate distance moved using Haversine formula
  //         const R = 6371; // Earth's radius in km
  //         const dLat = ((latitude - oldLat) * Math.PI) / 180;
  //         const dLon = ((longitude - oldLng) * Math.PI) / 180;
  //         const a =
  //           Math.sin(dLat / 2) * Math.sin(dLat / 2) +
  //           Math.cos((oldLat * Math.PI) / 180) *
  //             Math.cos((latitude * Math.PI) / 180) *
  //             Math.sin(dLon / 2) *
  //             Math.sin(dLon / 2);
  //         const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  //         const distanceMoved = R * c;

  //         // Only reverse geocode if moved more than 500 meters or first time (no old coords)
  //         if (distanceMoved > 0.5 || (oldLat === 0 && oldLng === 0)) {
  //           console.log(
  //             `🔄 Reverse geocoding (moved ${distanceMoved.toFixed(2)}km)`,
  //           );
  //           const geoData = await geolocationService.reverseGeocode(
  //             longitude,
  //             latitude,
  //           );
  //           finalAddress = geoData.formattedAddress;
  //         } else {
  //           // Reuse cached address
  //           console.log(
  //             `📌 Reusing cached address (moved ${distanceMoved.toFixed(2)}km)`,
  //           );
  //           finalAddress = existingProvider.currentLocation?.address;
  //         }
  //       } catch (geoError) {
  //         console.warn(
  //           "Reverse geocoding failed, using fallback:",
  //           geoError.message,
  //         );
  //         finalAddress =
  //           existingProvider.currentLocation?.address ||
  //           `${latitude}, ${longitude}`;
  //       }
  //     }

  //     const provider = await Provider.findByIdAndUpdate(
  //       providerId,
  //       {
  //         $set: {
  //           "currentLocation.type": "Point",
  //           "currentLocation.coordinates": [longitude, latitude], // [lng, lat]
  //           "currentLocation.address": finalAddress,
  //           lastLocationUpdate: new Date(),
  //         },
  //       },
  //       { new: true },
  //     );

  //     console.log(`📍 Location updated for ${provider.fullName}:`, {
  //       coordinates: [longitude, latitude],
  //       address: finalAddress,
  //     });

  //     return res.status(200).json({
  //       success: true,
  //       message: "Location updated successfully",
  //       data: {
  //         currentLocation: provider.currentLocation,
  //         lastLocationUpdate: provider.lastLocationUpdate,
  //       },
  //     });
  //   } catch (error) {
  //     console.error("Update location error:", error);
  //     return res.status(500).json({
  //       success: false,
  //       message: "Error updating location",
  //       error: error.message,
  //     });
  //   }
  // }

  // async updateLocation (req, res) {
  //   try {
  //     const providerId = req.user.id;
  //     const { latitude, longitude, address } = req.body;

  //     if (!latitude || !longitude) {
  //       return res.status(400).json({
  //         success: false,
  //         message: "Latitude and longitude are required",
  //       });
  //     }

  //     if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
  //       return res.status(400).json({
  //         success: false,
  //         message: "Invalid coordinates",
  //       });
  //     }

  //     const existingProvider = await Provider.findById(providerId);
  //     if (!existingProvider) {
  //       return res.status(404).json({
  //         success: false,
  //         message: "Provider not found",
  //       });
  //     }

  //     // Helper to check if a string looks like raw coordinates (not a real address)
  //     const isRawCoords = (addr) => addr && /^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(addr.trim());

  //     const existingAddress = existingProvider.currentLocation?.address;

  //     // Use provided address only if it's a real address string, not raw coords
  //     const hasValidProvidedAddress = address && !isRawCoords(address);
  //     const hasValidCachedAddress = existingAddress && !isRawCoords(existingAddress);

  //     let finalAddress = null;
  //     let shouldReverseGeocode = true;

  //     if (hasValidProvidedAddress) {
  //       // Caller provided a real address — trust it
  //       finalAddress = address;
  //       shouldReverseGeocode = false;
  //     } else if (hasValidCachedAddress) {
  //       // Check if moved significantly before deciding to re-geocode
  //       const oldCoords = existingProvider.currentLocation?.coordinates || [0, 0];
  //       const [oldLng, oldLat] = oldCoords;

  //       const isFirstLocation = oldLat === 0 && oldLng === 0;

  //       if (!isFirstLocation) {
  //         const R = 6371;
  //         const dLat = ((latitude - oldLat) * Math.PI) / 180;
  //         const dLon = ((longitude - oldLng) * Math.PI) / 180;
  //         const a =
  //           Math.sin(dLat / 2) * Math.sin(dLat / 2) +
  //           Math.cos((oldLat * Math.PI) / 180) *
  //             Math.cos((latitude * Math.PI) / 180) *
  //             Math.sin(dLon / 2) *
  //             Math.sin(dLon / 2);
  //         const distanceMoved = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  //         if (distanceMoved <= 0.0) {
  //           // Hasn't moved much — reuse cached address
  //           console.log(`📌 Reusing cached address (moved ${distanceMoved.toFixed(2)}km)`);
  //           finalAddress = existingAddress;
  //           shouldReverseGeocode = false;
  //         }
  //       }
  //     }

  //     // Reverse geocode if needed
  //     if (shouldReverseGeocode) {
  //       try {
  //         console.log(`🔄 Reverse geocoding coordinates: ${latitude}, ${longitude}`);
  //         const geoData = await geolocationService.reverseGeocode(longitude, latitude);

  //         // Make sure Mapbox returned a real address
  //         if (geoData?.formattedAddress && !isRawCoords(geoData.formattedAddress)) {
  //           finalAddress = geoData.formattedAddress;
  //         } else {
  //           console.warn("Mapbox returned empty or invalid address:", geoData);
  //           finalAddress = hasValidCachedAddress ? existingAddress : `${latitude}, ${longitude}`;
  //         }
  //       } catch (geoError) {
  //         console.warn("Reverse geocoding failed:", geoError.message);
  //         finalAddress = hasValidCachedAddress ? existingAddress : `${latitude}, ${longitude}`;
  //       }
  //     }

  //     const provider = await Provider.findByIdAndUpdate(
  //       providerId,
  //       {
  //         $set: {
  //           "currentLocation.type": "Point",
  //           "currentLocation.coordinates": [longitude, latitude],
  //           "currentLocation.address": finalAddress,
  //           lastLocationUpdate: new Date(),
  //         },
  //       },
  //       { new: true }
  //     );

  //     console.log(`📍 Location updated for provider ${provider.fullName}:`, {
  //       coordinates: [longitude, latitude],
  //       address: finalAddress,
  //     });

  //     return res.status(200).json({
  //       success: true,
  //       message: "Location updated successfully",
  //       data: {
  //         currentLocation: provider.currentLocation,
  //         lastLocationUpdate: provider.lastLocationUpdate,
  //       },
  //     });
  //   } catch (error) {
  //     console.error("Update location error:", error);
  //     return res.status(500).json({
  //       success: false,
  //       message: "Error updating location",
  //       error: error.message,
  //     });
  //   }
  // };

  async updateLocation(req, res) {
    try {
      const providerId = req.user.id;
      const { latitude, longitude, address } = req.body;

      if (!latitude || !longitude) {
        return res.status(400).json({
          success: false,
          message: 'Latitude and longitude are required',
        });
      }

      if (
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        return res.status(400).json({
          success: false,
          message: 'Invalid coordinates',
        });
      }

      const existingProvider = await Provider.findById(providerId);
      if (!existingProvider) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      if (!existingProvider.kycVerified) {
        return res.status(403).json({
          success: false,
          message: 'KYC verification required to update location',
        });
      }
      const finalAddress = await geolocationService.resolveLocationAddress({
        latitude: Number(latitude),
        longitude: Number(longitude),
        providedAddress: address,
        existingLocation: existingProvider.currentLocation,
      });

      const oldAddressCoordinates =
        existingProvider.currentLocation?.addressCoordinates || [];
      const hasAddressAnchor =
        Number.isFinite(oldAddressCoordinates[0]) &&
        Number.isFinite(oldAddressCoordinates[1]);
      const keepAddressAnchor =
        finalAddress === existingProvider.currentLocation?.address &&
        hasAddressAnchor &&
        geolocationService.calculateDistance(
          oldAddressCoordinates[1],
          oldAddressCoordinates[0],
          Number(latitude),
          Number(longitude),
        ) <= 0.5;
      const addressCoordinates = keepAddressAnchor
        ? oldAddressCoordinates
        : [Number(longitude), Number(latitude)];

      const provider = await Provider.findByIdAndUpdate(
        providerId,
        {
          $set: {
            'currentLocation.type': 'Point',
            'currentLocation.coordinates': [longitude, latitude],
            'currentLocation.address': finalAddress,
            'currentLocation.addressCoordinates': addressCoordinates,
            lastLocationUpdate: new Date(),
          },
        },
        { new: true },
      );

      console.log(`📍 Location updated for provider ${provider.fullName}:`, {
        coordinates: [longitude, latitude],
        address: finalAddress,
      });

      return res.status(200).json({
        success: true,
        message: 'Location updated successfully',
        data: {
          currentLocation: provider.currentLocation,
          lastLocationUpdate: provider.lastLocationUpdate,
        },
      });
    } catch (error) {
      console.error('Update location error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error updating location',
        error: error.message,
      });
    }
  }

  async getAllProviders(req, res) {
    try {
      const service = String(
        req.query.service || req.query['job.service'] || '',
      ).trim();
      const serviceName = String(req.query.serviceName || '').trim();
      const price =
        req.query.price === undefined ? '' : String(req.query.price).trim();
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 20, 1),
        100,
      );
      const skip = (page - 1) * limit;
      const query = {
        isActive: true,
        isDeleted: { $ne: true },
      };

      if (req.query.rating !== undefined && req.query.rating !== '') {
        const minimumRating = Number(req.query.rating);
        if (
          !Number.isFinite(minimumRating) ||
          minimumRating < 0 ||
          minimumRating > 5
        ) {
          return res.status(400).json({
            success: false,
            message: 'rating must be a number between 0 and 5',
          });
        }
        query['rating.average'] = { $gte: minimumRating };
      }

      if (service && service.toLowerCase() !== 'all') {
        const escapedService = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query['job.service'] = {
          $regex: `^${escapedService}$`,
          $options: 'i',
        };
      }

      const serviceFilter = {};
      if (serviceName) {
        const escapedServiceName = serviceName.replace(
          /[.*+?^${}()|[\]\\]/g,
          '\\$&',
        );
        serviceFilter.serviceName = {
          $regex: `^${escapedServiceName}$`,
          $options: 'i',
        };
      }
      if (price) {
        const escapedPrice = price.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        serviceFilter.price = {
          $regex: `^${escapedPrice}$`,
          $options: 'i',
        };
      }
      if (Object.keys(serviceFilter).length > 0) {
        query.service = { $elemMatch: serviceFilter };
      }

      const [providers, total] = await Promise.all([
        Provider.find(query)
          .select(PROVIDER_DIRECTORY_FIELDS)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Provider.countDocuments(query),
      ]);

      const products = await Product.find({
        ownerType: 'provider',
        owner: { $in: providers.map((p) => p._id) },
        status: 'approved',
      }).lean();
      const productsByOwner = new Map();
      products.forEach((product) => {
        const key = String(product.owner);
        if (!productsByOwner.has(key)) productsByOwner.set(key, []);
        productsByOwner.get(key).push(product);
      });
      providers.forEach((provider) => {
        provider.products = productsByOwner.get(String(provider._id)) || [];
      });

      return res.status(200).json({
        success: true,
        service: service || 'all',
        serviceName: serviceName || undefined,
        price: price || undefined,
        rating:
          req.query.rating === undefined ? undefined : Number(req.query.rating),
        count: providers.length,
        total,
        page,
        totalPages: Math.ceil(total / limit) || 1,
        data: providers,
      });
    } catch (error) {
      console.error('Get all providers error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching providers',
        error: error.message,
      });
    }
  }

  async getProviderById(req, res) {
    try {
      const { id } = req.params;
      if (!/^[a-f\d]{24}$/i.test(id)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid provider ID',
        });
      }

      const provider = await Provider.findOne({
        _id: id,
        isActive: true,
        isDeleted: { $ne: true },
      })
        .select(PROVIDER_DIRECTORY_FIELDS)
        .lean();

      if (!provider) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      provider.products = await Product.find({
        ownerType: 'provider',
        owner: provider._id,
        status: 'approved',
      }).lean();

      return res.status(200).json({
        success: true,
        data: provider,
      });
    } catch (error) {
      console.error('Get provider by ID error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching provider',
        error: error.message,
      });
    }
  }

  // async getOnlineProviders(req, res) {
  //   try {
  //     const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  //     const limit = Math.max(parseInt(req.query.limit, 10) || 20, 1);
  //     const safeLimit = Math.min(limit, 100);
  //     const skip = (page - 1) * safeLimit;

  //     const staleThreshold = new Date(
  //       Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
  //     );

  //     const query = {
  //       isActive: true,
  //       isDeleted: { $ne: true },
  //       currentLocation: {
  //         $exists: true,
  //         $ne: null,
  //       },
  //       "currentLocation.coordinates": { $exists: true, $ne: [] },
  //       lastLocationUpdate: { $gte: staleThreshold },
  //     };

  //     const [providers, total] = await Promise.all([
  //       Provider.find(query)
  //         .select(
  //           "fullName profilePicture phoneNumber email job service rating completedJobs availability currentLocation lastLocationUpdate city address kycVerified",
  //         )
  //         .sort({ lastLocationUpdate: -1, createdAt: -1 })
  //         .skip(skip)
  //         .limit(safeLimit)
  //         .lean(),
  //       Provider.countDocuments(query),
  //     ]);

  //     const data = providers.map((provider) => {
  //       const lastLocationUpdate = provider.lastLocationUpdate
  //         ? new Date(provider.lastLocationUpdate)
  //         : null;

  //       return {
  //         ...provider,
  //         online: true,
  //         locationFresh: true,
  //         locationAgeMinutes: lastLocationUpdate
  //           ? Math.max(
  //               0,
  //               Math.round(
  //                 (Date.now() - lastLocationUpdate.getTime()) / 60000,
  //               ),
  //             )
  //           : null,
  //       };
  //     });

  //     return res.status(200).json({
  //       success: true,
  //       count: data.length,
  //       total,
  //       page,
  //       totalPages: Math.ceil(total / safeLimit) || 1,
  //       data,
  //     });
  //   } catch (error) {
  //     console.error("Get online providers error:", error);
  //     return res.status(500).json({
  //       success: false,
  //       message: "Error fetching online providers",
  //       error: error.message,
  //     });
  //   }
  // }

  /**
   * Find nearby providers
   * POST /api/v1/provider/nearby
   *
   * Returns active, non-deleted providers and businesses with saved locations
   * within 50 km, ordered nearest-first. Providers with the transport service
   * and businesses in the Transport & Logistics category are excluded;
   * availability/online/freshness are not required for inclusion. The online
   * field reflects the same availability and location-freshness rules as the
   * general booking search.
   */
  async getNearbyProviders(req, res) {
    const coordinates = parseCoordinates(req.body);
    if (!coordinates) {
      return res.status(400).json({
        success: false,
        message: 'Valid numeric latitude and longitude are required',
      });
    }

    const { page, limit, skip } = getPagination(req);

    try {
      const resultLimit = skip + limit;
      const [providerResult, businessResult] = await Promise.all([
        Provider.aggregate(
          buildNearbyAccountsPipeline({
            latitude: coordinates.latitude,
            longitude: coordinates.longitude,
            accountType: 'provider',
            maxDistanceMeters: NEARBY_RADIUS_METERS,
            resultLimit,
            query: {
              isActive: true,
              isDeleted: { $ne: true },
              'currentLocation.coordinates': { $exists: true, $ne: [] },
              job: { $not: { $elemMatch: { service: 'transport' } } },
            },
          }),
        ),
        Business.aggregate(
          buildNearbyAccountsPipeline({
            latitude: coordinates.latitude,
            longitude: coordinates.longitude,
            accountType: 'business',
            maxDistanceMeters: NEARBY_RADIUS_METERS,
            resultLimit,
            query: {
              isActive: true,
              isDeleted: { $ne: true },
              'currentLocation.coordinates': { $exists: true, $ne: [] },
              $nor: [
                { businessCategory: TRANSPORT_LOGISTICS_BUSINESS_CATEGORY },
              ],
            },
          }),
        ),
      ]);

      const providerFacet = providerResult[0] || {
        metadata: [],
        results: [],
      };
      const businessFacet = businessResult[0] || {
        metadata: [],
        results: [],
      };
      const total =
        (providerFacet.metadata?.[0]?.total || 0) +
        (businessFacet.metadata?.[0]?.total || 0);
      const onlineThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );
      const data = [...providerFacet.results, ...businessFacet.results]
        .sort(
          (a, b) =>
            a.distanceMeters - b.distanceMeters || a.id.localeCompare(b.id),
        )
        .slice(skip, resultLimit)
        .map(
          ({
            distanceMeters,
            lastLocationUpdate,
            isAvailable,
            ...account
          }) => ({
            ...account,
            online:
              Boolean(
                lastLocationUpdate &&
                  new Date(lastLocationUpdate) >= onlineThreshold,
              ) &&
              (account.accountType !== 'provider' || isAvailable === true),
            distanceKm: metersToKilometers(distanceMeters),
          }),
        );

      return res.status(200).json({
        success: true,
        count: data.length,
        data,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
        radiusKm: NEARBY_RADIUS_METERS / 1000,
      });
    } catch (error) {
      console.error('Nearby providers search error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to find nearby providers',
      });
    }
  }

  /**
   * Toggle availability
   * PUT /api/provider/availability/toggle
   */
  async toggleAvailability(req, res) {
    try {
      const providerId = req.user.id;
      const { isAvailable } = req.body || {};

      if (typeof isAvailable !== 'boolean') {
        return res.status(400).json({
          success: false,
          message: 'isAvailable (boolean) is required',
        });
      }

      const provider = await Provider.findById(providerId);
      if (!provider) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      if (!provider.kycVerified) {
        return res.status(403).json({
          success: false,
          message: 'KYC verification required to toggle availability',
        });
      }

      provider.availability.isAvailable = isAvailable;
      provider.availability.lastUpdated = new Date();
      await provider.save();

      return res.status(200).json({
        success: true,
        message: `Availability set to ${isAvailable ? 'available' : 'unavailable'}`,
        data: {
          isAvailable: provider.availability.isAvailable,
        },
      });
    } catch (error) {
      console.error('Toggle availability error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error toggling availability',
        error: error.message,
      });
    }
  }

  async getBookings(req, res) {
    try {
      const providerId = req.user.id;
      const { status, page = 1, limit = 10 } = req.query;

      const query = { providerId };
      if (status) {
        query.status = status;
      }

      const bookings = await Booking.find(query)
        .populate('userId', 'fullName profilePicture phoneNumber email')
        .populate(
          'providerId',
          'fullName profilePicture phoneNumber email workVisuals.pictures currentLocation lastLocationUpdate',
        )

        .sort({ createdAt: -1 })
        .limit(limit * 1)
        .skip((page - 1) * limit)
        .lean();

      const bookingsWithPricing = bookings.map((booking) => ({
        ...booking,
        pricing: {
          riderPays:
            booking.calculatedPrice ??
            booking.agreedPrice ??
            booking.totalAmount ??
            booking.budget ??
            null,
          driverReceives: booking.driverReceives ?? null,
          platformEarns: booking.platformEarns ?? null,
          breakdown: booking.pricingBreakdown ?? null,
          meta: booking.pricingMeta ?? null,
        },
      }));

      const count = await Booking.countDocuments(query);

      return res.status(200).json({
        success: true,
        data: bookingsWithPricing,
        totalPages: Math.ceil(count / limit),
        currentPage: parseInt(page),
        total: count,
      });
    } catch (error) {
      console.error('Get bookings error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching bookings',
        error: error.message,
      });
    }
  }

  async getAssignedBusinessBookings(req, res) {
    try {
      const providerId = req.user.id;
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(
        100,
        Math.max(1, Number.parseInt(req.query.limit, 10) || 10),
      );
      const { businessStatus } = req.query;
      const allowedBusinessStatuses = [
        'booking_requested',
        'assigned',
        'staff_assigned',
        'in_progress',
        'completed',
        'cancelled',
      ];

      if (businessStatus && !allowedBusinessStatuses.includes(businessStatus)) {
        return res.status(400).json({
          success: false,
          message: `Invalid businessStatus. Allowed values: ${allowedBusinessStatuses.join(', ')}`,
        });
      }

      const query = {
        'assignedStaff.provider': providerId,
        businessId: { $ne: null },
        businessStatus: businessStatus || { $ne: null },
      };

      const [bookings, total] = await Promise.all([
        Booking.find(query)
          .populate('userId', 'fullName profilePicture phoneNumber email')
          .populate(
            'businessId',
            'BusinessName fullName profilePicture phoneNumber',
          )
          .sort({ createdAt: -1 })
          .limit(limit)
          .skip((page - 1) * limit)
          .lean(),
        Booking.countDocuments(query),
      ]);

      return res.status(200).json({
        success: true,
        data: bookings,
        totalPages: Math.ceil(total / limit),
        currentPage: page,
        total,
      });
    } catch (error) {
      console.error('Get assigned business bookings error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching assigned business bookings',
        error: error.message,
      });
    }
  }

  async getBusinessStaffDashboardStats(req, res) {
    try {
      const providerId = req.user.id;
      if (!mongoose.isValidObjectId(providerId)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid provider ID',
        });
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const assignedBookingQuery = {
        'assignedStaff.provider': new mongoose.Types.ObjectId(providerId),
        businessId: { $ne: null },
        businessStatus: { $ne: null },
      };
      const activeStatuses = ['assigned', 'staff_assigned', 'in_progress'];

      const [
        totalAssignedBookings,
        activeBookings,
        completedBookings,
        cancelledBookings,
        bookingsToday,
        completedToday,
        activeToday,
        [ratingAgg],
      ] = await Promise.all([
        Booking.countDocuments(assignedBookingQuery),
        Booking.countDocuments({
          ...assignedBookingQuery,
          businessStatus: { $in: activeStatuses },
        }),
        Booking.countDocuments({
          ...assignedBookingQuery,
          businessStatus: 'completed',
        }),
        Booking.countDocuments({
          ...assignedBookingQuery,
          businessStatus: 'cancelled',
        }),
        Booking.countDocuments({
          ...assignedBookingQuery,
          createdAt: { $gte: today },
        }),
        Booking.countDocuments({
          ...assignedBookingQuery,
          createdAt: { $gte: today },
          businessStatus: 'completed',
        }),
        Booking.countDocuments({
          ...assignedBookingQuery,
          createdAt: { $gte: today },
          businessStatus: { $in: activeStatuses },
        }),
        Booking.aggregate([
          {
            $match: {
              ...assignedBookingQuery,
              'rating.score': { $gt: 0 },
            },
          },
          {
            $group: {
              _id: null,
              average: { $avg: '$rating.score' },
              count: { $sum: 1 },
            },
          },
        ]),
      ]);

      return res.status(200).json({
        success: true,
        data: {
          bookingsToday: {
            total: bookingsToday,
            completed: completedToday,
            active: activeToday,
          },
          totalAssignedBookings,
          activeBookings,
          completedBookings,
          cancelledBookings,
          rating: {
            average: ratingAgg?.average
              ? Math.round(ratingAgg.average * 10) / 10
              : 0,
            count: ratingAgg?.count || 0,
          },
        },
      });
    } catch (error) {
      console.error('Get business staff dashboard stats error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching business staff dashboard stats',
        error: error.message,
      });
    }
  }

  async acceptBooking(req, res) {
    try {
      const bookingId = req.params.id;
      const provider = req.user;
      const providerId = provider.id;

      // 1️⃣ Fetch booking
      const booking = await Booking.findById(bookingId);

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found',
        });
      }

      // 2️⃣ Status check
      if (
        !['awaiting_provider_acceptance', 'pending_providers'].includes(
          booking.status,
        )
      ) {
        return res.status(409).json({
          success: false,
          message: 'Booking is no longer available',
        });
      }

      const scheduleConflict = await findProviderScheduleConflict(
        providerId,
        booking,
        { excludeBookingId: booking._id },
      );
      if (scheduleConflict) {
        return res.status(409).json({
          success: false,
          message: 'You already have a booking during that time',
          conflictingBookingId: scheduleConflict._id,
        });
      }

      // 3️⃣ Fetch provider's current location and vehicle data
      const providerPricingOption = booking.providerPricingOptions?.find(
        (option) => String(option.providerId) === String(providerId),
      );
      const bookingPrice =
        providerPricingOption?.riderPays ??
        booking.agreedPrice ??
        booking.calculatedPrice ??
        booking.totalAmount ??
        booking.budget;

      if (Number(bookingPrice) === 0) {
        return res.status(400).json({
          success: false,
          message: 'You cannot accept a booking with a price of 0',
        });
      }

      const providerData = await Provider.findById(providerId).select(
        'currentLocation vehicleProductionYear job lastLocationUpdate',
      );

      if (!providerData) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      if (!providerData.currentLocation?.coordinates?.length) {
        return res.status(400).json({
          success: false,
          message:
            'Your location is unavailable. Please enable location and try again.',
        });
      }

      // 4️⃣ Calculate provider ETA from their current location to pickup
      const isBike = providerData.job?.some(
        (j) => j.title === 'motorbike_rider',
      );
      const avgSpeedKmh = isBike ? 15 : 20;

      const [providerLng, providerLat] =
        providerData.currentLocation.coordinates;
      const destinationCoordinates =
        booking.pickupLocation?.coordinates?.coordinates ||
        booking.location?.coordinates?.coordinates;
      if (!destinationCoordinates || destinationCoordinates.length !== 2) {
        return res.status(400).json({
          success: false,
          message: 'Booking location is unavailable',
        });
      }
      const [pickupLng, pickupLat] = destinationCoordinates;

      const distanceFromPickupKm = geolocationService.calculateDistance(
        providerLat,
        providerLng,
        pickupLat,
        pickupLng,
      );

      const providerETAMinutes = Math.ceil(
        (distanceFromPickupKm / avgSpeedKmh) * 60,
      );
      const serviceDurationMinutes =
        Number(booking.estimatedDuration?.value) || 60;
      const totalDurationMinutes = providerETAMinutes + serviceDurationMinutes;

      const acceptedAt = new Date();
      const acceptanceDeadline = new Date(
        Date.now() - BOOKING_ACCEPTANCE_WINDOW_MS,
      );

      const updatedBooking = await Booking.findOneAndUpdate(
        {
          _id: bookingId,
          createdAt: { $gt: acceptanceDeadline },
          $or: [
            { providerId: { $exists: false } }, // fastest finger — no one accepted yet
            { providerId: providerId }, // user selection — rider already chose this provider
          ],
          status: {
            $in: ['awaiting_provider_acceptance', 'pending_providers'],
          }, // re-check status atomically
        },
        {
          providerId,
          status: 'provider_selected',

          selectedAt: acceptedAt,
          acceptedAt,
          paymentDeadlineAt: new Date(acceptedAt.getTime() + PAYMENT_WINDOW_MS),
          expiredAt: null,
          distanceFromPickup: {
            value: parseFloat(distanceFromPickupKm.toFixed(2)),
            unit: 'km',
          },
          providerETA: {
            value: providerETAMinutes,
            unit: 'minutes',
          },
          bookingDuration: {
            value: totalDurationMinutes,
            unit: 'minutes',
            ...(booking.pickupLocation
              ? {
                  breakdown: {
                    providerToPickup: providerETAMinutes,
                    pickupToDropoff: serviceDurationMinutes,
                  },
                }
              : {}),
          },
          estimatedCompletionAt: new Date(
            Date.now() + totalDurationMinutes * 60 * 1000,
          ),
        },
        { new: true },
      ).populate('userId', 'firstName lastName fcmToken');

      if (!updatedBooking) {
        // Distinguish between the two failure reasons for clearer errors
        const freshBooking =
          await Booking.findById(bookingId).select('status providerId');

        if (!freshBooking) {
          return res.status(404).json({
            success: false,
            message: 'Booking not found',
          });
        }

        if (freshBooking.status === 'enroute_to_pickup') {
          return res.status(409).json({
            success: false,
            message: 'Booking already taken by another provider',
          });
        }

        if (
          freshBooking.providerId &&
          String(freshBooking.providerId) !== String(providerId)
        ) {
          return res.status(403).json({
            success: false,
            message: 'This booking was assigned to a different provider',
          });
        }

        return res.status(409).json({
          success: false,
          message: 'Booking is no longer available',
        });
      }
      // 6️⃣ Notifications
      await notificationService.notifyUser(updatedBooking.userId, {
        type: 'provider_accepted',
        title: 'Provider Accepted Your Booking',
        message: 'A provider accepted your service booking',
        bookingId: updatedBooking._id,
        providerId,
        providerETA: providerETAMinutes,
        estimatedCompletionAt: updatedBooking.estimatedCompletionAt,
      });

      notificationService.notifyBookingTaken(bookingId, providerId);

      return res.status(200).json({
        success: true,
        message: 'Booking accepted successfully',
        data: updatedBooking,
      });
    } catch (error) {
      console.error('Accept booking error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to accept booking',
        error: error.message,
      });
    }
  }
  async cancelBooking(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { reason } = req.body;

      const paidReviewStatuses = [
        'paid_escrow',
        'paid_escrow_scheduled',
        'start_job_pending',
        'in_progress',
        'arrived_at_pickup',
        'enroute_to_dropoff',
        'arrived_at_dropoff',
        'disputed',
      ];
      let booking = await Booking.findOne({
        _id: bookingId,
        providerId,
        status: {
          $in: [
            'provider_selected',
            'provider_accepted',
            ...paidReviewStatuses,
            'cancellation_requested',
          ],
        },
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found or already processed',
        });
      }

      if (booking.status === 'cancellation_requested') {
        return res.status(409).json({
          success: false,
          message: 'A cancellation request is already under review',
        });
      }

      if (paidReviewStatuses.includes(booking.status)) {
        const previousStatus = booking.status;
        booking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            providerId,
            status: { $in: paidReviewStatuses },
          },
          {
            $set: {
              status: 'cancellation_requested',
              cancellationReason: reason,
              cancellationRequest: {
                status: 'pending',
                previousStatus,
                requestedAt: new Date(),
                requestedBy: providerId,
              },
            },
          },
          { new: true, runValidators: true },
        );
        if (!booking) {
          return res.status(409).json({
            success: false,
            message: 'A cancellation request is already under review',
          });
        }
        await notificationService.notifyProvider(providerId, {
          type: 'booking_cancellation_requested',
          title: 'Cancellation Request Submitted',
          message:
            'Your cancellation request is under review. The booking is temporarily locked while our team reviews it.',
          bookingId: booking._id,
        });
        await notificationService.notifyUser(booking.userId, {
          type: 'booking_cancellation_requested',
          title: 'Cancellation Request Received',
          message:
            'Your provider has requested to cancel this booking. Our team will review it and get back to you soon.',
          bookingId: booking._id,
        });
        try {
          const {
            sendCancellationRequestAdminEmail,
          } = require('../../config/emailVerification');
          const buyer = await Buyer.findById(booking.userId)
            .select('firstName lastName fullName email')
            .lean();
          await sendCancellationRequestAdminEmail(booking, reason, buyer || {});
        } catch (emailError) {
          console.error(
            'Failed to email admin about provider cancellation request:',
            emailError.message,
          );
        }
        return res.status(200).json({
          success: true,
          message: 'Cancellation request submitted for review',
          data: booking,
        });
      }

      booking.cancellationReason = reason;
      booking.status = 'cancelled';
      booking.cancelledBy = providerId;
      booking.cancelledByModel = 'Provider';
      await booking.save();

      // TODO: Send notification to user
      await notificationService.notifyUser(booking.userId, {
        type: 'booking_cancelled',
        title: '❌ Booking Cancelled',
        message: `The provider has cancelled the booking. Reason: ${reason}`,
        bookingId: booking._id,
      });

      return res.status(200).json({
        success: true,
        message: 'Booking cancelled successfully',
      });
    } catch (error) {
      console.error('Decline booking error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error declining booking',
        error: error.message,
      });
    }
  }

  async declineBooking(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { reason } = req.body;
      const booking = await Booking.findOne({
        _id: bookingId,
        status: { $in: ['awaiting_provider_acceptance', 'pending_providers'] },
        $or: [{ providerId }, { notifiedProviders: providerId }],
      });
      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found or cannot be declined',
        });
      }

      if (String(booking.providerId || '') === String(providerId)) {
        booking.providerId = undefined;
      }
      booking.providerResponse = 'declined';
      await booking.save();
      await notificationService.notifyUser(booking.userId, {
        type: 'booking_declined',
        title: 'Provider Declined Booking',
        message: reason?.trim()
          ? `A provider declined your booking: ${reason.trim()}`
          : 'A provider declined your booking. We’ll continue looking for an available provider.',
        bookingId: booking._id,
      });
      return res
        .status(200)
        .json({ success: true, message: 'Booking declined', data: booking });
    } catch (error) {
      console.error('Decline booking error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to decline booking',
        error: error.message,
      });
    }
  }

  async sendCounterOffer(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { offerAmount } = req.body;

      if (!offerAmount || offerAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Valid offer amount is required',
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        providerId,
        status: 'pending_providers',
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found',
        });
      }

      booking.providerOffer = offerAmount;
      booking.providerResponse = 'counter_offer';
      await booking.save();

      // TODO: Send notification to user about counter offer
      await notificationService.notifyUser(booking.userId._id, {
        type: 'counter_offer',
        title: ' Provider Sends A Counter Offer',
        message: `A provider has sent a counter of ${booking.providerOffer}`,
        bookingId: booking._id,
        providerId,
      });

      return res.status(200).json({
        success: true,
        message: 'Counter offer sent successfully',
        data: {
          originalBudget: booking.budget,
          counterOffer: offerAmount,
        },
      });
    } catch (error) {
      console.error('Counter offer error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error sending counter offer',
        error: error.message,
      });
    }
  }

  async startJob(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;

      const booking = await Booking.findOne({
        _id: bookingId,
        $or: [{ providerId }, { 'assignedStaff.provider': providerId }],
      }).populate('userId', 'fullName');

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found',
        });
      }

      if (
        booking.status !== 'paid_escrow' &&
        booking.status !== 'paid_escrow_scheduled' &&
        booking.status !== 'start_job_pending'
      ) {
        return res.status(400).json({
          success: false,
          message: 'Payment must be completed before starting job',
        });
      }

      booking.status = 'in_progress';
      booking.startedAt = new Date();
      if (booking.businessId) {
        booking.businessStatus = 'in_progress';
      }
      await booking.save();

      const assignedProvider =
        await Provider.findById(providerId).select('fullName');
      const isTransport =
        String(booking.serviceType || '')
          .trim()
          .toLowerCase() === 'transport';
      const customerId = booking.userId?._id || booking.userId;
      const customerName = booking.userId?.fullName || 'the customer';

      await notificationService.notifyUser(customerId, {
        type: 'job_started',
        title: isTransport
          ? 'Enroute to Pickup Location'
          : 'Your Service Has Started',
        message: isTransport
          ? `${assignedProvider?.fullName || 'The rider'} is on their way to you!`
          : `${assignedProvider?.fullName || 'Your provider'} has started your ${booking.subCategory?.replace(/_/g, ' ') || 'service'} service.`,
        bookingId: booking._id,
        providerId,
      });

      if (booking.businessId) {
        await notificationService.notifyBusiness(booking.businessId, {
          type: 'booking_status_updated',
          title: 'Staff Started a Booking',
          message: `Staff ${assignedProvider?.fullName || 'member'} started the ${booking.subCategory?.replace(/_/g, ' ') || 'service'} service for customer ${customerName}. Booking ID: ${booking._id}.`,
          bookingId: booking._id,
          providerId,
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Job started successfully',
        data: booking,
      });
    } catch (error) {
      console.error('Start job error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error starting job',
        error: error.message,
      });
    }
  }

  async updateBookingStatus(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { status } = req.query;

      const booking = await Booking.findOne({
        _id: bookingId,
        providerId,
      });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found',
        });
      }

      const allowedStatuses = [
        'arrived_at_pickup',
        'enroute_to_dropoff',
        'arrived_at_dropoff',
      ];

      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message:
            'Invalid status. Allowed values: arrived_at_pickup, enroute_to_dropoff, arrived_at_dropoff',
        });
      }

      const updatableCurrentStatuses = [
        'paid_escrow',
        'paid_escrow_scheduled',
        'start_job_pending',
        'in_progress',
        'arrived_at_pickup',
        'enroute_to_dropoff',
      ];

      if (!updatableCurrentStatuses.includes(booking.status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot update status from ${booking.status}`,
        });
      }

      if (booking.status === 'start_job_pending' && !booking.startedAt) {
        booking.startedAt = new Date();
      }
      booking.status = status;
      await booking.save();

      await notificationService.notifyUser(booking.userId, {
        type: 'booking_status_updated',
        title: 'Booking Status Updated',
        message: `Your booking status is now ${status.replace(/_/g, ' ')}`,
        bookingId: booking._id,
        providerId,
      });

      return res.status(200).json({
        success: true,
        message: 'Booking status updated successfully',
        data: booking,
      });
    } catch (error) {
      console.error('Update booking status error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error updating booking status',
        error: error.message,
      });
    }
  }

  async markJobComplete(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { pictures, videos, jobCompletedNotes } = req.body || {};

      if (
        (pictures !== undefined &&
          (!Array.isArray(pictures) ||
            pictures.some((url) => typeof url !== 'string'))) ||
        (videos !== undefined &&
          (!Array.isArray(videos) ||
            videos.some((url) => typeof url !== 'string'))) ||
        (jobCompletedNotes !== undefined &&
          (!Array.isArray(jobCompletedNotes) ||
            jobCompletedNotes.some((note) => typeof note !== 'string')))
      ) {
        return res.status(400).json({
          success: false,
          message:
            'pictures, videos, and jobCompletedNotes must be arrays of strings',
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        $or: [{ providerId }, { 'assignedStaff.provider': providerId }],
        status: { $in: ['arrived_at_dropoff', 'in_progress'] },
      }).populate('userId', 'fullName');

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found or not in progress',
        });
      }

      booking.status = 'completed';
      if (booking.businessId) {
        booking.businessStatus = 'completed';
      }
      booking.completedAt = new Date();
      if (pictures !== undefined || videos !== undefined) {
        booking.jobCompletedImages.push({
          pictures: pictures || [],
          videos: videos || [],
        });
      }
      if (jobCompletedNotes !== undefined) {
        booking.jobCompletedNotes.push(...jobCompletedNotes);
      }
      await booking.save();

      if (booking.businessId) {
        await Staff.updateMany(
          {
            business: booking.businessId,
            provider: providerId,
            status: 'ACTIVE',
            'onDuty.active': true,
          },
          { $set: { workStatus: 'available' } },
        );
      }

      // Update provider's completed jobs count
      await Provider.findByIdAndUpdate(providerId, {
        $inc: { completedJobs: 1 },
      });

      const provider = await Provider.findById(providerId).select('fullName');
      const customerId = booking.userId?._id || booking.userId;
      const customerName = booking.userId?.fullName || 'the customer';

      await notificationService.notifyUser(customerId, {
        type: 'booking_completed',
        title: '✅ Service Completed',
        message:
          "Your service has been completed. You have 12 hours to confirm or dispute it, just let us know if anything isn't right. After that, we'll auto-approve and release their payment. Thanks for being with us!",
        bookingId: booking._id,
        providerName: provider?.fullName,
      });

      if (booking.businessId) {
        await notificationService.notifyBusiness(booking.businessId, {
          type: 'booking_status_updated',
          title: 'Staff Completed a Booking',
          message: `Staff ${provider?.fullName || 'A staff member'} completed the ${booking.subCategory?.replace(/_/g, ' ') || 'service'} service for customer ${customerName}. Booking ID: ${booking._id}.`,
          bookingId: booking._id,
          providerId,
        });
      }
      return res.status(200).json({
        success: true,
        message: 'Job marked as complete. Awaiting user confirmation.',
        data: booking,
      });
    } catch (error) {
      console.error('Mark complete error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error marking job as complete',
        error: error.message,
      });
    }
  }

  async rateUser(req, res) {
    try {
      const providerId = req.user.id;
      const { bookingId } = req.params;
      const { score, review } = req.body;
      const numericScore = Number(score);

      if (
        !Number.isFinite(numericScore) ||
        numericScore < 1 ||
        numericScore > 5
      ) {
        return res.status(400).json({
          success: false,
          message: 'Rating score must be between 1 and 5',
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        providerId,
        status: {
          $in: ['completed', 'user_accepted_completion', 'funds_released'],
        },
      }).populate('userId', 'fullName profilePicture');

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Completed booking not found for this provider',
        });
      }

      if (booking.providerRating?.score !== undefined) {
        return res.status(409).json({
          success: false,
          message: 'User has already been rated for this booking',
        });
      }

      const userId = booking.userId?._id || booking.userId;
      const [provider, user] = await Promise.all([
        Provider.findById(providerId).select('fullName profilePicture'),
        Buyer.findById(userId).select('rating reviews'),
      ]);

      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found',
        });
      }

      const ratedAt = new Date();
      booking.providerRating = { score: numericScore, review, ratedAt };
      await booking.save();

      const currentAverage = user.rating?.average || 0;
      const currentCount = user.rating?.count || 0;
      const nextCount = currentCount + 1;
      const nextAverage =
        (currentAverage * currentCount + numericScore) / nextCount;

      user.rating.average = Math.round(nextAverage * 100) / 100;
      user.rating.count = nextCount;
      user.reviews.push({
        bookingId: booking._id,
        providerId,
        providerName: provider?.fullName,
        providerAvatar: provider?.profilePicture,
        score: numericScore,
        review,
        serviceType: booking.serviceType,
        ratedAt,
      });
      await user.save();

      return res.status(201).json({
        success: true,
        message: 'User rated successfully',
        data: booking.providerRating,
      });
    } catch (error) {
      console.error('Rate user error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to rate user',
        error: error.message,
      });
    }
  }

  async getEarnings(req, res) {
    try {
      const providerId = req.user.providerId;
      const { startDate, endDate } = req.query;

      const query = {
        providerId,
        status: 'completed',
      };

      if (startDate && endDate) {
        query.createdAt = {
          $gte: new Date(startDate),
          $lte: new Date(endDate),
        };
      }

      const earnings = await Booking.aggregate([
        { $match: query },
        {
          $group: {
            _id: null,
            totalEarnings: { $sum: '$agreedPrice' },
            platformFees: { $sum: '$serviceFee' },
            netEarnings: {
              $sum: {
                $subtract: [
                  '$agreedPrice',
                  { $multiply: ['$agreedPrice', 0.1] },
                ],
              },
            },
            count: { $sum: 1 },
          },
        },
      ]);

      const result = earnings[0] || {
        totalEarnings: 0,
        platformFees: 0,
        netEarnings: 0,
        count: 0,
      };

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('Get earnings error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching earnings',
        error: error.message,
      });
    }
  }

  async addBankAccount(req, res) {
    try {
      const providerId = req.user.providerId;
      const { accountNumber, bankCode, verifyOnly } = req.body;

      if (!accountNumber || !bankCode) {
        return res.status(400).json({
          success: false,
          message: 'Account number and bank code are required',
        });
      }

      // Verify account with Paystack
      const accountDetails = await paymentService.verifyBankAccount({
        accountNumber,
        bankCode,
      });

      console.log('Account verification response:', accountDetails);

      // If only verifying, return the details without saving
      if (verifyOnly) {
        return res.status(200).json({
          success: true,
          message: 'Account verified',
          data: {
            accountName: accountDetails.accountName,
            accountNumber: accountDetails.accountNumber,
          },
          verificationDetails: accountDetails, // Include full verification response
        });
      }

      // Get bank name from the banks list
      const banks = await paymentService.getBanks();
      const selectedBank = banks.find((bank) => bank.code === bankCode);
      const bankName = selectedBank ? selectedBank.name : '';

      // Save the bank details
      const provider = await Provider.findByIdAndUpdate(
        providerId,
        {
          accountNumber,
          accountName: accountDetails.accountName,
          bankCode,
          bankName, // Save bank name to DB
        },
        { new: true },
      );

      if (!provider) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Bank account added successfully',
        data: {
          accountNumber: provider.accountNumber,
          accountName: provider.accountName,
          bankCode: provider.bankCode,
          bankName: provider.bankName,
        },
        verificationDetails: accountDetails, // Include full verification response
      });
    } catch (error) {
      console.error('Add bank account error:', error);
      console.error('Error details:', error.response?.data || error.message);
      return res.status(500).json({
        success: false,
        message: error.message || 'Error adding bank account',
        error: error.message,
      });
    }
  }

  async verifyBankAccount(req, res) {
    try {
      const { accountNumber, bankCode } = req.body;

      if (!accountNumber || !bankCode) {
        return res.status(400).json({
          success: false,
          message: 'Account number and bank code are required',
        });
      }

      const accountDetails = await paymentService.verifyBankAccount({
        accountNumber,
        bankCode,
      });

      return res.status(200).json({
        success: true,
        data: accountDetails,
      });
    } catch (error) {
      console.error('Verify account error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying bank account',
        error: error.message,
      });
    }
  }

  async getReviews(req, res) {
    try {
      const providerId = req.user.providerId || req.user.id;
      const { page = 1, limit = 10 } = req.query;

      const provider = await Provider.findById(providerId)
        .select('reviews rating')
        .lean();

      if (!provider) {
        return res.status(404).json({
          success: false,
          message: 'Provider not found',
        });
      }

      const allReviews = (provider.reviews || [])
        .filter(
          (item) => item && item.score !== undefined && item.score !== null,
        )
        .sort((a, b) => new Date(b.ratedAt || 0) - new Date(a.ratedAt || 0));

      const startIndex = (page - 1) * limit;
      const reviews = allReviews.slice(startIndex, startIndex + Number(limit));
      const count = allReviews.length;

      return res.status(200).json({
        success: true,
        data: reviews,
        rating: provider.rating,
        totalPages: Math.ceil(count / limit),
        currentPage: parseInt(page),
        total: count,
      });
    } catch (error) {
      console.error('Get reviews error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching reviews',
        error: error.message,
      });
    }
  }
}
module.exports = new ProviderController();
