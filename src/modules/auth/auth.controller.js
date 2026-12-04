const { OAuth2Client } = require('google-auth-library');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const mongoose = require('mongoose');
const Provider = require('../../../models/ServiceProvider');
const BusinessOwner = require('../business/business.model');
const Wallet = require('../wallet/Wallet.model');
const Buyer = require('../../../models/ServiceUser');
const Admin = require('../admin/Admin.model');
const Staff = require('../business/staff.model');
const Booking = require('../bookings/Bookings.model');
const { getPublicStaffStatus } = require('../business/staff-presence');
const authService = require('./auth.service');
const AccountLink = require('./accountLink.model');
const { archiveDeletedAccount } = require('../admin/deletedAccount.service');
const {
  createProviderOnboardingToken,
} = require('../../../middleware/providerOnboardingAuth');
const { notifyAdminTeam } = require('../../services/adminNotification.service');
const { getClientPlatform } = require('../../services/clientPlatform.service');

dotenv.config();
const {
  sendEmailOtp,
  forgotPasswordOtp,
  passwordChangedEmail,
  sendWelcomeEmail,
  sendAccountDeletionOtp,
} = require('../../config/emailVerification');
const {
  findEmailProfiles,
  findPhoneProfiles,
  normalizePhoneNumber,
} = require('../../services/identity.service');

const {
  AppError,
  googleHelper,
  appleHelper,
  passwordHelper,
  emailHelper,
  accountHelper,
} = require('../../shared/utils/auth.helpers');

const roleModelMap = authService.roleModelMap;
const normalizeEmail = authService.normalizeEmail;
const findUserByEmail = authService.findUserByEmail;
const generateAccessToken = authService.generateAccessToken;
const generateRefreshToken = authService.generateRefreshToken;
const getRefreshTokenExpiryDate = authService.getRefreshTokenExpiryDate;
const buildAuthUserPayload = authService.buildAuthUserPayload;
const { passwordMatches } = authService;

const authRoles = Object.keys(roleModelMap);

const findUserByRoleAndEmail = async (role, email, options) => {
  const Model = roleModelMap[role];
  if (!Model) return null;
  return findUserByEmail(Model, email, options);
};

const findUserAcrossRoles = async (email, roles = authRoles) => {
  for (const role of roles) {
    const user = await findUserByRoleAndEmail(
      role,
      email,
      role === 'admin' ? { includePassword: true } : undefined,
    );
    if (user && !user.isDeleted && user.isActive !== false) return { user, role };
  }

  return { user: null, role: null };
};

const resolveLastActiveProfile = async (user, role) => {
  if (!switchableRoles.includes(role)) return { user, role };
  const link = await AccountLink.findOne({
    profiles: { $elemMatch: { role, profileId: user._id } },
  });
  if (!link?.lastActiveRole || !link.lastActiveProfileId) return { user, role };

  const activeEntry = link.profiles.find(
    (entry) => entry.role === link.lastActiveRole &&
      String(entry.profileId) === String(link.lastActiveProfileId),
  );
  const ActiveModel = roleModelMap[link.lastActiveRole];
  if (!activeEntry || !ActiveModel) return { user, role };

  const activeUser = await ActiveModel.findById(activeEntry.profileId);
  if (!activeUser || activeUser.isDeleted || activeUser.isActive === false) {
    return { user, role };
  }
  return { user: activeUser, role: link.lastActiveRole };
};

const persistLastActiveProfile = async (user, role) => {
  if (!switchableRoles.includes(role)) return;
  const link = await AccountLink.findOne({
    profiles: { $elemMatch: { role, profileId: user._id } },
  });
  if (!link) return;
  link.lastActiveRole = role;
  link.lastActiveProfileId = user._id;
  await link.save();
};

const findUserByAppleId = async (appleId, roles = [
  'provider',
  'buyer',
  'businessOwner',
]) => {
  for (const role of roles) {
    const Model = roleModelMap[role];
    if (!Model) continue;
    const user = await Model.findOne({ appleId });
    if (user && !user.isDeleted && user.isActive !== false) return { user, role };
  }
  return { user: null, role: null };
};

exports.googleSignUp = async (req, res) => {
  const { token } = req.body;

  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const { email, googleId, name, picture } =
      await googleHelper.verifyToken(token);
    const normalizedEmail = normalizeEmail(email);

    // Check if email already exists
    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    const existingEmail = existingEmailProfiles.find(
      ({ role }) => role === 'provider',
    );

    if (existingEmail) {
      const user = existingEmail.user;
      let message = 'Account successfully linked and logged in.';

      // If not verified, this implicitly verifies them
      if (!user.emailVerified) {
        message = 'Email verified and account linked successfully.';
      }

      // Link the account (updates isGoogleUser, googleId, authMethods)
      accountHelper.linkGoogleAccount(user, googleId);
      await user.save();

      // Send welcome email if they weren't verified previously
      if (!user.emailVerified) {
        const welcomeSent = await emailHelper.sendWelcomeSafe(user.email, {
          firstName: accountHelper.getFirstName(user.fullName),
          role: user.role,
        });
        if (!welcomeSent) message += ' (Welcome email will be sent shortly)';
      }

      const jwtToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken(user);
      user.refreshToken = refreshToken;
      user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
      await user.save();

      return res.status(200).json({
        message,
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(user),
        newUser: false, // flag for frontend
      });
    }
    if (existingEmailProfiles.some(({ role }) => role !== 'buyer')) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    // Create new provider
    const newUser = new Provider({
      email: normalizedEmail,
      signupPlatform: getClientPlatform(req),
      fullName: name,
      password: null,
      otp: null,
      otpExpiresAt: null,
      emailVerified: true,
      isGoogleUser: true,
      googleId,
      profilePicture: picture,
      role: 'provider',
      kycLevel: 1,
      isOnline: false,
      availability: {
        isAvailable: false,
        lastUpdated: new Date(),
      },
    });

    accountHelper.addAuthMethod(newUser, 'google');
    await newUser.save();
    await notifyAdminTeam({
      event: 'account_created',
      accountType: 'provider',
      account: newUser,
    });

    const welcomeSent = await emailHelper.sendWelcomeSafe(newUser.email, {
      firstName: accountHelper.getFirstName(newUser.fullName),
      role: newUser.role,
    });

    const jwtToken = generateAccessToken(newUser);
    const refreshToken = generateRefreshToken(newUser);
    newUser.refreshToken = refreshToken;
    newUser.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await newUser.save();

    res.status(200).json({
      message: welcomeSent
        ? 'Signup successful! Welcome email sent.'
        : 'Signup successful! Welcome email will be sent shortly.',
      token: jwtToken,
      refreshToken,
      user: buildAuthUserPayload(newUser),
      newUser: true,
    });
  } catch (err) {
    console.error('Google signup failed:', err);
    res
      .status(401)
      .json({ message: 'Google signup failed', error: err.message });
  }
};

exports.googleSignUpBuyer = async (req, res) => {
  const { token } = req.body;

  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const { email, googleId, name, picture } =
      await googleHelper.verifyToken(token);
    const normalizedEmail = normalizeEmail(email);

    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    const existingEmail = existingEmailProfiles.find(
      ({ role }) => role === 'buyer',
    );

    if (existingEmail) {
      const user = existingEmail.user;
      let message = 'Account successfully linked and logged in.';

      if (!user.emailVerified) {
        message = 'Email verified and account linked successfully.';
      }

      accountHelper.linkGoogleAccount(user, googleId);
      await user.save();

      if (!user.emailVerified) {
        const welcomeSent = await emailHelper.sendWelcomeSafe(user.email, {
          firstName: accountHelper.getFirstName(user.fullName),
          role: user.role,
        });
        if (!welcomeSent) message += ' (Welcome email will be sent shortly)';
      }

      const jwtToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken(user);
      user.refreshToken = refreshToken;
      user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
      await user.save();

      return res.status(200).json({
        message,
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(user),
        newUser: false,
      });
    }
    if (
      existingEmailProfiles.some(
        ({ role }) => !['provider', 'businessOwner'].includes(role),
      )
    ) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    // Create new buyer
    const newUser = new Buyer({
      email: normalizedEmail,
      fullName: name,
      password: null,
      profilePicture: picture,
      otp: null,
      otpExpiresAt: null,
      emailVerified: true,
      isGoogleUser: true,
      googleId,
      role: 'buyer',
    });

    accountHelper.addAuthMethod(newUser, 'google');
    await newUser.save();

    const welcomeSent = await emailHelper.sendWelcomeSafe(newUser.email, {
      firstName: accountHelper.getFirstName(newUser.fullName),
      role: newUser.role,
    });

    const jwtToken = generateAccessToken(newUser);
    const refreshToken = generateRefreshToken(newUser);
    newUser.refreshToken = refreshToken;
    newUser.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await newUser.save();

    res.status(200).json({
      message: welcomeSent
        ? 'Signup successful! Welcome email sent.'
        : 'Signup successful! Welcome email will be sent shortly.',
      token: jwtToken,
      refreshToken,
      user: buildAuthUserPayload(newUser),
      newUser: true,
    });
  } catch (err) {
    console.error('Google signup failed:', err);
    res
      .status(401)
      .json({ message: 'Google signup failed', error: err.message });
  }
};

exports.googleLogIn = async (req, res) => {
  const { token } = req.body;

  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const { email, googleId } = await googleHelper.verifyToken(token);
    const normalizedEmail = normalizeEmail(email);

    let { user } = await findUserAcrossRoles(normalizedEmail, [
      'provider',
      'buyer',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }

    if (user.isDeleted) {
      return res.status(403).json({ message: 'Account deleted' });
    }

    if (user.isActive === false) {
      return res.status(403).json({ message: 'Account deactivated' });
    }

    // Hybrid magic: If they exist but aren't a Google user, link them
    if (!user.isGoogleUser) {
      accountHelper.linkGoogleAccount(user, googleId);
    } else if (user.googleId && user.googleId !== googleId) {
      return res.status(401).json({
        message:
          'Google account mismatch. Please use the correct Google account.',
      });
    }

    if (!user.emailVerified) {
      // Auto verify if they logged in with Google successfully
      user.emailVerified = true;
    }

    let loginRole = user.role;
    ({ user, role: loginRole } = await resolveLastActiveProfile(user, loginRole));
    await persistLastActiveProfile(user, loginRole);

    const jwtToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    user.refreshToken = refreshToken;
    user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await user.save();

    res.status(200).json({
      message: 'Login successful',
      token: jwtToken,
      refreshToken,
      role: loginRole,
      user: buildAuthUserPayload(user),
    });
  } catch (err) {
    console.error('Google login failed:', err);
    res
      .status(401)
      .json({ message: 'Google login failed', error: err.message });
  }
};

exports.appleSignUpProvider = async (req, res) => {
  const { token, nonce, fullName } = req.body;
  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const identity = await appleHelper.verifyToken(token, { nonce });
    const { user: existingAppleUser, role: existingAppleRole } =
      await findUserByAppleId(identity.appleId);

    if (existingAppleUser) {
      if (existingAppleRole !== 'provider') {
        return res.status(400).json({
          message: 'Apple account is already linked to an incompatible account type',
        });
      }
      if (existingAppleUser.isDeleted) {
        return res.status(403).json({ message: 'Account deleted' });
      }
      if (existingAppleUser.isActive === false) {
        return res.status(403).json({ message: 'Account deactivated' });
      }
      const jwtToken = generateAccessToken(existingAppleUser);
      const refreshToken = generateRefreshToken(existingAppleUser);
      existingAppleUser.refreshToken = refreshToken;
      existingAppleUser.refreshTokenExpiresAt =
        getRefreshTokenExpiryDate(refreshToken);
      await existingAppleUser.save();
      return res.status(200).json({
        message: 'Login successful',
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(existingAppleUser),
        newUser: false,
      });
    }

    const normalizedEmail = normalizeEmail(identity.email);
    if (!normalizedEmail || !identity.emailVerified) {
      return res.status(400).json({
        message: 'A verified Apple email is required to create an account',
      });
    }

    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    const existingProvider = existingEmailProfiles.find(
      ({ role }) => role === 'provider',
    );
    if (existingProvider) {
      const user = existingProvider.user;
      if (user.isDeleted) {
        return res.status(403).json({ message: 'Account deleted' });
      }
      if (user.isActive === false) {
        return res.status(403).json({ message: 'Account deactivated' });
      }
      if (user.appleId && user.appleId !== identity.appleId) {
        return res.status(401).json({
          message: 'Apple account mismatch. Please use the linked Apple account.',
        });
      }
      const wasEmailVerified = user.emailVerified;
      accountHelper.linkAppleAccount(user, identity.appleId);
      if (!user.fullName && fullName) user.fullName = fullName;
      await user.save();

      let message = 'Apple account linked and login successful.';
      if (!wasEmailVerified) {
        const welcomeSent = await emailHelper.sendWelcomeSafe(user.email, {
          firstName: accountHelper.getFirstName(user.fullName),
          role: user.role,
        });
        if (!welcomeSent) {
          message += ' Welcome email will be sent shortly.';
        }
      }

      const jwtToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken(user);
      user.refreshToken = refreshToken;
      user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
      await user.save();
      return res.status(200).json({
        message,
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(user),
        newUser: false,
      });
    }

    if (existingEmailProfiles.some(({ role }) => role !== 'buyer')) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    const newUser = new Provider({
      email: normalizedEmail,
      signupPlatform: getClientPlatform(req),
      fullName: fullName || '',
      password: null,
      otp: null,
      otpExpiresAt: null,
      emailVerified: true,
      isAppleUser: true,
      appleId: identity.appleId,
      role: 'provider',
      kycLevel: 1,
      isOnline: false,
      availability: {
        isAvailable: false,
        lastUpdated: new Date(),
      },
    });

    accountHelper.addAuthMethod(newUser, 'apple');
    await newUser.save();
    await notifyAdminTeam({
      event: 'account_created',
      accountType: 'provider',
      account: newUser,
    });
    await emailHelper.sendWelcomeSafe(newUser.email, {
      firstName: accountHelper.getFirstName(newUser.fullName),
      role: newUser.role,
    });

    const jwtToken = generateAccessToken(newUser);
    const refreshToken = generateRefreshToken(newUser);
    newUser.refreshToken = refreshToken;
    newUser.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await newUser.save();
    return res.status(200).json({
      message: 'Signup successful via Apple.',
      token: jwtToken,
      refreshToken,
      user: buildAuthUserPayload(newUser),
      newUser: true,
    });
  } catch (err) {
    console.error('Apple provider signup failed:', err);
    return res
      .status(err.status || 500)
      .json({ message: err.message || 'Apple signup failed' });
  }
};

exports.appleSignUpBuyer = async (req, res) => {
  const { token, nonce, fullName } = req.body;
  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const identity = await appleHelper.verifyToken(token, { nonce });
    const { user: existingAppleUser, role: existingAppleRole } =
      await findUserByAppleId(identity.appleId);

    if (existingAppleUser) {
      if (existingAppleRole !== 'buyer') {
        return res.status(400).json({
          message: 'Apple account is already linked to an incompatible account type',
        });
      }
      if (existingAppleUser.isDeleted) {
        return res.status(403).json({ message: 'Account deleted' });
      }
      if (existingAppleUser.isActive === false) {
        return res.status(403).json({ message: 'Account deactivated' });
      }
      const jwtToken = generateAccessToken(existingAppleUser);
      const refreshToken = generateRefreshToken(existingAppleUser);
      existingAppleUser.refreshToken = refreshToken;
      existingAppleUser.refreshTokenExpiresAt =
        getRefreshTokenExpiryDate(refreshToken);
      await existingAppleUser.save();
      return res.status(200).json({
        message: 'Login successful',
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(existingAppleUser),
        newUser: false,
      });
    }

    const normalizedEmail = normalizeEmail(identity.email);
    if (!normalizedEmail || !identity.emailVerified) {
      return res.status(400).json({
        message: 'A verified Apple email is required to create an account',
      });
    }

    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    const existingBuyer = existingEmailProfiles.find(
      ({ role }) => role === 'buyer',
    );
    if (existingBuyer) {
      const user = existingBuyer.user;
      if (user.isDeleted) {
        return res.status(403).json({ message: 'Account deleted' });
      }
      if (user.isActive === false) {
        return res.status(403).json({ message: 'Account deactivated' });
      }
      if (user.appleId && user.appleId !== identity.appleId) {
        return res.status(401).json({
          message: 'Apple account mismatch. Please use the linked Apple account.',
        });
      }
      const wasEmailVerified = user.emailVerified;
      accountHelper.linkAppleAccount(user, identity.appleId);
      if (!user.fullName && fullName) user.fullName = fullName;
      await user.save();

      let message = 'Apple account linked and login successful.';
      if (!wasEmailVerified) {
        const welcomeSent = await emailHelper.sendWelcomeSafe(user.email, {
          firstName: accountHelper.getFirstName(user.fullName),
          role: user.role,
        });
        if (!welcomeSent) {
          message += ' Welcome email will be sent shortly.';
        }
      }

      const jwtToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken(user);
      user.refreshToken = refreshToken;
      user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
      await user.save();
      return res.status(200).json({
        message,
        token: jwtToken,
        refreshToken,
        user: buildAuthUserPayload(user),
        newUser: false,
      });
    }

    if (
      existingEmailProfiles.some(
        ({ role }) => !['provider', 'businessOwner'].includes(role),
      )
    ) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    const newUser = new Buyer({
      email: normalizedEmail,
      fullName: fullName || '',
      password: null,
      otp: null,
      otpExpiresAt: null,
      emailVerified: true,
      isAppleUser: true,
      appleId: identity.appleId,
      role: 'buyer',
    });
    accountHelper.addAuthMethod(newUser, 'apple');
    await newUser.save();

    await emailHelper.sendWelcomeSafe(newUser.email, {
      firstName: accountHelper.getFirstName(newUser.fullName),
      role: newUser.role,
    });
    const jwtToken = generateAccessToken(newUser);
    const refreshToken = generateRefreshToken(newUser);
    newUser.refreshToken = refreshToken;
    newUser.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await newUser.save();
    return res.status(200).json({
      message: 'Signup successful via Apple.',
      token: jwtToken,
      refreshToken,
      user: buildAuthUserPayload(newUser),
      newUser: true,
    });
  } catch (err) {
    console.error('Apple buyer signup failed:', err);
    return res
      .status(err.status || 500)
      .json({ message: err.message || 'Apple signup failed' });
  }
};

exports.appleLogIn = async (req, res) => {
  const { token, nonce } = req.body;
  if (!token) {
    return res.status(400).json({ message: 'Token is required' });
  }

  try {
    const identity = await appleHelper.verifyToken(token, { nonce });
    let result = await findUserByAppleId(identity.appleId);
    let user = result.user;

    if (!user && identity.emailVerified && identity.email) {
      result = await findUserAcrossRoles(normalizeEmail(identity.email), [
        'provider',
        'buyer',
        'businessOwner',
      ]);
      user = result.user;
      if (user) {
        if (user.appleId && user.appleId !== identity.appleId) {
          return res.status(401).json({
            message: 'Apple account mismatch. Please use the linked Apple account.',
          });
        }
        accountHelper.linkAppleAccount(user, identity.appleId);
      }
    }

    if (!user) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    if (user.isDeleted) {
      return res.status(403).json({ message: 'Account deleted' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ message: 'Account deactivated' });
    }

    const jwtToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    user.refreshToken = refreshToken;
    user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await user.save();
    return res.status(200).json({
      message: 'Login successful',
      token: jwtToken,
      refreshToken,
      user: buildAuthUserPayload(user),
    });
  } catch (err) {
    console.error('Apple login failed:', err);
    return res
      .status(err.status || 500)
      .json({ message: err.message || 'Apple login failed' });
  }
};

exports.registerBuyer = async (req, res) => {
  const { email, password, phoneNumber, city, fullName } = req.body;
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhoneNumber = normalizePhoneNumber(phoneNumber);

  try {
    const existingBuyer = await findUserByEmail(Buyer, normalizedEmail);
    if (existingBuyer) {
      if (!existingBuyer.emailVerified) {
        const otp = accountHelper.generateOtp();
        const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
        existingBuyer.otp = otp;
        existingBuyer.otpExpiresAt = otpExpiresAt;
        await existingBuyer.save();

        try {
          await sendEmailOtp(normalizedEmail, otp);
        } catch (OtpError) {
          console.error(
            'Failed to resend signup OTP:',
            normalizedEmail,
            OtpError.message,
          );
        }
        return res.status(200).json({
          message: 'Email not verified. OTP sent to email.',
        });
      }
      return res.status(400).json({ message: 'Email already in use' });
    }

    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    const conflicts = existingEmailProfiles.some(
      ({ role }) => !['provider', 'businessOwner'].includes(role),
    );
    if (conflicts) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    if (normalizedPhoneNumber) {
      const existingPhoneProfiles = await findPhoneProfiles(normalizedPhoneNumber);
      if (existingPhoneProfiles.some(({ role }) => !['provider', 'businessOwner'].includes(role))) {
        return res.status(400).json({ message: 'Phone number already in use by an incompatible account type' });
      }
    }

    let hashedPassword = null;
    if (password) {
      hashedPassword = await passwordHelper.hash(password);
    }

    const otp = accountHelper.generateOtp();
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); // expires in 10 mins

    const newBuyer = new Buyer({
      email: normalizedEmail,
      password: hashedPassword,
      otp,
      otpExpiresAt,
      isVerified: false,
      city,
      fullName,
      phoneNumber: normalizedPhoneNumber || phoneNumber,
      role: 'buyer',
      authMethods: ['email'],
    });

    await newBuyer.save();

    try {
      await sendEmailOtp(normalizedEmail, otp);
    } catch (OtpError) {
      console.error(
        'Failed to send buyer signup OTP:',
        normalizedEmail,
        OtpError.message,
      );
    }
    const token = jwt.sign(
      { id: newBuyer._id, role: newBuyer.role, email: newBuyer.email },
      process.env.JWT_SECRET,
      { expiresIn: '20h' },
    );

    return res.status(201).json({
      message: 'OTP sent to email. Please verify to complete registration.',
      buyer: {
        id: newBuyer._id,
        email: newBuyer.email,
      },
      token,
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Server error:', err });
  }
};

exports.registerProvider = async (req, res) => {
  const { email, password, phoneNumber, fullName } = req.body;
  const normalizedPhoneNumber = normalizePhoneNumber(phoneNumber);

  try {
    const normalizedEmail = normalizeEmail(email);
    const existingProvider = await findUserByEmail(Provider, normalizedEmail);
    if (existingProvider) {
      if (!existingProvider.emailVerified) {
        const otp = accountHelper.generateOtp();
        const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
        existingProvider.otp = otp;
        existingProvider.otpExpiresAt = otpExpiresAt;
        await existingProvider.save();

        try {
          await sendEmailOtp(normalizedEmail, otp);
        } catch (OtpError) {
          console.error(
            'Failed to resend signup OTP:',
            normalizedEmail,
            OtpError.message,
          );
        }
        return res.status(200).json({
          message: 'Email not verified. OTP sent to email.',
        });
      }
      return res.status(400).json({ message: 'Email already in use' });
    }

    const existingEmailProfiles = await findEmailProfiles(normalizedEmail);
    if (existingEmailProfiles.some(({ role }) => role !== 'buyer')) {
      return res.status(400).json({
        message: 'Email already in use by an incompatible account type',
      });
    }

    if (normalizedPhoneNumber) {
      const existingPhoneProfiles = await findPhoneProfiles(normalizedPhoneNumber);
      if (existingPhoneProfiles.some(({ role }) => role !== 'buyer')) {
        return res.status(400).json({ message: 'Phone number already in use by an incompatible account type' });
      }
    }

    let hashedPassword = null;
    if (password) {
      hashedPassword = await passwordHelper.hash(password);
    }

    const otp = accountHelper.generateOtp();
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); // expires in 10 mins

    const newProvider = new Provider({
      email: normalizedEmail,
      signupPlatform: getClientPlatform(req),
      password: hashedPassword,
      otp,
      otpExpiresAt,
      isVerified: false,
      fullName,
      phoneNumber: normalizedPhoneNumber || phoneNumber,
      role: 'provider',
      authMethods: ['email'],
      isOnline: false,
      availability: {
        isAvailable: false,
        lastUpdated: new Date(),
      },
    });

    await newProvider.save();

    try {
      await sendEmailOtp(normalizedEmail, otp);
    } catch (OtpError) {
      console.error(
        'Failed to send provider signup OTP:',
        normalizedEmail,
        OtpError.message,
      );
    }
    await notifyAdminTeam({
      event: 'account_created',
      accountType: 'provider',
      account: newProvider,
    });

    return res.status(201).json({
      message: 'OTP sent to email. Please verify to complete registration.',
      provider: {
        id: newProvider._id,
        email: newProvider.email,
      },
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Server error:', err });
  }
};

exports.verifyEmail = async (req, res) => {
  const { otp } = req.body;
  try {
    let user = await Buyer.findOne({ otp: otp });
    let userType = 'buyer';

    if (!user) {
      user = await Provider.findOne({ otp: otp });
      userType = 'provider';
    }
    if (!user) {
      const BusinessOwner = roleModelMap.businessOwner;
      user = await BusinessOwner.findOne({ otp: otp });
      userType = 'businessOwner';
    }

    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired OTP.' });
    }
    if (Date.now() > user.otpExpiresAt) {
      return res.status(400).json({ message: 'OTP has expired.' });
    }
    if (user.isDeleted) {
      return res.status(403).json({ message: 'Account deleted' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ message: 'Account deactivated' });
    }

    const wasEmailVerified = Boolean(user.emailVerified);
    user.emailVerified = true;
    user.otp = null;
    user.otpExpiresAt = null;
    user.kycLevel = Math.max(user.kycLevel || 0, 1);
    accountHelper.addAuthMethod(user, 'email');

    await user.save();
    let welcomeEmailSent = true;
    if (!wasEmailVerified) {
      try {
        const firstName = user.fullName
          ? user.fullName.trim().split(/\s+/)[0]
          : 'there';
        const baseUrl = process.env.FRONTEND_URL || '';
        await sendWelcomeEmail(user.email, {
          firstName,
          year: new Date().getFullYear(),
          appUrl: baseUrl,
          ctaText: 'Open SabiGuy',
          role: userType,
          // unsubscribeUrl: baseUrl ? `${baseUrl.replace(/\\/$/, "")}/unsubscribe` : "",
        });
      } catch (welcomeError) {
        console.error('Welcome email error:', welcomeError);
        welcomeEmailSent = false;
      }
    }

    let verificationMessage;
    if (wasEmailVerified) {
      verificationMessage = `OTP verified successfully as ${userType}.`;
    } else if (welcomeEmailSent) {
      verificationMessage = `Email verified successfully as ${userType}.`;
    } else {
      verificationMessage = `Email verified successfully as ${userType}. Welcome email will be sent shortly.`;
    }

    const response = { message: verificationMessage };
    if (userType === 'provider') {
      const onboardingToken = createProviderOnboardingToken(user);
      response.onboardingToken = onboardingToken;
      response.token = onboardingToken;
      response.tokenType = 'Bearer';
      response.expiresIn = '30m';
    }

    res.status(200).json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Something went wrong.' });
  }
};

exports.resendOTP = async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = normalizeEmail(email);

  try {
    const { user } = await findUserAcrossRoles(normalizedEmail, [
      'buyer',
      'provider',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(404).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    if (user.emailVerified) {
      return res.status(400).json({ message: 'Email already verified' });
    }

    const now = new Date();
    const lastSent = new Date(user.lastVerificationOtpSentAt);

    if (
      user.lastVerificationOtpSentAt &&
      now.getTime() - lastSent.getTime() < 60 * 1000
    ) {
      return res
        .status(429)
        .json({ message: 'Please wait before requesting another OTP' });
    }

    // Generate new OTP and expiration
    const otp = accountHelper.generateOtp();
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    user.otp = otp;
    user.otpExpiresAt = otpExpiresAt;
    user.lastVerificationOtpSentAt = now;
    await user.save();

    try {
      await sendEmailOtp(normalizedEmail, otp);
    } catch (OtpError) {
      // Don't delete the user on resend failure — they already exist
      return res
        .status(500)
        .json({ message: 'Failed to send OTP. Please try again' });
    }
    return res.status(200).json({ message: 'OTP resent successfully' });
  } catch (err) {
    console.error('Resend OTP error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

exports.login = async (req, res) => {
  const { email, password, role: requestedRole } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }

  const normalizedEmail = normalizeEmail(email);
  const allowedRoles = authRoles;

  const findUserByRole = async (role) => {
    return findUserByRoleAndEmail(
      role,
      normalizedEmail,
      role === 'admin' ? { includePassword: true } : undefined,
    );
  };

  try {
    let user = null;
    let role = null;

    if (requestedRole) {
      if (!allowedRoles.includes(requestedRole)) {
        return res.status(400).json({ message: 'Invalid role' });
      }
      user = await findUserByRole(requestedRole);
      role = requestedRole;
      if (!user) {
        return res.status(400).json({ message: 'Invalid credentials' });
      }
      if ((user.isGoogleUser || user.isAppleUser) && !user.password) {
        return res.status(400).json({
          message: "This account was created with social sign-in. Please log in with that provider, or use 'Forgot Password' to set a password.",
          authMethod: user.isAppleUser ? 'apple' : 'google',
        });
      }
      if (!(await passwordHelper.compare(password, user.password))) {
        return res.status(400).json({ message: 'Invalid credentials' });
      }
    } else {
      const candidates = await Promise.all(
        ['buyer', 'provider', 'admin', 'businessOwner'].map(async (candidateRole) => ({
          role: candidateRole,
          user: await findUserByRole(candidateRole),
        })),
      );
      const matchingCandidates = [];
      for (const candidate of candidates) {
        if (!candidate.user || candidate.user.isDeleted || candidate.user.isActive === false || (candidate.user.isGoogleUser || candidate.user.isAppleUser) && !candidate.user.password) continue;
        if (await passwordHelper.compare(password, candidate.user.password)) {
          matchingCandidates.push(candidate);
        }
      }
      if (matchingCandidates.length === 0) {
        return res.status(400).json({ message: 'Invalid credentials' });
      }
      ({ user, role } = matchingCandidates[0]);
    }

    if (!requestedRole) {
      ({ user, role } = await resolveLastActiveProfile(user, role));
    }

    if (!user) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }

    if (user.isDeleted) {
      return res.status(403).json({ message: 'Account deleted' });
    }

    if (user.isActive === false) {
      return res.status(403).json({ message: 'Account deactivated' });
    }

    if (!user.emailVerified) {
      return res
        .status(403)
        .json({ message: 'Please verify your email before logging in' });
    }

    await persistLastActiveProfile(user, role);

    const token = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    user.refreshToken = refreshToken;
    user.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await user.save();

    res.json({
      message: 'Login successful',
      role,
      email: user.email,
      token,
      // accessToken: token,
      refreshToken,
      id: user._id,
      user: buildAuthUserPayload(user),
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ message: 'Failed to login', error });
  }
};

exports.refreshAuthToken = async (req, res) => {
  const { refreshToken } = req.body;

  if (!refreshToken) {
    return res.status(400).json({
      success: false,
      message: 'refreshToken is required',
    });
  }

  try {
    const decoded = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);

    const Model = roleModelMap[decoded.role];
    const user = Model ? await Model.findById(decoded.id) : null;

    if (!user || user.refreshToken !== refreshToken) {
      return res.status(401).json({
        success: false,
        message: 'Invalid refresh token',
      });
    }

    if (
      user.refreshTokenExpiresAt &&
      new Date(user.refreshTokenExpiresAt).getTime() < Date.now()
    ) {
      return res.status(401).json({
        success: false,
        message: 'Refresh token expired',
      });
    }

    const token = generateAccessToken(user);

    return res.status(200).json({
      success: true,
      // accessToken: token,
      token,
    });
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Refresh token expired or invalid',
      error: error.message,
    });
  }
};

exports.forgotPassword = async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = normalizeEmail(email);

  try {
    const { user } = await findUserAcrossRoles(normalizedEmail, [
      'buyer',
      'provider',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(200).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }
    const otp = accountHelper.generateOtp();

    user.resetOtp = otp;
    user.resetOtpExpires = Date.now() + 10 * 60 * 1000; // 10 min
    await user.save();
    await forgotPasswordOtp(normalizedEmail, otp);

    res.status(201).json({ message: 'Forgot password otp sent to email' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to send OTP email' });
  }
};

exports.resendForgotPasswordOtp = async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = normalizeEmail(email);

  if (!email) {
    return res.status(400).json({ message: 'Email is required' });
  }

  try {
    const { user } = await findUserAcrossRoles(normalizedEmail, [
      'buyer',
      'provider',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(200).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    const now = new Date();
    const lastSent = user.lastResetOtpSentAt
      ? new Date(user.lastResetOtpSentAt)
      : null;

    if (lastSent && now.getTime() - lastSent.getTime() < 60 * 1000) {
      return res
        .status(429)
        .json({ message: 'Please wait before requesting another OTP' });
    }

    const otp = accountHelper.generateOtp();

    user.resetOtp = otp;
    user.resetOtpExpires = Date.now() + 10 * 60 * 1000; // 10 min
    user.lastResetOtpSentAt = now;
    await user.save();

    await forgotPasswordOtp(normalizedEmail, otp);

    return res
      .status(200)
      .json({ message: 'Forgot password OTP resent to email' });
  } catch (error) {
    console.error('Resend forgot password OTP error:', error);
    return res.status(500).json({ message: 'Failed to send OTP email' });
  }
};

exports.verifyResetOtp = async (req, res) => {
  const { email, otp } = req.body;
  const normalizedEmail = normalizeEmail(email);

  try {
    const { user } = await findUserAcrossRoles(normalizedEmail, [
      'buyer',
      'provider',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(400).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    if (!otp || user.resetOtp !== otp || user.resetOtpExpires < Date.now()) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    return res.status(200).json({ message: 'OTP verified successfully' });
  } catch (error) {
    console.error('Verify reset OTP error:', error);
    return res
      .status(500)
      .json({ message: 'Server error', error: error.message });
  }
};

exports.resetPassword = async (req, res) => {
  const { email, otp, newPassword } = req.body;
  const normalizedEmail = normalizeEmail(email);

  //  const isValidPassword = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[@$!%*#?&])[A-Za-z\d@$!%*#?&]{8,}$/.test(newPassword);
  // if (!isValidPassword) {
  //   return res.status(400).json({
  //     message:
  //       'Password must be at least 8 characters long and include a letter, number, and special character',
  //   });
  // }

  try {
    const { user } = await findUserAcrossRoles(normalizedEmail, [
      'buyer',
      'provider',
      'businessOwner',
    ]);

    if (!user) {
      return res.status(400).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }
    if (user.resetOtp !== otp || user.resetOtpExpires < Date.now()) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    user.password = await passwordHelper.hash(newPassword);
    user.resetOtp = undefined;
    user.resetOtpExpires = undefined;
    accountHelper.addAuthMethod(user, 'email');
    await user.save();

    // Non-blocking notification — password is already changed
    const changedAt = accountHelper.formatChangedAt();
    await emailHelper.sendPasswordChangedSafe(
      passwordChangedEmail,
      user.email,
      {
        changedAt,
      },
    );

    res.json({ message: 'Password reset successful' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error:', err });
  }
};

exports.changePassword = async (req, res) => {
  try {
    const userId = req.user.id; // From auth middleware
    const { oldPassword, newPassword } = req.body;

    if (!newPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password is required',
      });
    }
    const strongPassword = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])/;
    if (!strongPassword.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message:
          'Password must contain uppercase, lowercase, number, and special character',
      });
    }
    // Minimum password strength check
    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters long',
      });
    }

    // Find user
    const Model = roleModelMap[req.user.role];
    const user = Model
      ? await Model.findById(userId).select('+password')
      : null;

    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    // Social sign-in users setting their first password
    const isSettingFirstPassword =
      (user.isGoogleUser || user.isAppleUser) && !user.password;

    if (isSettingFirstPassword) {
      // No old password required — they never had one
      if (oldPassword) {
        return res.status(400).json({
          success: false,
          message:
            'You are setting your first password. Do not send oldPassword.',
        });
      }
    } else {
      // Normal change: old password is required
      if (!oldPassword) {
        return res.status(400).json({
          success: false,
          message: 'Old password is required',
        });
      }

      const isMatch = await passwordHelper.compare(oldPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({
          success: false,
          message: 'Old password is incorrect',
        });
      }
    }

    // Hash and save new password
    user.password = await passwordHelper.hash(newPassword);
    accountHelper.addAuthMethod(user, 'email');
    await user.save();

    try {
      const changedAt = accountHelper.formatChangedAt();
      await emailHelper.sendPasswordChangedSafe(
        passwordChangedEmail,
        user.email,
        {
          changedAt,
        },
      );
    } catch (emailError) {
      console.error('Password change email error:', emailError);
      return res.status(500).json({
        success: false,
        message: 'Password changed, but confirmation email failed to send',
      });
    }

    return res.status(200).json({
      success: true,
      message: isSettingFirstPassword
        ? 'Password set successfully. You can now log in with email and password.'
        : 'Password changed successfully',
    });
  } catch (error) {
    console.error('Change password error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error changing password',
    });
  }
};

exports.confirmPassword = async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({
        success: false,
        message: 'Password is required',
      });
    }

    const Model = roleModelMap[req.user.role];
    if (!Model) {
      return res.status(403).json({
        success: false,
        message: 'Password confirmation is not available for this account type',
      });
    }

    const user = await Model.findById(req.user.id).select('+password');
    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    if (!user.password) {
      return res.status(400).json({
        success: false,
        message: 'No password is set for this account',
      });
    }

    const isMatch = await passwordHelper.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Password is incorrect',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Password confirmed successfully',
    });
  } catch (error) {
    console.error('Confirm password error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to confirm password',
    });
  }
};

const getAuthenticatedUserForDeletion = async (req) => {
  const { id, role } = req.user || {};
  if (!id || !role) return null;

  const Model = roleModelMap[role];
  if (!Model) return null;

  return Model.findById(id);
};

exports.initiateAccountDeletion = async (req, res) => {
  try {
    const user = await getAuthenticatedUserForDeletion(req);

    if (!user) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    if (user.isDeleted) {
      return res.status(400).json({ message: 'Account already deleted' });
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    user.accountDeletionOtp = otp;
    user.accountDeletionOtpExpiresAt = otpExpiresAt;
    user.accountDeletionOtpVerified = false;
    await user.save();

    try {
      await sendAccountDeletionOtp(user.email, otp);
    } catch (emailError) {
      console.error('Account deletion OTP email error:', emailError);
      return res.status(500).json({
        message: 'Failed to send deletion OTP. Please try again.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Account deletion OTP sent to your email.',
    });
  } catch (error) {
    console.error('Initiate account deletion error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error initiating account deletion',
      error: error.message,
    });
  }
};

exports.verifyAccountDeletionOtp = async (req, res) => {
  try {
    const user = await getAuthenticatedUserForDeletion(req);

    if (!user) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    if (user.isDeleted) {
      return res.status(400).json({ message: 'Account already deleted' });
    }

    const { otp } = req.body || {};
    if (!otp) {
      return res.status(400).json({ message: 'OTP is required' });
    }

    if (
      !user.accountDeletionOtp ||
      user.accountDeletionOtp !== otp ||
      !user.accountDeletionOtpExpiresAt ||
      new Date(user.accountDeletionOtpExpiresAt).getTime() < Date.now()
    ) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    user.accountDeletionOtpVerified = true;
    await user.save();

    return res.status(200).json({
      success: true,
      message:
        'OTP verified successfully. You can now confirm account deletion.',
    });
  } catch (error) {
    console.error('Verify account deletion OTP error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error verifying account deletion OTP',
      error: error.message,
    });
  }
};

exports.confirmAccountDeletion = async (req, res) => {
  try {
    const user = await getAuthenticatedUserForDeletion(req);

    if (!user) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    if (user.isDeleted) {
      return res.status(400).json({ message: 'Account already deleted' });
    }

    if (!user.accountDeletionOtpVerified) {
      return res.status(400).json({
        message: 'Please verify the deletion OTP first.',
      });
    }

    const { otp } = req.body || {};
    if (!otp) {
      return res.status(400).json({ message: 'OTP is required' });
    }

    if (
      !user.accountDeletionOtp ||
      user.accountDeletionOtp !== otp ||
      !user.accountDeletionOtpExpiresAt ||
      new Date(user.accountDeletionOtpExpiresAt).getTime() < Date.now()
    ) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    await archiveDeletedAccount({
      user,
      userType: req.user.role,
      mode: 'soft',
    });

    const deletionUpdate = {
      $set: {
        isDeleted: true,
        deletedAt: new Date(),
        isActive: false,
        deactivatedAt: new Date(),
        refreshToken: null,
        refreshTokenExpiresAt: null,
        password: null,
        fcmToken: null,
        device: undefined,
        accountDeletionOtp: null,
        accountDeletionOtpExpiresAt: null,
        accountDeletionOtpVerified: false,
      },
      $unset: {
        email: '',
        phoneNumber: '',
      },
    };

    await user.constructor.updateOne({ _id: user._id }, deletionUpdate);

    return res.status(200).json({
      success: true,
      message: 'Account deleted successfully',
    });
  } catch (error) {
    console.error('Confirm account deletion error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error confirming account deletion',
      error: error.message,
    });
  }
};

exports.me = async (req, res) => {
  try {
    const { id, role } = req.user || {};

    if (!id || !role) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    const Model = roleModelMap[role];
    if (!Model) {
      return res.status(403).json({ message: 'Invalid role' });
    }

    const user = await Model.findById(id).select(
      '-password -otp -otpExpiresAt -resetOtp -resetOtpExpires -refreshToken',
    );

    if (!user) {
      return res.status(404).json({
        message:
          "If an account exists for this email, you'll receive instructions shortly.",
      });
    }

    let staffId = null;
    let staffCode = null;
    let staffMemberships = [];
    if (role === "provider") {
      const staffRecords = await Staff.find({ provider: user._id, status: "ACTIVE" })
        .select("staffCode business _id status role services canDoHomeService workStatus clocked_in onDuty clockRequest acceptedAt")
        .lean();
      staffMemberships = staffRecords.map((record) => ({
        ...record,
        membershipStatus: record.status,
        status: getPublicStaffStatus(record.status, user),
        clocked_in: Boolean(record.onDuty?.active),
      }));
      staffId = staffMemberships.length ? staffMemberships[0]._id : null;
      staffCode = staffMemberships.length ? staffMemberships[0].staffCode : null;
    }

    const userData = user.toObject ? user.toObject() : { ...user };
    userData.staffId = staffId;
    userData.staffCode = staffCode;
    userData.staffMemberships = staffMemberships;

    return res.status(200).json({
      success: true,
      data: {
        id: user._id,
        role,
        email: user.email,
        fullName: user.fullName,
        phoneNumber: user.phoneNumber,
        profilePicture: user.profilePicture,
        emailVerified: user.emailVerified,
        staffId,
        staffCode,
        staffMemberships,
        user: userData,
      },
    });
  } catch (error) {
    console.error('Auth me error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error fetching profile',
      error: error.message,
    });
  }
};

const switchableRoles = ['buyer', 'provider', 'businessOwner'];
const normalizeSwitchRole = (role) => (role === 'business' ? 'businessOwner' : role);

const profileSummary = (profile, role) => ({
  profileId: profile._id,
  role,
  email: profile.email,
  fullName: profile.fullName,
  profilePicture: profile.profilePicture || null,
});

exports.getProfiles = async (req, res) => {
  try {
    const { id, role } = req.user || {};
    if (!switchableRoles.includes(role)) {
      return res.status(403).json({
        success: false,
        message: 'This account cannot switch profiles',
      });
    }

    const link = await AccountLink.findOne({
      profiles: { $elemMatch: { role, profileId: id } },
    });
    const entries = link?.profiles?.length
      ? link.profiles
      : [{ role, profileId: id }];
    const profiles = await Promise.all(
      entries.map(async (entry) => {
        const Model = roleModelMap[entry.role];
        if (!Model) return null;
        const profile = await Model.findById(entry.profileId).select(
          'email fullName profilePicture isActive isDeleted',
        );
        if (!profile || profile.isDeleted || profile.isActive === false)
          return null;
        return profileSummary(profile, entry.role);
      }),
    );

    return res.status(200).json({
      success: true,
      profiles: profiles.filter(Boolean),
      activeProfile: { profileId: id, role },
    });
  } catch (error) {
    console.error('Get linked profiles error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to fetch linked profiles' });
  }
};

exports.switchProfile = async (req, res) => {
  try {
    const { id: currentId, role: requestRole } = req.user || {};
    const { targetRole: requestedTargetRole, targetProfileId, targetPassword } = req.body || {};
    const currentRole = normalizeSwitchRole(requestRole);
    const targetRole = normalizeSwitchRole(requestedTargetRole);
    if (
      !switchableRoles.includes(currentRole) ||
      !switchableRoles.includes(targetRole)
    ) {
      return res
        .status(400)
        .json({ success: false, message: 'Unsupported profile role' });
    }
    if (
      !targetProfileId ||
      (String(targetProfileId) === String(currentId) &&
        targetRole === currentRole)
    ) {
      return res.status(400).json({
        success: false,
        message: 'A different target profile is required',
      });
    }

    let sourceLink = await AccountLink.findOne({
      profiles: { $elemMatch: { role: currentRole, profileId: currentId } },
    });
    const isAlreadyLinked = Boolean(
      sourceLink?.profiles?.some(
        (entry) =>
          entry.role === targetRole &&
          String(entry.profileId) === String(targetProfileId),
      ),
    );

    const TargetModel = roleModelMap[targetRole];
    const target =
      await TargetModel.findById(targetProfileId).select('+password');
    if (!target || target.isDeleted || target.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Target profile not found or inactive',
      });
    }

    if (!isAlreadyLinked) {
      let targetCredentialVerified = Boolean(
        targetPassword &&
        target.password &&
        (await passwordHelper.compare(targetPassword, target.password)),
      );
      if (
        !targetCredentialVerified &&
        target.isGoogleUser &&
        target.googleId &&
        req.body?.targetGoogleToken
      ) {
        try {
          const googleIdentity = await googleHelper.verifyToken(
            req.body.targetGoogleToken,
          );
          targetCredentialVerified =
            normalizeEmail(googleIdentity.email) ===
              normalizeEmail(target.email) &&
            googleIdentity.googleId === target.googleId;
        } catch (_error) {
          targetCredentialVerified = false;
        }
      }
      if (!targetCredentialVerified) {
        return res.status(401).json({
          success: false,
          message:
            'Valid target profile credentials are required to link this profile',
        });
      }
      const targetLink = await AccountLink.findOne({
        profiles: { $elemMatch: { role: targetRole, profileId: target._id } },
      });
      if ((sourceLink && sourceLink !== targetLink) || targetLink) {
        return res.status(409).json({
          success: false,
          message:
            'One of these profiles is already linked to another account group',
        });
      }

      const sourceEntry = { role: currentRole, profileId: currentId };
      const targetEntry = { role: targetRole, profileId: target._id };
      if (sourceLink) {
        sourceLink.profiles.push(targetEntry);
        sourceLink.lastActiveRole = targetRole;
        sourceLink.lastActiveProfileId = target._id;
        await sourceLink.save();
      } else {
        sourceLink = await AccountLink.create({
          profiles: [sourceEntry, targetEntry],
          lastActiveRole: targetRole,
          lastActiveProfileId: target._id,
        });
      }
    }

    if (sourceLink) {
      sourceLink.lastActiveRole = targetRole;
      sourceLink.lastActiveProfileId = target._id;
      await sourceLink.save();
    }

    const refreshToken = generateRefreshToken(target);
    target.refreshToken = refreshToken;
    target.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await target.save();

    return res.status(200).json({
      success: true,
      message: 'Profile switched successfully',
      token: generateAccessToken(target),
      refreshToken,
      user: buildAuthUserPayload(target),
      activeProfile: profileSummary(target, targetRole),
    });
  } catch (error) {
    console.error('Switch profile error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to switch profile' });
  }
};

exports.switchToBuyer = async (req, res) => {
  try {
    const { id: sourceId, role: sourceRole } = req.user || {};
    if (!['provider', 'businessOwner'].includes(sourceRole)) {
      return res.status(403).json({
        success: false,
        message: 'Only provider and business profiles can switch to buyer',
      });
    }

    const SourceModel = roleModelMap[sourceRole];
    const source = await SourceModel.findById(sourceId).select('+password');
    if (!source || source.isDeleted || source.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Source profile not found or inactive',
      });
    }
    if (!source.email || !source.emailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Verify your email before creating a buyer profile',
      });
    }

    const sourceLink = await AccountLink.findOne({
      profiles: { $elemMatch: { role: sourceRole, profileId: source._id } },
    });
    const linkedBuyerEntry = sourceLink?.profiles?.find(
      (entry) => entry.role === 'buyer',
    );
    let buyer = linkedBuyerEntry
      ? await Buyer.findById(linkedBuyerEntry.profileId).select('+password')
      : null;
    let buyerProfileCreated = false;

    if (!buyer) {
      if (linkedBuyerEntry && sourceLink) {
        sourceLink.profiles = sourceLink.profiles.filter(
          (entry) =>
            !(
              entry.role === 'buyer' &&
              String(entry.profileId) === String(linkedBuyerEntry.profileId)
            ),
        );
      }
      const existingBuyer = await Buyer.findOne({
        email: normalizeEmail(source.email),
      }).select('+password');
      if (existingBuyer) {
        return res.status(409).json({
          success: false,
          message:
            'A buyer profile already exists for this email. Verify that profile with /auth/switch-profile before switching.',
          buyerProfileId: existingBuyer._id,
        });
      }

      if (source.phoneNumber) {
        const existingPhoneProfiles = await findPhoneProfiles(source.phoneNumber, ['buyer']);
        if (existingPhoneProfiles.length > 0) {
          return res.status(409).json({
            success: false,
            message:
              'This phone number is already used by another buyer profile',
          });
        }
      }

      buyer = new Buyer({
        email: normalizeEmail(source.email),
        password: source.password || null,
        fullName: source.fullName || source.BusinessName || '',
        profilePicture: source.profilePicture || null,
        phoneNumber: source.phoneNumber || undefined,
        city: source.city || source.cityOfOperation || '',
        address: source.address || source.BusinessAddress || '',
        emailVerified: true,
        isGoogleUser: Boolean(source.isGoogleUser),
        googleId: source.googleId || undefined,
        isAppleUser: Boolean(source.isAppleUser),
        appleId: source.appleId || undefined,
        authMethods: Array.isArray(source.authMethods)
          ? [...source.authMethods]
          : [],
        role: 'buyer',
      });
      await buyer.save();
      buyerProfileCreated = true;

      const targetEntry = { role: 'buyer', profileId: buyer._id };
      try {
        if (sourceLink) {
          sourceLink.profiles.push(targetEntry);
          await sourceLink.save();
        } else {
          await AccountLink.create({
            profiles: [
              { role: sourceRole, profileId: source._id },
              targetEntry,
            ],
            lastActiveRole: 'buyer',
            lastActiveProfileId: buyer._id,
          });
        }
      } catch (linkError) {
        await Buyer.deleteOne({ _id: buyer._id });
        throw linkError;
      }
    }

    if (sourceLink) {
      sourceLink.lastActiveRole = 'buyer';
      sourceLink.lastActiveProfileId = buyer._id;
      await sourceLink.save();
    }

    const refreshToken = generateRefreshToken(buyer);
    buyer.refreshToken = refreshToken;
    buyer.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await buyer.save();

    return res.status(200).json({
      success: true,
      message: 'Switched to buyer profile',
      token: generateAccessToken(buyer),
      refreshToken,
      user: buildAuthUserPayload(buyer),
      activeProfile: profileSummary(buyer, 'buyer'),
      buyerProfileCreated,
    });
  } catch (error) {
    console.error('Switch to buyer error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to switch to buyer profile' });
  }
};

exports.switchToProvider = async (req, res) => {
  let providerCreated = false;
  let provider = null;

  try {
    const { id: buyerId, role } = req.user || {};
    if (role !== 'buyer') {
      return res.status(403).json({
        success: false,
        message: 'Only buyer accounts can switch to a provider profile',
      });
    }

    const buyer = await Buyer.findById(buyerId).select('+password +nin');
    if (!buyer || buyer.isDeleted || buyer.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Buyer profile not found or inactive',
      });
    }
    if (!buyer.email || !buyer.emailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Verify your email before creating a provider profile',
      });
    }

    let accountLink = await AccountLink.findOne({
      profiles: { $elemMatch: { role: 'buyer', profileId: buyer._id } },
    });
    const linkedProvider = accountLink?.profiles?.find(
      (profile) => profile.role === 'provider',
    );

    provider = linkedProvider
      ? await Provider.findById(linkedProvider.profileId).select('+password +nin')
      : null;

    if (linkedProvider && !provider && accountLink) {
      accountLink.profiles = accountLink.profiles.filter(
        (profile) =>
          !(profile.role === 'provider' && String(profile.profileId) === String(linkedProvider.profileId)),
      );
    }

    if (!provider) {
      const normalizedEmail = normalizeEmail(buyer.email);
      provider = await Provider.findOne({ email: normalizedEmail }).select('+password +nin');

      if (provider && !provider.emailVerified) {
        return res.status(409).json({
          success: false,
          code: 'PROVIDER_EMAIL_UNVERIFIED',
          message: 'A provider profile exists for this email but its email has not been verified',
        });
      }

      const existingProviderLink = provider
        ? await AccountLink.findOne({
            profiles: { $elemMatch: { role: 'provider', profileId: provider._id } },
          })
        : null;
      if (existingProviderLink && String(existingProviderLink._id) !== String(accountLink?._id)) {
        return res.status(409).json({
          success: false,
          code: 'PROVIDER_ALREADY_LINKED',
          message: 'This provider profile is already linked to another account group',
        });
      }

      if (!provider) {
        if (buyer.phoneNumber) {
          const phoneMatches = await findPhoneProfiles(buyer.phoneNumber, ['provider']);
          if (phoneMatches.length) {
            return res.status(409).json({
              success: false,
              code: 'PROVIDER_PHONE_IN_USE',
              message: 'This phone number is already used by another provider profile',
            });
          }
        }

        provider = new Provider({
          email: normalizedEmail,
          phoneNumber: buyer.phoneNumber || undefined,
          password: buyer.password || null,
          emailVerified: true,
          isGoogleUser: Boolean(buyer.isGoogleUser),
          googleId: buyer.googleId || undefined,
          isAppleUser: Boolean(buyer.isAppleUser),
          appleId: buyer.appleId || undefined,
          authMethods: Array.isArray(buyer.authMethods) ? [...buyer.authMethods] : [],
          fullName: buyer.fullName || '',
          profilePicture: buyer.profilePicture || null,
          dateOfBirth: buyer.dateOfBirth || undefined,
          gender: buyer.gender || undefined,
          city: buyer.city || undefined,
          address: buyer.address || buyer.currentLocation?.address || undefined,
          currentLocation: buyer.currentLocation || undefined,
          nin: buyer.nin || undefined,
          ninImage: buyer.ninImage || undefined,
          ninSlip: buyer.ninSlip || undefined,
          // Provider KYC starts at the verified identity stage. ProfileInfo
          // advances it to level 2 after the user submits provider details.
          kycLevel: 1,
          kycCompleted: false,
          kycVerified: false,
          ninVerified: false,
          ninVerifiedAt: null,
          role: 'provider',
          accountType: 'individual',
          isOnline: false,
          availability: { isAvailable: false, lastUpdated: new Date() },
        });
        await provider.save();
        providerCreated = true;
      }

      const providerEntry = { role: 'provider', profileId: provider._id };
      try {
        if (accountLink) {
          accountLink.profiles.push(providerEntry);
          accountLink.lastActiveRole = 'provider';
          accountLink.lastActiveProfileId = provider._id;
          await accountLink.save();
        } else {
          accountLink = await AccountLink.create({
            profiles: [
              { role: 'buyer', profileId: buyer._id },
              providerEntry,
            ],
            lastActiveRole: 'provider',
            lastActiveProfileId: provider._id,
          });
        }
      } catch (linkError) {
        if (providerCreated) await Provider.deleteOne({ _id: provider._id });
        throw linkError;
      }
    }

    if (!provider || provider.isDeleted || provider.isActive === false) {
      return res.status(404).json({
        success: false,
        message: 'Provider profile not found or inactive',
      });
    }

    if (accountLink) {
      accountLink.lastActiveRole = 'provider';
      accountLink.lastActiveProfileId = provider._id;
      await accountLink.save();
    }

    const refreshToken = generateRefreshToken(provider);
    provider.refreshToken = refreshToken;
    provider.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await provider.save();

    return res.status(200).json({
      success: true,
      message: 'Switched to provider profile',
      token: generateAccessToken(provider),
      refreshToken,
      user: buildAuthUserPayload(provider),
      activeProfile: profileSummary(provider, 'provider'),
      providerProfileCreated: providerCreated,
      nextKycLevel: 2,
    });
  } catch (error) {
    if (providerCreated && provider?._id) {
      const providerLinks = await AccountLink.find({
        profiles: { $elemMatch: { role: 'provider', profileId: provider._id } },
      }).select('_id').lean().catch(() => []);
      await AccountLink.updateMany(
        { _id: { $in: providerLinks.map((link) => link._id) } },
        { $pull: { profiles: { role: 'provider', profileId: provider._id } } },
      ).catch(() => {});
      await AccountLink.deleteMany({
        _id: { $in: providerLinks.map((link) => link._id) },
        profiles: { $size: 0 },
      }).catch(() => {});
      await Provider.deleteOne({ _id: provider._id }).catch(() => {});
    }
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'A provider profile already exists for this email or phone number',
      });
    }
    console.error('Switch to provider error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to switch to provider profile',
    });
  }
};

exports.convertProviderToBusiness = async (req, res) => {
  let business = null;
  let provider = null;
  let walletMoved = false;
  const { id, role } = req.user || {};
  const { BusinessName, BusinessAddress, cacFile } = req.body || {};

  if (role !== 'provider') {
    return res.status(403).json({
      success: false,
      message: 'Only provider accounts can be converted to business accounts',
    });
  }

  const businessName = String(BusinessName || '').trim();
  const businessAddress = String(BusinessAddress || '').trim();
  const cacFileUrl = String(cacFile || '').trim();
  if (!businessName || !businessAddress || !cacFileUrl) {
    return res.status(400).json({
      success: false,
      message: 'BusinessName, BusinessAddress, and cacFile are required',
    });
  }

  try {
    provider = await Provider.findById(id).select('+password +nin');
    if (!provider || provider.isDeleted || provider.isActive === false) {
      return res.status(404).json({ success: false, message: 'Provider account not found or inactive' });
    }
    if (!provider.email || !provider.emailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Verify your email before converting this account',
      });
    }

    const existingBusiness = await BusinessOwner.findOne({
      $or: [
        ...(provider.email ? [{ email: normalizeEmail(provider.email) }] : []),
        ...(provider.phoneNumber ? [{ phoneNumber: provider.phoneNumber }] : []),
      ],
    });
    if (existingBusiness) {
      return res.status(409).json({
        success: false,
        message: 'A business account already exists for this email or phone number',
      });
    }

    const existingWallet = await Wallet.findOne({
      ownerId: id,
      ownerModel: 'Provider',
    });
    business = await BusinessOwner.create({
      email: normalizeEmail(provider.email),
      phoneNumber: provider.phoneNumber,
      password: provider.password,
      signupPlatform: provider.signupPlatform,
      emailVerified: provider.emailVerified,
      isGoogleUser: provider.isGoogleUser,
      googleId: provider.googleId,
      isAppleUser: provider.isAppleUser,
      appleId: provider.appleId,
      authMethods: provider.authMethods,
      fullName: provider.fullName,
      profilePicture: provider.profilePicture,
      dateOfBirth: provider.dateOfBirth,
      accountType: 'business',
      BusinessName: businessName,
      BusinessAddress: businessAddress,
      cacFile: cacFileUrl,
      cityOfOperation: provider.city,
      currentLocation: provider.currentLocation,
      ninSlip: provider.ninSlip,
      nin: provider.nin,
      ninImage: provider.ninImage,
      ninVerified: false,
      ninVerifiedAt: null,
      // Business verification starts over after conversion.
      kycCompleted: false,
      kycVerified: false,
      kycVerifiedAt: null,
      kycVerifiedBy: undefined,
      kycVerificationNote: undefined,
      kycRejected: false,
      kycRejectedAt: null,
      kycRejectedBy: undefined,
      kycRejectionReason: undefined,
      kycRejectionNote: undefined,
      kycLevel: 0,
      service: provider.service,
      availableDays: provider.availableDays,
      businessHours: provider.businessHours,
      servicePlace: provider.servicePlace,
      studioImages: provider.workVisuals,
      payoutAccount: {
        bankName: provider.bankName,
        bankCode: provider.bankCode,
        accountNumber: provider.accountNumber,
        accountName: provider.accountName,
        verified: false,
        paystackRecipientCode: null,
      },
    });

    if (existingWallet) {
      const moved = await Wallet.updateOne(
        { _id: existingWallet._id, ownerId: provider._id, ownerModel: 'Provider' },
        { $set: { ownerId: business._id, ownerModel: 'Business' } },
      );
      if (moved.modifiedCount !== 1) {
        throw new Error('Provider wallet changed during account conversion');
      }
      walletMoved = true;
    }

    const refreshToken = generateRefreshToken(business);
    business.refreshToken = refreshToken;
    business.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await business.save();

    provider.isActive = false;
    provider.deactivatedAt = new Date();
    provider.isDeleted = true;
    provider.deletedAt = new Date();
    provider.refreshToken = undefined;
    provider.refreshTokenExpiresAt = undefined;
    await provider.save();

    try {
      const providerLinks = await AccountLink.find({
        profiles: { $elemMatch: { role: 'provider', profileId: provider._id } },
      }).select('_id').lean();
      await AccountLink.updateMany(
        { _id: { $in: providerLinks.map((link) => link._id) } },
        { $pull: { profiles: { role: 'provider', profileId: provider._id } } },
      );
      await AccountLink.deleteMany({
        _id: { $in: providerLinks.map((link) => link._id) },
        profiles: { $size: 0 },
      });
    } catch (linkError) {
      console.error('Failed to clean up converted provider profile links:', linkError);
    }

    return res.status(200).json({
      success: true,
      message: 'Provider account converted to business account. Business verification is required before use.',
      token: generateAccessToken(business),
      refreshToken,
      user: buildAuthUserPayload(business),
      business: {
        profileId: business._id,
        role: 'businessOwner',
        BusinessName: business.BusinessName,
        BusinessAddress: business.BusinessAddress,
        cacFile: business.cacFile,
        kycVerified: false,
      },
    });
  } catch (error) {
    if (provider && provider.isDeleted) {
      provider.isActive = true;
      provider.deactivatedAt = null;
      provider.isDeleted = false;
      provider.deletedAt = null;
      await provider.save().catch(() => {});
    }
    if (business) {
      if (walletMoved) {
        await Wallet.updateOne(
          { ownerId: business._id, ownerModel: 'Business' },
          { $set: { ownerId: id, ownerModel: 'Provider' } },
        ).catch(() => {});
      }
      await BusinessOwner.deleteOne({ _id: business._id }).catch(() => {});
    }
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'A business account already exists for this email or phone number',
      });
    }
    console.error('Provider to business conversion failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to convert provider account' });
  }
};

exports.convertBusinessToProvider = async (req, res) => {
  let provider = null;
  let business = null;
  let walletMoved = false;
  const { id, role } = req.user || {};
  const targetBusinessId = role === 'admin' ? req.body?.businessId : id;

  if (!['businessOwner', 'admin'].includes(role)) {
    return res.status(403).json({
      success: false,
      message: 'Only business owners or admins can convert a business account to a provider account',
    });
  }
  if (role === 'admin' && !targetBusinessId) {
    return res.status(400).json({
      success: false,
      message: 'businessId is required for admin conversions',
    });
  }
  if (!mongoose.isValidObjectId(targetBusinessId)) {
    return res.status(400).json({ success: false, message: 'A valid businessId is required' });
  }

  try {
    business = await BusinessOwner.findById(targetBusinessId).select('+password +nin +fcmToken');
    if (!business || business.isDeleted || business.isActive === false) {
      return res.status(404).json({ success: false, message: 'Business account not found or inactive' });
    }
    if (!business.email || !business.emailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Verify your email before converting this account',
      });
    }

    const activeStaff = await Staff.exists({
      business: business._id,
      status: { $in: ['ACTIVE', 'INVITED'] },
    });
    if (activeStaff) {
      return res.status(409).json({
        success: false,
        message: 'Remove or resolve active staff invitations and memberships before converting this business account',
      });
    }

    const activeBooking = await Booking.exists({
      businessId: business._id,
      businessStatus: { $in: ['booking_created', 'assigned', 'staff_assigned', 'in_progress'] },
    });
    if (activeBooking) {
      return res.status(409).json({
        success: false,
        message: 'Complete or cancel active business bookings before converting this account',
      });
    }

    const existingProvider = await Provider.findOne({
      $or: [
        ...(business.email ? [{ email: normalizeEmail(business.email) }] : []),
        ...(business.phoneNumber ? [{ phoneNumber: business.phoneNumber }] : []),
      ],
    });
    if (existingProvider) {
      return res.status(409).json({
        success: false,
        message: 'A provider account already exists for this email or phone number',
      });
    }

    const existingWallet = await Wallet.findOne({
      ownerId: business._id,
      ownerModel: 'Business',
    });
    const payoutAccount = business.payoutAccount || {};
    const jobs = (business.service || []).map((service) => ({
      service: business.businessCategory || service.serviceName,
      title: service.serviceName,
      startingPrice: service.fixedPrice == null ? undefined : String(service.fixedPrice),
    }));
    if (jobs.length === 0 && business.businessCategory) {
      jobs.push({ service: business.businessCategory });
    }

    provider = await Provider.create({
      email: normalizeEmail(business.email),
      phoneNumber: business.phoneNumber,
      password: business.password,
      signupPlatform: business.signupPlatform,
      emailVerified: business.emailVerified,
      isGoogleUser: business.isGoogleUser,
      googleId: business.googleId,
      isAppleUser: business.isAppleUser,
      appleId: business.appleId,
      authMethods: business.authMethods,
      fullName: business.fullName,
      profilePicture: business.profilePicture,
      dateOfBirth: business.dateOfBirth,
      city: business.cityOfOperation,
      address: business.currentLocation?.address,
      accountType: 'individual',
      BusinessName: business.BusinessName,
      BusinessAddress: business.BusinessAddress,
      cacFile: business.cacFile,
      ninSlip: business.ninSlip,
      nin: business.nin,
      ninImage: business.ninImage,
      ninVerified: false,
      ninVerifiedAt: null,
      job: jobs,
      service: business.service,
      availableDays: business.availableDays,
      businessHours: business.businessHours,
      servicePlace: business.servicePlace,
      workVisuals: business.studioImages,
      currentLocation: business.currentLocation,
      availability: {
        isAvailable: false,
        lastUpdated: new Date(),
      },
      isOnline: false,
      fcmToken: business.fcmToken,
      notificationPreferences: business.notificationPreferences,
      bankName: payoutAccount.bankName,
      bankCode: payoutAccount.bankCode,
      accountNumber: payoutAccount.accountNumber,
      accountName: payoutAccount.accountName,
      paystackRecipientCode: undefined,
      kycCompleted: Boolean(business.kycCompleted),
      kycVerified: false,
      kycVerifiedAt: null,
      kycVerifiedBy: undefined,
      kycVerificationNote: undefined,
      kycRejected: false,
      kycRejectedAt: null,
      kycRejectedBy: undefined,
      kycRejectionReason: undefined,
      kycRejectionNote: undefined,
      kycLevel: business.kycLevel ?? 0,
    });

    if (existingWallet) {
      const moved = await Wallet.updateOne(
        { _id: existingWallet._id, ownerId: business._id, ownerModel: 'Business' },
        { $set: { ownerId: provider._id, ownerModel: 'Provider' } },
      );
      if (moved.modifiedCount !== 1) {
        throw new Error('Business wallet changed during account conversion');
      }
      walletMoved = true;
    }

    const refreshToken = generateRefreshToken(provider);
    provider.refreshToken = refreshToken;
    provider.refreshTokenExpiresAt = getRefreshTokenExpiryDate(refreshToken);
    await provider.save();

    business.isActive = false;
    business.deactivatedAt = new Date();
    business.isDeleted = true;
    business.deletedAt = new Date();
    business.convertedToIndividual = true;
    business.refreshToken = undefined;
    business.refreshTokenExpiresAt = undefined;
    await business.save();

    try {
      const businessLinks = await AccountLink.find({
        profiles: { $elemMatch: { role: 'businessOwner', profileId: business._id } },
      }).select('_id').lean();
      await AccountLink.updateMany(
        { _id: { $in: businessLinks.map((link) => link._id) } },
        { $pull: { profiles: { role: 'businessOwner', profileId: business._id } } },
      );
      await AccountLink.deleteMany({
        _id: { $in: businessLinks.map((link) => link._id) },
        profiles: { $size: 0 },
      });
    } catch (linkError) {
      console.error('Failed to clean up converted business profile links:', linkError);
    }

    return res.status(200).json({
      success: true,
      message: 'Business account converted to provider account. Provider verification is required before use.',
      token: generateAccessToken(provider),
      refreshToken,
      user: buildAuthUserPayload(provider),
      provider: {
        profileId: provider._id,
        role: 'provider',
        fullName: provider.fullName,
        kycVerified: false,
      },
      business: {
        profileId: business._id,
        convertedToIndividual: business.convertedToIndividual,
      },
    });
  } catch (error) {
    if (provider) {
      if (walletMoved) {
        await Wallet.updateOne(
          { ownerId: provider._id, ownerModel: 'Provider' },
          { $set: { ownerId: business?._id || targetBusinessId, ownerModel: 'Business' } },
        ).catch(() => {});
      }
      await Provider.deleteOne({ _id: provider._id }).catch(() => {});
    }
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'A provider account already exists for this email or phone number',
      });
    }
    console.error('Business to provider conversion failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to convert business account' });
  }
};
