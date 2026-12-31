const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Admin = require('./Admin.model');
const Provider = require('../../../models/ServiceProvider');
const Buyer = require('../../../models/ServiceUser');
const Business = require('../business/business.model');
const Booking = require('../bookings/Bookings.model.js');
const WalletService = require('../wallet/wallet.service');
const Wallet = require('../wallet/Wallet.model');
const Transaction = require('../transactions/transaction.model');
const notificationService = require('../../services/notification.service');
const paymentService = require('../payment/payment.service');
const DeletedAccount = require('./deletedAccount.model');
const AdminEmailLog = require('./adminEmailLog.model');
const { archiveDeletedAccount } = require('./deletedAccount.service');
const {
  findUserByEmailAcrossDb,
  normalizeEmail,
} = require('../../services/identity.service');
const {
  sendWelcomeEmail,
  sendKycVerificationEmail,
  sendKycDisputeEmail,
  sendBusinessKycVerificationEmail,
  sendBusinessKycDisputeEmail,
  sendAdminInvitationEmail,
  sendAdminCampaignEmail,
  ADMIN_CAMPAIGN_EMAILS,
} = require('../../config/emailVerification');

const ACCESS_TOKEN_EXPIRES_IN = process.env.ACCESS_TOKEN_EXPIRES_IN || '20h';
const STALE_LOCATION_MINUTES = Number(process.env.STALE_LOCATION_MINUTES || 10);

class AdminController {
  constructor() {
    this.deactivateUser = this.deactivateUser.bind(this);
    this.deleteUser = this.deleteUser.bind(this);
    this.getPlatformFeeReport = this.getPlatformFeeReport.bind(this);
    this.getPlatformBalance = this.getPlatformBalance.bind(this);
    this.getUserWalletBalances = this.getUserWalletBalances.bind(this);
    this.clearUserWallets = this.clearUserWallets.bind(this);
    this.getOnlineBusiness = this.getOnlineBusiness.bind(this);
    this.getOnlineBusinesses = this.getOnlineBusinesses.bind(this);
    this.approveBookingCancellation =
      this.approveBookingCancellation.bind(this);
    this.rejectBookingCancellation = this.rejectBookingCancellation.bind(this);
  }

  async approveBookingCancellation(req, res) {
    try {
      const { bookingId } = req.params;
      const { buyerMessage, providerMessage } = req.body;
      if (!buyerMessage?.trim() || !providerMessage?.trim()) {
        return res
          .status(400)
          .json({
            success: false,
            message: 'buyerMessage and providerMessage are required',
          });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        status: 'cancellation_requested',
        'cancellationRequest.status': 'pending',
      });
      if (!booking)
        return res
          .status(404)
          .json({
            success: false,
            message: 'Pending cancellation request not found',
          });
      const amount = Number(
        booking.payment?.escrowAmount ??
          booking.totalAmount ??
          booking.calculatedPrice ??
          0,
      );
      if (!Number.isFinite(amount) || amount <= 0) {
        return res
          .status(400)
          .json({
            success: false,
            message: 'Unable to determine a valid refund amount',
          });
      }

      const reference = `CANCEL-REFUND-${booking._id}`;
      let transaction = await Transaction.findOne({
        reference,
        type: 'refund',
        status: 'completed',
      });
      let wallet;
      if (!transaction) {
        wallet = await WalletService.getOrCreateWallet(booking.userId, 'Buyer');
        const before = {
          available: wallet.balance.available,
          pending: wallet.balance.pending,
          total: wallet.balance.total,
        };
        await wallet.credit(amount, 'refund');
        wallet.totalRefunds = Number(wallet.totalRefunds || 0) + amount;
        await wallet.save();
        const after = {
          available: wallet.balance.available,
          pending: wallet.balance.pending,
          total: wallet.balance.total,
        };
        transaction = await Transaction.create({
          reference,
          type: 'refund',
          to: {
            userId: booking.userId,
            userModel: 'Buyer',
            walletId: wallet._id,
          },
          amount,
          bookingId: booking._id,
          gateway: { name: 'internal' },
          balances: { before, after },
          status: 'completed',
          description: `Wallet refund for cancelled booking #${booking._id}`,
          metadata: {
            purpose: 'booking_cancellation_refund',
            approvedBy: req.user.id,
          },
          completedAt: new Date(),
        });
      }

      booking.status = 'cancelled';
      booking.cancelledBy = req.user.id;
      booking.cancelledByModel = 'Admin';
      booking.cancellationRequest = {
        ...booking.cancellationRequest.toObject?.(),
        status: 'approved',
        reviewedAt: new Date(),
        reviewedBy: req.user.id,
        buyerMessage: buyerMessage.trim(),
        providerMessage: providerMessage.trim(),
        refundAmount: amount,
      };
      if (booking.payment) booking.payment.escrowStatus = 'refunded';
      await booking.save();
      const serviceLabel =
        [booking.serviceType, booking.subCategory]
          .filter(Boolean)
          .join(' · ') || 'Service booking';
      const scheduleLabel = [
        booking.scheduleType,
        booking.scheduleDate,
        booking.scheduledTime,
      ]
        .filter(Boolean)
        .join(' · ');
      const pickupAddress =
        booking.pickupLocation?.address ||
        booking.location?.address ||
        'Not specified';
      const dropoffAddress =
        booking.dropoffLocation?.address || 'Not specified';
      const bookingDetails = `Booking #${booking._id} · ${serviceLabel}${scheduleLabel ? ` · ${scheduleLabel}` : ''} · Pickup/location: ${pickupAddress}${booking.dropoffLocation ? ` · Drop-off: ${dropoffAddress}` : ''}`;
      await notificationService.notifyUser(booking.userId, {
        type: 'booking_cancellation_approved',
        title: 'Cancellation Approved',
        message: `${buyerMessage.trim()}\n\n${bookingDetails}\nRefund: NGN${amount.toLocaleString()} credited to your wallet.`,
        bookingId: booking._id,
        amount,
        serviceType: booking.serviceType,
        subCategory: booking.subCategory,
        scheduleType: booking.scheduleType,
        scheduleDate: booking.scheduleDate,
        scheduledTime: booking.scheduledTime,
        pickupAddress,
        dropoffAddress: booking.dropoffLocation ? dropoffAddress : undefined,
      });
      if (booking.providerId) {
        await notificationService.notifyProvider(booking.providerId, {
          type: 'booking_cancelled',
          title: 'Booking Cancelled',
          message: `${providerMessage.trim()}\n\n${bookingDetails}`,
          bookingId: booking._id,
          serviceType: booking.serviceType,
          subCategory: booking.subCategory,
          scheduleType: booking.scheduleType,
          scheduleDate: booking.scheduleDate,
          scheduledTime: booking.scheduledTime,
          pickupAddress,
          dropoffAddress: booking.dropoffLocation ? dropoffAddress : undefined,
        });
      } else if (booking.businessId) {
        await notificationService.notifyBusiness(booking.businessId, {
          type: 'booking_cancelled',
          title: 'Booking Cancelled',
          message: `${providerMessage.trim()}\n\n${bookingDetails}`,
          bookingId: booking._id,
          serviceType: booking.serviceType,
          subCategory: booking.subCategory,
          scheduleType: booking.scheduleType,
          scheduleDate: booking.scheduleDate,
          scheduledTime: booking.scheduledTime,
          pickupAddress,
          dropoffAddress: booking.dropoffLocation ? dropoffAddress : undefined,
        });
      }
      return res
        .status(200)
        .json({
          success: true,
          message: 'Cancellation approved and refund credited to buyer wallet',
          data: { booking, refund: transaction },
        });
    } catch (error) {
      console.error('Approve booking cancellation error:', error);
      return res
        .status(500)
        .json({
          success: false,
          message: 'Failed to approve cancellation',
          error: error.message,
        });
    }
  }

  async sendCampaignEmail(req, res) {
    try {
      const {
        emails,
        template: requestedTemplate,
        firstName,
        senderName,
        body,
      } = req.body || {};
      const template =
        typeof requestedTemplate === 'string'
          ? Object.keys(ADMIN_CAMPAIGN_EMAILS).find(
              (name) =>
                name.toLowerCase() === requestedTemplate.trim().toLowerCase(),
            )
          : undefined;
      const recipients = Array.isArray(emails) ? emails : [emails];
      if (!ADMIN_CAMPAIGN_EMAILS[template]) {
        return res.status(400).json({
          success: false,
          message: 'Unsupported email template',
          allowedTemplates: Object.keys(ADMIN_CAMPAIGN_EMAILS),
        });
      }
      if (
        !recipients.length ||
        recipients.length > 100 ||
        recipients.some(
          (email) =>
            typeof email !== 'string' ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()),
        )
      ) {
        return res.status(400).json({
          success: false,
          message: 'Provide between 1 and 100 valid email addresses',
        });
      }

      let bodyLines;
      if (template === 'CustomReminderMail') {
        if (
          typeof senderName !== 'string' ||
          !senderName.trim() ||
          senderName.trim().length > 80 ||
          typeof body !== 'string'
        ) {
          return res.status(400).json({
            success: false,
            message: 'CustomReminderMail requires senderName (1-80 characters) and body',
          });
        }
        bodyLines = body.trim().split(/\r?\n/);
        if (
          bodyLines.length < 1 ||
          bodyLines.length > 4 ||
          bodyLines.some((line) => !line.trim() || line.trim().length > 250)
        ) {
          return res.status(400).json({
            success: false,
            message: 'body must contain 1-4 non-empty lines, with no line longer than 250 characters',
          });
        }
        bodyLines = bodyLines.map((line) => line.trim());
      }

      const uniqueRecipients = [
        ...new Set(recipients.map((email) => email.trim().toLowerCase())),
      ];
      const normalizedFirstName =
        typeof firstName === 'string' && firstName.trim()
          ? firstName.trim()
          : 'there';
      const normalizedSenderName =
        template === 'CustomReminderMail' ? senderName.trim() : 'Queen';
      const logRecords = await AdminEmailLog.insertMany(
        uniqueRecipients.map((recipientEmail) => ({
          recipientEmail,
          template,
          subject: ADMIN_CAMPAIGN_EMAILS[template].subject,
          senderName: normalizedSenderName,
          firstName: normalizedFirstName,
          body: bodyLines ? bodyLines.join('\n') : '',
          status: 'pending',
          sentBy: req.user.id,
        })),
      );
      const results = await Promise.allSettled(
        uniqueRecipients.map(async (email, index) => {
          try {
            const result = await sendAdminCampaignEmail(email, template, {
              firstName: normalizedFirstName,
            ...(template === 'CustomReminderMail'
              ? { senderName: normalizedSenderName, bodyLines }
              : {}),
            });
            await AdminEmailLog.updateOne(
              { _id: logRecords[index]._id },
              { $set: { status: 'sent', messageId: result.messageId, error: null } },
            );
            return result;
          } catch (error) {
            await AdminEmailLog.updateOne(
              { _id: logRecords[index]._id },
              { $set: { status: 'failed', error: error.message || 'Email delivery failed' } },
            );
            throw error;
          }
        }),
      );
      const sent = results.filter(
        (result) => result.status === 'fulfilled',
      ).length;
      return res.status(200).json({
        success: sent === results.length,
        message: `Email sent to ${sent} of ${results.length} recipients`,
        data: results.map((result, index) => ({
          logId: logRecords[index]._id,
          email: uniqueRecipients[index],
          success: result.status === 'fulfilled',
          ...(result.status === 'fulfilled'
            ? { messageId: result.value.messageId }
            : { error: result.reason?.message || 'Email delivery failed' }),
        })),
      });
    } catch (error) {
      console.error('Send admin campaign email error:', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to send email' });
    }
  }

  async getCampaignEmailLogs(req, res) {
    try {
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
      const filter = {};
      if (req.query.email) filter.recipientEmail = String(req.query.email).trim().toLowerCase();
      if (req.query.template) {
        const template = Object.keys(ADMIN_CAMPAIGN_EMAILS).find(
          (name) => name.toLowerCase() === String(req.query.template).trim().toLowerCase(),
        );
        if (!template) {
          return res.status(400).json({
            success: false,
            message: 'Unsupported email template',
            allowedTemplates: Object.keys(ADMIN_CAMPAIGN_EMAILS),
          });
        }
        filter.template = template;
      }
      if (req.query.status) {
        if (!['pending', 'sent', 'failed'].includes(String(req.query.status))) {
          return res.status(400).json({ success: false, message: 'status must be pending, sent, or failed' });
        }
        filter.status = String(req.query.status);
      }

      const [items, total] = await Promise.all([
        AdminEmailLog.find(filter)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .populate('sentBy', 'fullName email')
          .lean(),
        AdminEmailLog.countDocuments(filter),
      ]);
      return res.status(200).json({
        success: true,
        count: items.length,
        total,
        page,
        limit,
        pages: Math.ceil(total / limit) || 1,
        data: items,
      });
    } catch (error) {
      console.error('Get admin email logs error:', error);
      return res.status(500).json({ success: false, message: 'Unable to fetch sent email history' });
    }
  }

  async getCampaignEmailLog(req, res) {
    try {
      const item = await AdminEmailLog.findById(req.params.emailLogId)
        .populate('sentBy', 'fullName email')
        .lean();
      if (!item) return res.status(404).json({ success: false, message: 'Email history record not found' });
      return res.status(200).json({ success: true, data: item });
    } catch (error) {
      if (error.name === 'CastError') {
        return res.status(400).json({ success: false, message: 'Invalid email history ID' });
      }
      console.error('Get admin email log error:', error);
      return res.status(500).json({ success: false, message: 'Unable to fetch email history record' });
    }
  }

  async rejectBookingCancellation(req, res) {
    try {
      const { bookingId } = req.params;
      const { buyerMessage, providerMessage } = req.body;
      if (!buyerMessage?.trim() || !providerMessage?.trim()) {
        return res.status(400).json({
          success: false,
          message: 'buyerMessage and providerMessage are required',
        });
      }

      const booking = await Booking.findOne({
        _id: bookingId,
        status: 'cancellation_requested',
        'cancellationRequest.status': 'pending',
      });
      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Pending cancellation request not found',
        });
      }

      const previousStatus = booking.cancellationRequest.previousStatus;
      if (!previousStatus) {
        return res.status(409).json({
          success: false,
          message: 'Previous booking status is unavailable',
        });
      }

      booking.status = previousStatus;
      booking.cancellationRequest = {
        ...booking.cancellationRequest.toObject?.(),
        status: 'rejected',
        reviewedAt: new Date(),
        reviewedBy: req.user.id,
        buyerMessage: buyerMessage.trim(),
        providerMessage: providerMessage.trim(),
      };
      await booking.save();

      await notificationService.notifyUser(booking.userId, {
        type: 'booking_cancellation_rejected',
        title: 'Cancellation Request Rejected',
        message: buyerMessage.trim(),
        bookingId: booking._id,
        serviceType: booking.serviceType,
        subCategory: booking.subCategory,
      });
      if (booking.providerId) {
        await notificationService.notifyProvider(booking.providerId, {
          type: 'booking_cancellation_rejected',
          title: 'Cancellation Request Rejected',
          message: providerMessage.trim(),
          bookingId: booking._id,
          serviceType: booking.serviceType,
          subCategory: booking.subCategory,
        });
      } else if (booking.businessId) {
        await notificationService.notifyBusiness(booking.businessId, {
          type: 'booking_cancellation_rejected',
          title: 'Cancellation Request Rejected',
          message: providerMessage.trim(),
          bookingId: booking._id,
          serviceType: booking.serviceType,
          subCategory: booking.subCategory,
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Cancellation rejected and booking restored',
        data: booking,
      });
    } catch (error) {
      console.error('Reject booking cancellation error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to reject cancellation',
        error: error.message,
      });
    }
  }

  getUserModel(userType) {
    if (userType === 'buyer') return Buyer;
    if (userType === 'provider') return Provider;
    if (userType === 'businessOwner') return Business;
    if (userType === 'admin') return Admin;
    return null;
  }

  buildFeeBreakdown(booking = {}) {
    const pricingBreakdown = booking.pricingBreakdown || {};
    const subtotal = Number(
      pricingBreakdown.subtotal ??
        booking.agreedPrice ??
        booking.totalAmount ??
        booking.budget ??
        0,
    );
    const riderPays = Number(
      pricingBreakdown.riderPaysFinal ??
        booking.calculatedPrice ??
        booking.totalAmount ??
        0,
    );
    const userPlatformFee = Number(
      pricingBreakdown.platformFee ?? booking.serviceFee ?? 0,
    );
    const providerCommissionRaw = Number(
      pricingBreakdown.driverCommission ?? booking.providerCommission ?? 0,
    );
    const totalPlatformFee = Number(
      pricingBreakdown.platformEarns ?? booking.platformEarns ?? 0,
    );
    const providerCommission =
      providerCommissionRaw || Math.max(totalPlatformFee - userPlatformFee, 0);
    const providerReceives = Number(
      pricingBreakdown.driverReceives ??
        booking.driverReceives ??
        booking.providerReceives ??
        Math.max(subtotal - providerCommission, 0),
    );
    const taxCollected = Number(pricingBreakdown.tax ?? 0);

    return {
      subtotal,
      riderPays,
      userPlatformFee,
      providerCommission,
      providerReceives,
      totalPlatformFee,
      taxCollected,
    };
  }

  async getPlatformFeeStats(match = {}) {
    const bookings = await Booking.find(match)
      .select(
        'pricingBreakdown agreedPrice totalAmount budget calculatedPrice serviceFee providerCommission driverReceives providerReceives platformEarns',
      )
      .lean();

    return bookings.reduce(
      (acc, booking) => {
        const breakdown = this.buildFeeBreakdown(booking);

        acc.totalBookings += 1;
        acc.totalSubtotal += breakdown.subtotal;
        acc.totalRiderPays += breakdown.riderPays;
        acc.totalUserPlatformFee += breakdown.userPlatformFee;
        acc.totalProviderCommission += breakdown.providerCommission;
        acc.totalProviderReceives += breakdown.providerReceives;
        acc.totalPlatformFee += breakdown.totalPlatformFee;
        acc.totalTaxCollected += breakdown.taxCollected;

        return acc;
      },
      {
        totalBookings: 0,
        totalSubtotal: 0,
        totalRiderPays: 0,
        totalUserPlatformFee: 0,
        totalProviderCommission: 0,
        totalProviderReceives: 0,
        totalPlatformFee: 0,
        totalTaxCollected: 0,
      },
    );
  }

  async createAdmin(req, res) {
    try {
      const { email, password, fullName } = req.body || {};

      if (!email || !password || !fullName) {
        return res.status(400).json({
          message: 'Email, password, and fullName are required',
        });
      }

      const normalizedEmail = normalizeEmail(email);

      const bootstrapEmails = String(process.env.ADMIN_BOOTSTRAP_EMAILS || '')
        .split(',')
        .map(normalizeEmail)
        .filter(Boolean);
      if (!bootstrapEmails.includes(normalizedEmail)) {
        return res
          .status(403)
          .json({
            success: false,
            message: 'This email is not authorized for super admin bootstrap',
          });
      }

      if ((await Admin.countDocuments({ adminRole: 'super_admin' })) >= 2) {
        return res
          .status(403)
          .json({
            success: false,
            message:
              'Super admin bootstrap is closed. Ask a super admin to invite you.',
          });
      }

      const existing = await findUserByEmailAcrossDb(normalizedEmail);
      if (existing) {
        return res.status(400).json({ message: 'Email already in use' });
      }

      const hashedPassword = await bcrypt.hash(password, 10);
      const admin = await Admin.create({
        email: normalizedEmail,
        password: hashedPassword,
        fullName,
        role: 'admin',
        adminRole: 'super_admin',
        emailVerified: true,
      });

      const token = jwt.sign(
        { id: admin._id, role: 'admin', email: admin.email },
        process.env.JWT_SECRET,
        { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
      );

      return res.status(201).json({
        success: true,
        message: 'Admin created successfully',
        data: {
          id: admin._id,
          email: admin.email,
          fullName: admin.fullName,
          role: admin.role,
          adminRole: admin.adminRole,
          token,
        },
      });
    } catch (error) {
      console.error('Create admin error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error creating admin',
        error: error.message,
      });
    }
  }
  // continued next message
  async inviteAdmin(req, res) {
    try {
      const { email, adminRole, fullName } = req.body || {};
      const allowedRoles = [
        'super_admin',
        'verification_admin',
        'operations_admin',
        'support_admin',
        'finance_admin',
      ];
      if (!email || !allowedRoles.includes(adminRole)) {
        return res
          .status(400)
          .json({
            success: false,
            message: 'A valid email and adminRole are required',
            allowedRoles,
          });
      }
      const normalizedEmail = normalizeEmail(email);
      if (await findUserByEmailAcrossDb(normalizedEmail)) {
        return res
          .status(409)
          .json({ success: false, message: 'Email is already in use' });
      }
      if (
        adminRole === 'super_admin' &&
        (await Admin.countDocuments({ adminRole: 'super_admin' })) >= 2
      ) {
        return res
          .status(409)
          .json({
            success: false,
            message: 'The platform is limited to two super admins',
          });
      }
      const baseUrl = process.env.ADMIN_INVITE_URL || process.env.FRONTEND_URL;
      if (!baseUrl)
        return res
          .status(500)
          .json({
            success: false,
            message: 'Admin invitation URL is not configured',
          });
      const inviteToken = crypto.randomBytes(32).toString('hex');
      const temporaryPassword = await bcrypt.hash(
        crypto.randomBytes(32).toString('hex'),
        10,
      );
      const admin = await Admin.create({
        email: normalizedEmail,
        fullName: String(fullName || 'Invited Admin').trim(),
        password: temporaryPassword,
        role: 'admin',
        adminRole,
        emailVerified: false,
        invitationTokenHash: crypto
          .createHash('sha256')
          .update(inviteToken)
          .digest('hex'),
        invitationExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });
      const inviteLink = `${baseUrl.replace(/\/$/, '')}/admin/accept-invitation?token=${inviteToken}`;
      try {
        await sendAdminInvitationEmail(normalizedEmail, {
          adminName: admin.fullName,
          adminRole,
          invitedBy: req.user.fullName,
          inviteLink,
        });
      } catch (emailError) {
        await Admin.deleteOne({ _id: admin._id });
        throw emailError;
      }
      return res
        .status(201)
        .json({
          success: true,
          message: 'Admin invitation sent',
          data: { id: admin._id, email: admin.email, adminRole },
        });
    } catch (error) {
      console.error('Invite admin error:', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to send admin invitation' });
    }
  }

  async acceptAdminInvitation(req, res) {
    try {
      const { token, password, fullName } = req.body || {};
      if (!token || !password || String(password).length < 8) {
        return res
          .status(400)
          .json({
            success: false,
            message:
              'A valid invitation token and password of at least 8 characters are required',
          });
      }
      const tokenHash = crypto
        .createHash('sha256')
        .update(String(token))
        .digest('hex');
      const admin = await Admin.findOne({
        invitationTokenHash: tokenHash,
        invitationExpiresAt: { $gt: new Date() },
      }).select('+invitationTokenHash');
      if (!admin)
        return res
          .status(400)
          .json({
            success: false,
            message: 'Invitation is invalid or expired',
          });
      admin.password = await bcrypt.hash(password, 10);
      if (fullName?.trim()) admin.fullName = fullName.trim();
      admin.emailVerified = true;
      admin.invitationTokenHash = undefined;
      admin.invitationExpiresAt = undefined;
      await admin.save();
      return res
        .status(200)
        .json({
          success: true,
          message: 'Invitation accepted. You can now log in.',
        });
    } catch (error) {
      console.error('Accept admin invitation error:', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to accept invitation' });
    }
  }

  async loginAdmin(req, res) {
    try {
      const { email, password } = req.body || {};

      if (!email || !password) {
        return res.status(400).json({
          message: 'Email and password are required',
        });
      }

      const normalizedEmail = normalizeEmail(email);

      const admin = await Admin.findOne({ email: normalizedEmail }).select(
        '+password',
      );
      if (!admin) {
        return res.status(400).json({ message: 'Invalid credentials' });
      }

      if (admin.emailVerified === false) {
        return res
          .status(403)
          .json({ message: 'Please verify your email before logging in' });
      }

      const isMatch = await bcrypt.compare(password, admin.password);
      if (!isMatch) {
        return res.status(400).json({ message: 'Invalid credentials' });
      }

      const token = jwt.sign(
        { id: admin._id, role: 'admin', email: admin.email },
        process.env.JWT_SECRET,
        { expiresIn: ACCESS_TOKEN_EXPIRES_IN },
      );

      return res.status(200).json({
        success: true,
        message: 'Login successful',
        data: {
          id: admin._id,
          email: admin.email,
          fullName: admin.fullName,
          role: admin.role,
          adminRole: admin.adminRole,
          token,
        },
      });
    } catch (error) {
      console.error('Admin login error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error logging in',
        error: error.message,
      });
    }
  }

  async verifyKyc(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { providerId } = req.params;
      const { note } = req.body || {};

      if (!providerId) {
        return res.status(400).json({ message: 'providerId is required' });
      }

      const admin = await Admin.findById(req.user.id);
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      const provider = await Provider.findById(providerId);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      const verifiedAt = new Date();
      provider.kycVerified = true;
      provider.kycVerifiedAt = verifiedAt;
      provider.kycVerifiedBy = {
        id: admin._id,
        email: admin.email,
        fullName: admin.fullName,
      };
      provider.availability = provider.availability || {};
      provider.availability.isAvailable = true;
      provider.availability.lastUpdated = verifiedAt;
      if (note) provider.kycVerificationNote = note;

      await provider.save();

      // Send KYC verification confirmation email
      try {
        await sendKycVerificationEmail(provider.email, {
          providerName: provider.fullName || 'Service Provider',
          note: note || '',
        });
      } catch (emailError) {
        console.error('Failed to send KYC verification email:', emailError);
        // Don't fail the request if email sending fails
      }

      return res.status(200).json({
        success: true,
        message: 'KYC verified successfully',
        data: {
          providerId: provider._id,
          kycVerified: provider.kycVerified,
          kycVerifiedAt: provider.kycVerifiedAt,
          kycVerifiedBy: provider.kycVerifiedBy,
          kycVerificationNote: provider.kycVerificationNote,
          availability: provider.availability,
        },
      });
    } catch (error) {
      console.error('Verify KYC error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying KYC',
        error: error.message,
      });
    }
  }

  async verifyBusinessKyc(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { businessId } = req.params;
      const { note } = req.body || {};

      if (!businessId) {
        return res.status(400).json({ message: 'businessId is required' });
      }

      const admin = await Admin.findById(req.user.id);
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      const business = await Business.findById(businessId);
      if (!business) {
        return res.status(404).json({ message: 'Business not found' });
      }

      const verifiedAt = new Date();
      business.kycCompleted = true;
      business.kycVerified = true;
      business.kycVerifiedAt = verifiedAt;
      business.kycVerifiedBy = {
        id: admin._id,
        email: admin.email,
        fullName: admin.fullName,
      };
      business.availability = business.availability || {};
      business.availability.isAvailable = true;
      business.availability.lastUpdated = verifiedAt;
      business.kycRejected = false;
      business.kycRejectedAt = null;
      business.kycRejectedBy = undefined;
      business.kycRejectionReason = undefined;
      business.kycRejectionNote = undefined;
      business.kycLevel = Math.max(business.kycLevel || 0, 2);
      if (note) business.kycVerificationNote = note;

      await business.save();

      try {
        await sendBusinessKycVerificationEmail(business.email, {
          businessName:
            business.BusinessName || business.fullName || 'Business account',
          note: note || '',
        });
      } catch (emailError) {
        console.error(
          'Failed to send business KYC verification email:',
          emailError,
        );
      }

      return res.status(200).json({
        success: true,
        message: 'Business KYC verified successfully',
        data: {
          businessId: business._id,
          kycCompleted: business.kycCompleted,
          kycVerified: business.kycVerified,
          kycVerifiedAt: business.kycVerifiedAt,
          kycVerifiedBy: business.kycVerifiedBy,
          kycVerificationNote: business.kycVerificationNote,
          kycLevel: business.kycLevel,
          availability: business.availability,
        },
      });
    } catch (error) {
      console.error('Verify business KYC error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying business KYC',
        error: error.message,
      });
    }
  }

  async deleteBooking(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { bookingId } = req.params;

      if (!bookingId) {
        return res.status(400).json({ message: 'bookingId is required' });
      }

      const booking = await Booking.findById(bookingId);
      if (!booking) {
        return res.status(404).json({ message: 'Booking not found' });
      }

      await booking.deleteOne();

      return res.status(200).json({
        success: true,
        message: 'Booking deleted successfully',
      });
    } catch (error) {
      console.error('Delete booking error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error deleting booking',
        error: error.message,
      });
    }
  }

  async verifyBuyerKyc(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { buyerId } = req.params;
      const { note } = req.body || {};

      if (!buyerId) {
        return res.status(400).json({ message: 'buyerId is required' });
      }

      const admin = await Admin.findById(req.user.id);
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      const buyer = await Buyer.findById(buyerId);
      if (!buyer) {
        return res.status(404).json({ message: 'Buyer not found' });
      }

      buyer.kycCompleted = true;
      buyer.kycVerified = true;
      buyer.kycVerifiedAt = new Date();
      buyer.kycVerifiedBy = {
        id: admin._id,
        email: admin.email,
        fullName: admin.fullName,
      };
      buyer.kycRejected = false;
      buyer.kycRejectedAt = null;
      buyer.kycRejectedBy = undefined;
      buyer.kycRejectionReason = undefined;
      buyer.kycRejectionNote = undefined;
      buyer.kycLevel = Math.max(buyer.kycLevel || 0, 2);
      if (note) buyer.kycVerificationNote = note;

      await buyer.save();

      let welcomeEmailSent = Boolean(buyer.email);
      if (buyer.email) {
        try {
          const firstName = buyer.fullName
            ? buyer.fullName.trim().split(/\s+/)[0]
            : 'there';
          const baseUrl = process.env.FRONTEND_URL || '';

          await sendWelcomeEmail(buyer.email, {
            firstName,
            year: new Date().getFullYear(),
            appUrl: baseUrl,
            ctaText: 'Explore SabiGuy',
            role: 'buyer',
          });
        } catch (emailError) {
          console.error('Failed to send buyer KYC approval email:', emailError);
          welcomeEmailSent = false;
        }
      }

      return res.status(200).json({
        success: true,
        message: welcomeEmailSent
          ? 'Buyer KYC verified successfully'
          : 'Buyer KYC verified successfully. Welcome email will be sent shortly.',
        data: {
          buyerId: buyer._id,
          kycCompleted: buyer.kycCompleted,
          kycVerified: buyer.kycVerified,
          kycVerifiedAt: buyer.kycVerifiedAt,
          kycVerifiedBy: buyer.kycVerifiedBy,
          kycVerificationNote: buyer.kycVerificationNote,
          kycLevel: buyer.kycLevel,
        },
      });
    } catch (error) {
      console.error('Verify buyer KYC error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying buyer KYC',
        error: error.message,
      });
    }
  }

  async verifyPayment(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { bookingId } = req.params;
      const { note, reference } = req.body || {};
      const referenceFromQuery = req.query?.reference;

      if (!bookingId) {
        return res.status(400).json({ message: 'bookingId is required' });
      }

      const admin = await Admin.findById(req.user.id).select(
        'email fullName role',
      );
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      let paymentReference = reference || referenceFromQuery;
      const booking = await Booking.findById(bookingId).select(
        '_id payment status userId providerId totalAmount serviceType',
      );
      if (!booking) {
        return res.status(404).json({ message: 'Booking not found' });
      }

      if (!paymentReference) {
        paymentReference =
          booking?.payment?.paystackRef ||
          (
            await Transaction.findOne({
              bookingId: booking?._id,
              type: 'payment',
            }).select('reference')
          )?.reference;
      }

      if (!paymentReference) {
        return res.status(404).json({
          message:
            'Payment reference not found. Provide a bookingId or a Paystack reference.',
        });
      }

      const result = await paymentService.verifyPayment(paymentReference, {
        allowExpired: true,
        expectedBookingId: booking._id,
      });

      const updatedBooking = await Booking.findByIdAndUpdate(
        booking._id,
        {
          $set: {
            'payment.verifiedAt': new Date(),
            'payment.verifiedBy': {
              id: admin._id,
              email: admin.email,
              fullName: admin.fullName,
            },
            'payment.verificationMethod': 'paystack',
            'payment.verificationNote': note || null,
          },
        },
        { new: true },
      )
        .populate('userId', 'fullName email')
        .populate('providerId');

      return res.status(200).json({
        success: true,
        message: result.message || 'Payment verified successfully',
        data: {
          booking: updatedBooking,
          transaction: result.transaction,
          verifiedBy: {
            id: admin._id,
            email: admin.email,
            fullName: admin.fullName,
          },
        },
      });
    } catch (error) {
      console.error('Admin payment verify error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error verifying payment',
        error: error.message,
      });
    }
  }

  async reconcileWithdrawal(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { reference } = req.params;
      if (!reference) {
        return res.status(400).json({ message: 'Withdrawal reference is required' });
      }

      const result = await paymentService.reconcileWithdrawal(reference);
      return res.status(200).json({
        success: true,
        message: `Withdrawal is ${result.status}`,
        data: result,
      });
    } catch (error) {
      console.error('Admin withdrawal reconciliation error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error reconciling withdrawal',
        error: error.message,
      });
    }
  }

  async disputeKyc(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { providerId } = req.params;
      const { reason, note } = req.body || {};

      if (!providerId) {
        return res.status(400).json({ message: 'providerId is required' });
      }

      if (!reason) {
        return res.status(400).json({ message: 'reason is required' });
      }

      const admin = await Admin.findById(req.user.id);
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      const provider = await Provider.findById(providerId);
      if (!provider) {
        return res.status(404).json({ message: 'Provider not found' });
      }

      // Mark KYC as rejected/disputed
      provider.kycVerified = false;
      provider.kycRejected = true;
      provider.kycRejectedAt = new Date();
      provider.kycRejectedBy = {
        id: admin._id,
        email: admin.email,
        fullName: admin.fullName,
      };
      provider.kycRejectionReason = reason;
      if (note) provider.kycRejectionNote = note;

      await provider.save();

      // Send KYC dispute/rejection email
      try {
        await sendKycDisputeEmail(provider.email, {
          providerName: provider.fullName || 'Service Provider',
          reason: reason,
          note: note || '',
        });
      } catch (emailError) {
        console.error('Failed to send KYC dispute email:', emailError);
        // Don't fail the request if email sending fails
      }

      return res.status(200).json({
        success: true,
        message: 'KYC disputed successfully',
        data: {
          providerId: provider._id,
          kycVerified: provider.kycVerified,
          kycRejected: provider.kycRejected,
          kycRejectedAt: provider.kycRejectedAt,
          kycRejectedBy: provider.kycRejectedBy,
          kycRejectionReason: provider.kycRejectionReason,
          kycRejectionNote: provider.kycRejectionNote,
        },
      });
    } catch (error) {
      console.error('Dispute KYC error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error disputing KYC',
        error: error.message,
      });
    }
  }

  async disputeBusinessKyc(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { businessId } = req.params;
      const { reason, note } = req.body || {};

      if (!businessId) {
        return res.status(400).json({ message: 'businessId is required' });
      }

      if (!reason) {
        return res.status(400).json({ message: 'reason is required' });
      }

      const admin = await Admin.findById(req.user.id);
      if (!admin) {
        return res.status(404).json({ message: 'Admin not found' });
      }

      const business = await Business.findById(businessId);
      if (!business) {
        return res.status(404).json({ message: 'Business not found' });
      }

      business.kycVerified = false;
      business.kycRejected = true;
      business.kycRejectedAt = new Date();
      business.kycRejectedBy = {
        id: admin._id,
        email: admin.email,
        fullName: admin.fullName,
      };
      business.kycRejectionReason = reason;
      if (note) business.kycRejectionNote = note;

      await business.save();

      try {
        await sendBusinessKycDisputeEmail(business.email, {
          businessName:
            business.BusinessName || business.fullName || 'Business account',
          reason,
          note: note || '',
        });
      } catch (emailError) {
        console.error('Failed to send business KYC dispute email:', emailError);
      }

      return res.status(200).json({
        success: true,
        message: 'Business KYC disputed successfully',
        data: {
          businessId: business._id,
          kycVerified: business.kycVerified,
          kycRejected: business.kycRejected,
          kycRejectedAt: business.kycRejectedAt,
          kycRejectedBy: business.kycRejectedBy,
          kycRejectionReason: business.kycRejectionReason,
          kycRejectionNote: business.kycRejectionNote,
        },
      });
    } catch (error) {
      console.error('Dispute business KYC error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error disputing business KYC',
        error: error.message,
      });
    }
  }

  async getProvidersByJobService(req, res) {
    try {
      const service = String(req.query.service || '').trim();
      if (!service) {
        return res.status(400).json({
          success: false,
          message: 'service query parameter is required',
        });
      }

      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 20, 1),
        100,
      );
      const skip = (page - 1) * limit;
      const escapedService = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const query = {
        'job.service': { $regex: `^${escapedService}$`, $options: 'i' },
        isDeleted: { $ne: true },
      };

      const [providers, total] = await Promise.all([
        Provider.find(query)
          .select(
            'fullName email phoneNumber profilePicture job service rating completedJobs isActive kycVerified createdAt',
          )
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Provider.countDocuments(query),
      ]);

      return res.status(200).json({
        success: true,
        service,
        count: providers.length,
        total,
        page,
        totalPages: Math.ceil(total / limit) || 1,
        data: providers,
      });
    } catch (error) {
      console.error('Get providers by job service error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching providers by job service',
        error: error.message,
      });
    }
  }

  async getBusinessesByCategory(req, res) {
    try {
      const businessCategory = String(req.query.businessCategory || '').trim();
      if (!businessCategory) {
        return res.status(400).json({
          success: false,
          message: 'businessCategory query parameter is required',
        });
      }

      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 20, 1),
        100,
      );
      const skip = (page - 1) * limit;
      const escapedCategory = businessCategory.replace(
        /[.*+?^${}()|[\]\\]/g,
        '\\$&',
      );
      const query = {
        businessCategory: { $regex: `^${escapedCategory}$`, $options: 'i' },
        isDeleted: { $ne: true },
      };

      const [businesses, total] = await Promise.all([
        Business.find(query)
          .select(
            'fullName BusinessName email phoneNumber profilePicture businessCategory cityOfOperation isActive kycVerified createdAt',
          )
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Business.countDocuments(query),
      ]);

      return res.status(200).json({
        success: true,
        businessCategory,
        count: businesses.length,
        total,
        page,
        totalPages: Math.ceil(total / limit) || 1,
        data: businesses,
      });
    } catch (error) {
      console.error('Get businesses by category error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching businesses by category',
        error: error.message,
      });
    }
  }

  async getOnlineProviders(req, res) {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.max(parseInt(req.query.limit, 10) || 20, 1);
      const safeLimit = Math.min(limit, 100);
      const skip = (page - 1) * safeLimit;

      const staleThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );

      const query = {
        isActive: true,
        isDeleted: { $ne: true },
        'availability.isAvailable': true,
        currentLocation: {
          $exists: true,
          $ne: null,
        },
        'currentLocation.coordinates': { $exists: true, $ne: [] },
        lastLocationUpdate: { $gte: staleThreshold },
      };

      const [providers, total] = await Promise.all([
        Provider.find(query)
          .select(
            'fullName profilePicture phoneNumber email job service rating completedJobs availability currentLocation lastLocationUpdate city address kycVerified',
          )
          .sort({ lastLocationUpdate: -1, createdAt: -1 })
          .skip(skip)
          .limit(safeLimit)
          .lean(),
        Provider.countDocuments(query),
      ]);

      const data = providers.map((provider) => {
        const lastLocationUpdate = provider.lastLocationUpdate
          ? new Date(provider.lastLocationUpdate)
          : null;

        return {
          ...provider,
          online: true,
          locationFresh: true,
          locationAgeMinutes: lastLocationUpdate
            ? Math.max(
                0,
                Math.round((Date.now() - lastLocationUpdate.getTime()) / 60000),
              )
            : null,
        };
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        total,
        page,
        totalPages: Math.ceil(total / safeLimit) || 1,
        data,
      });
    } catch (error) {
      console.error('Get online providers error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching online providers',
        error: error.message,
      });
    }
  }

  async getOnlineBuyers(req, res) {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.max(parseInt(req.query.limit, 10) || 20, 1);
      const safeLimit = Math.min(limit, 100);
      const skip = (page - 1) * safeLimit;

      const staleThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );

      const query = {
        isActive: true,
        isDeleted: { $ne: true },
        currentLocation: {
          $exists: true,
          $ne: null,
        },
        'currentLocation.coordinates': { $exists: true, $ne: [] },
        lastLocationUpdate: { $gte: staleThreshold },
      };

      const [buyers, total] = await Promise.all([
        Buyer.find(query)
          .select(
            'fullName profilePicture phoneNumber email job service rating completedJobs availability currentLocation lastLocationUpdate city address kycVerified',
          )
          .sort({ lastLocationUpdate: -1, createdAt: -1 })
          .skip(skip)
          .limit(safeLimit)
          .lean(),
        Buyer.countDocuments(query),
      ]);

      const data = buyers.map((buyer) => {
        const lastLocationUpdate = buyer.lastLocationUpdate
          ? new Date(buyer.lastLocationUpdate)
          : null;

        return {
          ...buyer,
          online: true,
          locationFresh: true,
          locationAgeMinutes: lastLocationUpdate
            ? Math.max(
                0,
                Math.round((Date.now() - lastLocationUpdate.getTime()) / 60000),
              )
            : null,
        };
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        total,
        page,
        totalPages: Math.ceil(total / safeLimit) || 1,
        data,
      });
    } catch (error) {
      console.error('Get online providers error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching online providers',
        error: error.message,
      });
    }
  }

  async getOnlineBusiness(req, res) {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.max(parseInt(req.query.limit, 10) || 20, 1);
      const safeLimit = Math.min(limit, 100);
      const skip = (page - 1) * safeLimit;

      const staleThreshold = new Date(
        Date.now() - STALE_LOCATION_MINUTES * 60 * 1000,
      );

      const query = {
        isActive: true,
        isDeleted: { $ne: true },
        currentLocation: {
          $exists: true,
          $ne: null,
        },
        'currentLocation.coordinates': { $exists: true, $ne: [] },
        lastLocationUpdate: { $gte: staleThreshold },
      };

      const [businesses, total] = await Promise.all([
        Business.find(query)
          .select(
            'fullName BusinessName profilePicture phoneNumber email service rating availability currentLocation lastLocationUpdate cityOfOperation BusinessAddress kycVerified isOnline lastSeenAt',
          )
          .sort({ lastLocationUpdate: -1, createdAt: -1 })
          .skip(skip)
          .limit(safeLimit)
          .lean(),
        Business.countDocuments(query),
      ]);

      const data = businesses.map((business) => {
        const lastLocationUpdate = business.lastLocationUpdate
          ? new Date(business.lastLocationUpdate)
          : null;

        return {
          ...business,
          online: true,
          locationFresh: true,
          locationAgeMinutes: lastLocationUpdate
            ? Math.max(
                0,
                Math.round((Date.now() - lastLocationUpdate.getTime()) / 60000),
              )
            : null,
        };
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        total,
        page,
        totalPages: Math.ceil(total / safeLimit) || 1,
        data,
      });
    } catch (error) {
      console.error('Get online business error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching online business',
        error: error.message,
      });
    }
  }

  // Alias for callers/tests that use the plural form.
  async getOnlineBusinesses(req, res) {
    return this.getOnlineBusiness(req, res);
  }

  async getDashboardStats(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const activeStatuses = [
        'pending_providers',
        'awaiting_provider_acceptance',
        'provider_selected',
        'payment_pending',
        'paid_escrow',
        'paid_escrow_scheduled',
        'start_job_pending',
        'in_progress',
        'arrived_at_pickup',
        'enroute_to_dropoff',
        'arrived_at_dropoff',
      ];
      const completedStatuses = ['completed', 'funds_released'];

      const [
        totalBuyers,
        totalProviders,
        totalAdmins,
        totalBookings,
        activeBookings,
        completedBookings,
        cancelledBookings,
        pendingKycProviders,
        verifiedKycProviders,
        bookingsByStatus,
        revenueOverview,
      ] = await Promise.all([
        Buyer.countDocuments({}),
        Provider.countDocuments({}),
        Admin.countDocuments({}),
        Booking.countDocuments({}),
        Booking.countDocuments({ status: { $in: activeStatuses } }),
        Booking.countDocuments({ status: { $in: completedStatuses } }),
        Booking.countDocuments({ status: 'cancelled' }),
        Provider.countDocuments({ kycCompleted: true, kycVerified: false }),
        Provider.countDocuments({ kycVerified: true }),
        Booking.aggregate([
          { $group: { _id: '$status', count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]),
        Booking.aggregate([
          {
            $match: {
              status: { $in: completedStatuses },
            },
          },
          {
            $project: {
              createdAt: 1,
              platformEarns: { $ifNull: ['$platformEarns', 0] },
            },
          },
          {
            $facet: {
              total: [
                { $group: { _id: null, amount: { $sum: '$platformEarns' } } },
              ],
              last7Days: [
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                { $group: { _id: null, amount: { $sum: '$platformEarns' } } },
              ],
              last30Days: [
                { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                { $group: { _id: null, amount: { $sum: '$platformEarns' } } },
              ],
            },
          },
        ]),
      ]);

      const revenueFacet = revenueOverview?.[0] || {};
      const totalRevenue = revenueFacet.total?.[0]?.amount || 0;
      const last7DaysRevenue = revenueFacet.last7Days?.[0]?.amount || 0;
      const last30DaysRevenue = revenueFacet.last30Days?.[0]?.amount || 0;

      return res.status(200).json({
        success: true,
        data: {
          users: {
            total: totalBuyers + totalProviders,
            buyers: totalBuyers,
            providers: totalProviders,
            admins: totalAdmins,
          },
          bookings: {
            total: totalBookings,
            active: activeBookings,
            completed: completedBookings,
            cancelled: cancelledBookings,
            byStatus: bookingsByStatus.map((item) => ({
              status: item._id,
              count: item.count,
            })),
          },
          kyc: {
            pending: pendingKycProviders,
            verified: verifiedKycProviders,
          },
          revenue: {
            total: totalRevenue,
            last7Days: last7DaysRevenue,
            last30Days: last30DaysRevenue,
          },
        },
      });
    } catch (error) {
      console.error('Admin dashboard stats error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching dashboard statistics',
        error: error.message,
      });
    }
  }

  async getPlatformFeeReport(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { page = 1, limit = 20, status } = req.query;
      const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
      const pageSize = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
      const skip = (pageNumber - 1) * pageSize;

      const match = {};
      if (status) {
        match.status = status;
      }

      const [result] = await Booking.aggregate([
        { $match: match },
        { $sort: { createdAt: -1, _id: -1 } },
        {
          $facet: {
            data: [
              { $skip: skip },
              { $limit: pageSize },
              {
                $lookup: {
                  from: 'buyers',
                  localField: 'userId',
                  foreignField: '_id',
                  as: 'user',
                },
              },
              {
                $lookup: {
                  from: 'providers',
                  localField: 'providerId',
                  foreignField: '_id',
                  as: 'provider',
                },
              },
              {
                $addFields: {
                  user: { $arrayElemAt: ['$user', 0] },
                  provider: { $arrayElemAt: ['$provider', 0] },
                },
              },
              {
                $project: {
                  _id: 1,
                  bookingId: '$_id',
                  reference: 1,
                  serviceType: 1,
                  subCategory: 1,
                  status: 1,
                  createdAt: 1,
                  updatedAt: 1,
                  user: {
                    _id: '$user._id',
                    fullName: '$user.fullName',
                    email: '$user.email',
                    phoneNumber: '$user.phoneNumber',
                  },
                  provider: {
                    _id: '$provider._id',
                    fullName: '$provider.fullName',
                    email: '$provider.email',
                    phoneNumber: '$provider.phoneNumber',
                  },
                  feeBreakdown: {
                    subtotal: {
                      $ifNull: [
                        '$pricingBreakdown.subtotal',
                        {
                          $ifNull: [
                            '$agreedPrice',
                            { $ifNull: ['$totalAmount', '$budget'] },
                          ],
                        },
                      ],
                    },
                    riderPays: {
                      $ifNull: [
                        '$pricingBreakdown.riderPaysFinal',
                        { $ifNull: ['$calculatedPrice', '$totalAmount'] },
                      ],
                    },
                    userPlatformFee: {
                      $ifNull: ['$pricingBreakdown.platformFee', '$serviceFee'],
                    },
                    providerCommission: {
                      $ifNull: [
                        '$pricingBreakdown.driverCommission',
                        '$providerCommission',
                      ],
                    },
                    providerReceives: {
                      $ifNull: [
                        '$pricingBreakdown.driverReceives',
                        { $ifNull: ['$driverReceives', '$providerReceives'] },
                      ],
                    },
                    totalPlatformFee: {
                      $ifNull: [
                        '$pricingBreakdown.platformEarns',
                        '$platformEarns',
                      ],
                    },
                  },
                  payment: 1,
                  pricingBreakdown: 1,
                },
              },
            ],
            total: [{ $count: 'count' }],
          },
        },
      ]);

      const rows = (result?.data || []).map((row) => ({
        ...row,
        feeBreakdown: this.buildFeeBreakdown(row),
      }));
      const total = result?.total?.[0]?.count || 0;
      const summary = await this.getPlatformFeeStats(match);

      return res.status(200).json({
        success: true,
        data: rows,
        summary,
        pagination: {
          total,
          totalPages: Math.ceil(total / pageSize) || 1,
          currentPage: pageNumber,
          perPage: pageSize,
        },
      });
    } catch (error) {
      console.error('Platform fee report error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching platform fee report',
        error: error.message,
      });
    }
  }

  async getPlatformBalance(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const summary = await this.getPlatformFeeStats();
      const balance = {
        available: summary.totalPlatformFee,
        pending: 0,
        total: summary.totalPlatformFee,
        platformFeeCollected: summary.totalUserPlatformFee,
        providerCommissionCollected: summary.totalProviderCommission,
        totalPlatformFeeCollected: summary.totalPlatformFee,
        taxCollected: summary.totalTaxCollected,
        totalCollectedIncludingTax:
          summary.totalPlatformFee + summary.totalTaxCollected,
      };

      return res.status(200).json({
        success: true,
        data: {
          balance,
          revenue: {
            platformFeeCollected: summary.totalUserPlatformFee,
            providerCommissionCollected: summary.totalProviderCommission,
            totalPlatformFeeCollected: summary.totalPlatformFee,
            taxCollected: summary.totalTaxCollected,
            totalCollectedIncludingTax:
              summary.totalPlatformFee + summary.totalTaxCollected,
          },
          source: 'platform-fee-report',
        },
      });
    } catch (error) {
      console.error('Platform balance error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching platform balance',
        error: error.message,
      });
    }
  }

  async getUserWalletBalances(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Admin access required' });
      }

      const { email, userId } = req.query;
      if (email && userId) {
        return res.status(400).json({ success: false, message: 'Provide either email or userId, not both' });
      }

      const customerModels = ['Buyer', 'Provider', 'Business'];
      const baseQuery = { ownerModel: { $in: customerModels } };
      if (email) {
        const profile = await findUserByEmailAcrossDb(email);
        if (!profile || !customerModels.includes(profile.model.modelName)) {
          return res.status(404).json({ success: false, message: 'User not found' });
        }
        baseQuery.ownerId = profile.user._id;
        baseQuery.ownerModel = profile.model.modelName;
      } else if (userId) {
        if (!/^[a-f\d]{24}$/i.test(userId)) {
          return res.status(400).json({ success: false, message: 'userId must be a valid user ID' });
        }
        baseQuery.ownerId = userId;
      }

      if (email || userId) {
        const wallet = await Wallet.findOne(baseQuery).populate({ path: 'ownerId', select: 'email fullName firstName lastName' }).lean();
        if (!wallet) return res.status(404).json({ success: false, message: 'Wallet not found' });
        return res.status(200).json({ success: true, data: wallet });
      }

      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
      const [wallets, total] = await Promise.all([
        Wallet.find(baseQuery)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .populate({ path: 'ownerId', select: 'email fullName firstName lastName' })
          .lean(),
        Wallet.countDocuments(baseQuery),
      ]);

      return res.status(200).json({
        success: true,
        data: wallets,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      });
    } catch (error) {
      console.error('User wallet balances error:', error);
      return res.status(500).json({ success: false, message: 'Error fetching user wallet balances' });
    }
  }

  async clearUserWallets(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Admin access required' });
      }

      const supplied = req.body?.emails ?? req.body?.email;
      const emails = Array.isArray(supplied) ? supplied : [supplied];
      if (!emails.length || emails.some((email) => typeof email !== 'string' || !email.trim())) {
        return res.status(400).json({ success: false, message: 'Provide email or a non-empty array of emails' });
      }

      const normalizedEmails = [...new Set(emails.map(normalizeEmail))];
      if (normalizedEmails.length > 100) {
        return res.status(400).json({ success: false, message: 'A maximum of 100 unique emails is allowed per request' });
      }

      const allowedModels = ['Buyer', 'Provider', 'Business'];
      const results = [];
      const ledgerEntries = [];
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          results.length = 0;
          ledgerEntries.length = 0;
          for (const email of normalizedEmails) {
            const profile = await findUserByEmailAcrossDb(email);
            if (!profile || !allowedModels.includes(profile.model.modelName)) {
              results.push({ email, status: 'user_not_found' });
              continue;
            }

            const wallet = await Wallet.findOne({
              ownerId: profile.user._id,
              ownerModel: profile.model.modelName,
            }).session(session);
            if (!wallet) {
              results.push({ email, status: 'wallet_not_found', userId: String(profile.user._id) });
              continue;
            }

            const before = {
              available: Number(wallet.balance.available || 0),
              pending: Number(wallet.balance.pending || 0),
              total: Number(wallet.balance.total || 0),
              bonus: Number(wallet.balance.bonus || 0),
            };
            const amount = before.available + before.pending + before.bonus;
            if (amount <= 0) {
              results.push({ email, status: 'already_clear', userId: String(profile.user._id), walletId: String(wallet._id) });
              continue;
            }

            wallet.balance.available = 0;
            wallet.balance.pending = 0;
            wallet.balance.bonus = 0;
            wallet.balance.total = 0;
            wallet.lastTransactionAt = new Date();
            await wallet.save({ session });

            ledgerEntries.push({
              reference: `admin_wallet_clear_${crypto.randomUUID()}`,
              type: 'debit',
              from: { userId: profile.user._id, userModel: profile.model.modelName, walletId: wallet._id },
              to: { userModel: 'Platform' },
              amount,
              balances: {
                before: { available: before.available, pending: before.pending, total: before.total },
                after: { available: 0, pending: 0, total: 0 },
              },
              status: 'completed',
              description: 'Wallet cleared by admin',
              metadata: {
                purpose: 'admin_wallet_clear',
                adminId: req.user.id,
                email,
                clearedBonus: before.bonus,
              },
            });
            results.push({ email, status: 'cleared', userId: String(profile.user._id), walletId: String(wallet._id), amountCleared: amount });
          }

          if (ledgerEntries.length) await Transaction.create(ledgerEntries, { session, ordered: true });
        });
      } finally {
        await session.endSession();
      }

      return res.status(200).json({ success: true, data: results });
    } catch (error) {
      console.error('Clear user wallets error:', error);
      return res.status(500).json({ success: false, message: 'Error clearing user wallets' });
    }
  }

  async deactivateUser(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { userType, userId } = req.params;
      const { isActive } = req.body || {};
      const Model = this.getUserModel(userType);

      if (!Model) {
        return res.status(400).json({ message: 'Invalid userType' });
      }

      const user = await Model.findById(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      const nextIsActive = isActive === undefined ? false : !!isActive;
      user.isActive = nextIsActive;
      user.deactivatedAt = nextIsActive ? null : new Date();
      await user.save();

      return res.status(200).json({
        success: true,
        message: nextIsActive ? 'User activated' : 'User deactivated',
        data: {
          id: user._id,
          userType,
          isActive: user.isActive,
          deactivatedAt: user.deactivatedAt,
        },
      });
    } catch (error) {
      console.error('Deactivate user error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error updating user status',
        error: error.message,
      });
    }
  }

  async deleteUser(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { userType, userId } = req.params;
      const mode = String(req.query.mode || 'soft').toLowerCase();
      const Model = this.getUserModel(userType);

      if (!Model) {
        return res.status(400).json({ message: 'Invalid userType' });
      }

      const user = await Model.findById(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      await archiveDeletedAccount({
        user,
        userType,
        deletedBy: req.user.id,
        mode,
      });

      if (mode === 'hard') {
        await Model.deleteOne({ _id: userId });
        return res.status(200).json({
          success: true,
          message: 'User deleted permanently',
          data: { id: userId, userType, mode: 'hard' },
        });
      }

      user.isDeleted = true;
      user.deletedAt = new Date();
      if (user.isActive !== false) {
        user.isActive = false;
        user.deactivatedAt = user.deactivatedAt || new Date();
      }
      await user.save();

      return res.status(200).json({
        success: true,
        message: 'User deleted',
        data: {
          id: user._id,
          userType,
          mode: 'soft',
          isDeleted: user.isDeleted,
          deletedAt: user.deletedAt,
        },
      });
    } catch (error) {
      console.error('Delete user error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error deleting user',
        error: error.message,
      });
    }
  }

  async getDeletedAccounts(req, res) {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ message: 'Admin access required' });
      }

      const { userType, email } = req.query;
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 20, 1),
        100,
      );
      const filter = {};
      if (
        userType &&
        ['buyer', 'provider', 'businessOwner', 'admin'].includes(userType)
      ) {
        filter.userType = userType;
      }
      if (email) {
        filter.email = normalizeEmail(email);
      }

      const [items, total] = await Promise.all([
        DeletedAccount.find(filter)
          .sort({ deletedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        DeletedAccount.countDocuments(filter),
      ]);

      return res.status(200).json({
        success: true,
        count: items.length,
        total,
        page,
        pages: Math.ceil(total / limit) || 1,
        data: items,
      });
    } catch (error) {
      console.error('Get deleted accounts error:', error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching deleted accounts',
        error: error.message,
      });
    }
  }
}

module.exports = new AdminController();
