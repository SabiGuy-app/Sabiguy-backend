const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Business = require('./business.model');
const { notifyAdminTeam } = require('../../services/adminNotification.service');
const authService = require('../auth/auth.service');
const {
  sendEmailOtp,
  forgotPasswordOtp,
  passwordChangedEmail,
  sendWelcomeEmail,
} = require('../../config/emailVerification');
const {
  normalizeEmail,
  normalizePhoneNumber,
  findEmailProfiles,
  findPhoneProfiles,
} = require('../../services/identity.service');
const {
  AppError,
  googleHelper,
  appleHelper,
  passwordHelper,
  emailHelper,
  accountHelper,
} = require('../../shared/utils/auth.helpers');

const REFRESH_TOKEN_SECRET =
  authService.REFRESH_TOKEN_SECRET || process.env.JWT_SECRET;

const findBusinessByEmail = async (email, { includePassword = false } = {}) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return null;
  let query = Business.findOne({ email: normalizedEmail });
  if (includePassword) query = query.select('+password');
  return query;
};

const getBusinessProfileById = async (id) => {
  const business = await Business.findById(id).select(
    '-password -otp -emailVerificationExpires -refreshToken -resetOtp -resetOtpExpires',
  );
  if (!business) {
    throw new AppError('Business not found', 404);
  }
  return business;
};

const issueTokens = async (business) => {
  if (!business.accountType) {
    business.accountType = 'business';
  }

  const token = authService.generateAccessToken(business);
  const refreshToken = authService.generateRefreshToken(business);
  business.refreshToken = refreshToken;
  business.refreshTokenExpiresAt =
    authService.getRefreshTokenExpiryDate(refreshToken);
  await business.save();
  return { token, refreshToken };
};

const guardAccountStatus = (business) => {
  if (business.isDeleted) {
    throw new AppError('Account deleted', 403);
  }
  if (business.isActive === false) {
    throw new AppError('Account deactivated', 403);
  }
};

const registerBusiness = async ({ email, password, fullName, phoneNumber, signupPlatform = "unknown" }) => {
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhoneNumber = normalizePhoneNumber(phoneNumber);

  if (!normalizedEmail || !password) {
    throw new AppError('Email and password are required', 400);
  }

  passwordHelper.validateStrength(password);

  const existingBusiness = await findBusinessByEmail(normalizedEmail);
  if (existingBusiness) {
    if (!existingBusiness.emailVerified) {
      const otp = accountHelper.generateOtp();
      existingBusiness.otp = otp;
      existingBusiness.emailVerificationExpires = new Date(
        Date.now() + 10 * 60 * 1000,
      );
      await existingBusiness.save();
      try {
        await sendEmailOtp(normalizedEmail, otp);
      } catch (OtpError) {
        console.error(
          'Failed to resend business signup OTP:',
          normalizedEmail,
          OtpError.message,
        );
      }
      return {
        resend: true,
        message: 'Email not verified. OTP resent to email.',
      };
    }
    throw new AppError('Email already in use', 400);
  }

  const existingProfiles = await findEmailProfiles(normalizedEmail);
  if (existingProfiles.some(({ role }) => role !== 'buyer')) {
    throw new AppError('Email already in use by an incompatible account type', 400);
  }

  if (normalizedPhoneNumber) {
    const existingPhoneProfiles = await findPhoneProfiles(normalizedPhoneNumber);
    if (existingPhoneProfiles.some(({ role }) => role !== 'buyer')) {
      throw new AppError('Phone number already in use by an incompatible account type', 400);
    }
  }

  const hashedPassword = await passwordHelper.hash(password);
  const otp = accountHelper.generateOtp();
  const emailVerificationExpires = new Date(Date.now() + 10 * 60 * 1000);

  const newBusiness = new Business({
    email: normalizedEmail,
    signupPlatform,
    password: hashedPassword,
    fullName,
    phoneNumber: normalizedPhoneNumber || undefined,
    accountType: 'business',
    otp,
    emailVerificationExpires,
    emailVerified: false,
    role: 'businessOwner',
    authMethods: ['email'],
    kycLevel: 1,
    
  });

  await newBusiness.save();
  await notifyAdminTeam({ event: 'account_created', accountType: 'business', account: newBusiness });
  try {
    await sendEmailOtp(normalizedEmail, otp);
  } catch (OtpError) {
    console.error(
      'Failed to send business signup OTP:',
      normalizedEmail,
      OtpError.message,
    );
  }

  const token = authService.generateAccessToken(newBusiness);
  return {
    message: 'OTP sent to email. Please verify to complete registration.',
    business: { id: newBusiness._id, email: newBusiness.email },
    token,
  };
};

const verifyBusinessEmail = async (email, otp) => {
  if (!email || !otp) {
    throw new AppError('Email and OTP are required', 400);
  }

  const normalizedEmail = normalizeEmail(email);
  const business = await Business.findOne({ email: normalizedEmail, otp });

  if (!business) {
    throw new AppError('Invalid or expired OTP', 400);
  }

  if (
    !business.emailVerificationExpires ||
    new Date() > new Date(business.emailVerificationExpires)
  ) {
    throw new AppError('OTP has expired', 400);
  }

  business.emailVerified = true;
  business.otp = null;
  business.emailVerificationExpires = null;
  business.kycLevel = 1;
  accountHelper.addAuthMethod(business, 'email');
  await business.save();

  await emailHelper.sendBusinessWelcomeEmailSafe(business.email, {
    firstName: accountHelper.getFirstName(business.fullName),
    role: business.role,
  });

  return { message: 'Email verified successfully as businessOwner.' };
};

const resendBusinessOtp = async (email) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new AppError('Email is required', 400);
  }

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('Business not found', 404);
  }

  if (business.emailVerified) {
    throw new AppError('Email already verified', 400);
  }

  // Rate-limit: 1 OTP per 60 seconds
  const now = new Date();
  const lastSent = business.lastVerificationOtpSentAt
    ? new Date(business.lastVerificationOtpSentAt)
    : null;
  if (lastSent && now.getTime() - lastSent.getTime() < 60 * 1000) {
    throw new AppError('Please wait before requesting another OTP', 429);
  }

  const otp = accountHelper.generateOtp();
  business.otp = otp;
  business.emailVerificationExpires = new Date(Date.now() + 10 * 60 * 1000);
  business.lastVerificationOtpSentAt = now;
  await business.save();
  await sendEmailOtp(normalizedEmail, otp);

  return { message: 'OTP resent successfully' };
};

const loginBusiness = async ({ email, password }) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !password) {
    throw new AppError('Email and password are required', 400);
  }

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('Invalid credentials', 400);
  }

  guardAccountStatus(business);

  if (!business.emailVerified) {
    throw new AppError('Please verify your email before logging in', 403);
  }

  // Social sign-in user trying email/password login
  if ((business.isGoogleUser || business.isAppleUser) && !business.password) {
    throw new AppError(
      "This account was created with social sign-in. Please log in with that provider, or use 'Forgot Password' to set a password.",
      400,
    );
  }

  const isMatch = await passwordHelper.compare(password, business.password);
  if (!isMatch) {
    throw new AppError('Invalid credentials', 400);
  }

  const { token, refreshToken } = await issueTokens(business);

  return {
    message: 'Login successful',
    token,
    refreshToken,
    user: authService.buildAuthUserPayload(business),
  };
};

const googleAuthBusiness = async (
  token,
  signupPlatform = 'unknown',
  allowCreate = false,
) => {
  if (!token) {
    throw new AppError('Token is required', 400);
  }

  const { email, googleId, name, picture } =
    await googleHelper.verifyToken(token);
  const normalizedEmail = normalizeEmail(email);

  if (!normalizedEmail) {
    throw new AppError('Invalid email returned from Google', 400);
  }

  let business = await Business.findOne({ email: normalizedEmail });

  if (business) {
    guardAccountStatus(business);

    let message = 'Login successful';

    // Case 1: Unverified account — verify + link Google
    if (!business.emailVerified) {
      business.emailVerified = true;
      business.otp = null;
      business.emailVerificationExpires = null;
      message = 'Email verified and account linked successfully.';
    }

    // Case 2: Existing email-only user — link Google account
    if (!business.isGoogleUser) {
      accountHelper.linkGoogleAccount(business, googleId);
      message = 'Google account linked successfully.';
    } else if (business.googleId && business.googleId !== googleId) {
      // Case 3: Google ID mismatch
      throw new AppError(
        'Google account mismatch. Please use the correct Google account.',
        401,
      );
    }

    // Update profile picture if missing
    if (!business.profilePicture && picture) {
      business.profilePicture = picture;
    }

    const { token: jwtToken, refreshToken } = await issueTokens(business);

    return {
      message,
      token: jwtToken,
      refreshToken,
      user: authService.buildAuthUserPayload(business),
      newUser: false,
    };
  }

  // No business account — check if email is used by another role
  const existingProfiles = await findEmailProfiles(normalizedEmail);
  if (existingProfiles.some(({ role }) => role !== 'buyer')) {
    throw new AppError('Email already in use by an incompatible account type', 400);
  }

  if (!allowCreate) {
    throw new AppError('Invalid credentials', 400);
  }

  // Create new business with Google
  business = new Business({
    email: normalizedEmail,
    signupPlatform,
    password: null,
    fullName: name,
    isGoogleUser: true,
    googleId,
    emailVerified: true,
    profilePicture: picture,
    role: 'businessOwner',
    authMethods: ['google'],
    accountType: 'business',
    kycLevel: 1,
  });

  const { token: jwtToken, refreshToken } = await issueTokens(business);

  await notifyAdminTeam({ event: 'account_created', accountType: 'business', account: business });

  await emailHelper.sendBusinessWelcomeEmailSafe(normalizedEmail, {
    firstName: accountHelper.getFirstName(name),
    role: business.role,
  });

  return {
    message: 'Signup successful via Google.',
    token: jwtToken,
    refreshToken,
    user: authService.buildAuthUserPayload(business),
    newUser: true,
  };
};

const googleSignUpBusiness = (token, signupPlatform = 'unknown') =>
  googleAuthBusiness(token, signupPlatform, true);
const googleLogInBusiness = (token, signupPlatform = 'unknown') =>
  googleAuthBusiness(token, signupPlatform, false);

const appleAuthBusiness = async (
  token,
  signupPlatform = 'unknown',
  nonce,
  fullName,
  allowCreate = false,
) => {
  if (!token) {
    throw new AppError('Token is required', 400);
  }

  const identity = await appleHelper.verifyToken(token, { nonce });
  let business = await Business.findOne({ appleId: identity.appleId });

  if (business) {
    guardAccountStatus(business);
    const { token: jwtToken, refreshToken } = await issueTokens(business);
    return {
      message: 'Login successful',
      token: jwtToken,
      refreshToken,
      user: authService.buildAuthUserPayload(business),
      newUser: false,
    };
  }

  const normalizedEmail = normalizeEmail(identity.email);
  if (!normalizedEmail || !identity.emailVerified) {
    throw new AppError(
      'A verified Apple email is required to create or link an account',
      400,
    );
  }

  business = await findBusinessByEmail(normalizedEmail);
  if (business) {
    guardAccountStatus(business);
    if (business.appleId && business.appleId !== identity.appleId) {
      throw new AppError(
        'Apple account mismatch. Please use the linked Apple account.',
        401,
      );
    }

    accountHelper.linkAppleAccount(business, identity.appleId);
    if (!business.fullName && fullName) business.fullName = fullName;
    const { token: jwtToken, refreshToken } = await issueTokens(business);
    return {
      message: 'Apple account linked and login successful.',
      token: jwtToken,
      refreshToken,
      user: authService.buildAuthUserPayload(business),
      newUser: false,
    };
  }

  const existingProfiles = await findEmailProfiles(normalizedEmail);
  if (existingProfiles.some(({ role }) => role !== 'buyer')) {
    throw new AppError(
      'Email already in use by an incompatible account type',
      400,
    );
  }

  if (!allowCreate) {
    throw new AppError('Invalid credentials', 400);
  }

  business = new Business({
    email: normalizedEmail,
    signupPlatform,
    password: null,
    fullName: fullName || '',
    isAppleUser: true,
    appleId: identity.appleId,
    emailVerified: true,
    role: 'businessOwner',
    authMethods: ['apple'],
    accountType: 'business',
    kycLevel: 1,
  });

  const { token: jwtToken, refreshToken } = await issueTokens(business);
  await notifyAdminTeam({
    event: 'account_created',
    accountType: 'business',
    account: business,
  });
  await emailHelper.sendBusinessWelcomeEmailSafe(normalizedEmail, {
    firstName: accountHelper.getFirstName(business.fullName),
    role: business.role,
  });

  return {
    message: 'Signup successful via Apple.',
    token: jwtToken,
    refreshToken,
    user: authService.buildAuthUserPayload(business),
    newUser: true,
  };
};

// ─── Forgot Password ────────────────────────────────────────────────────────

const forgotBusinessPassword = async (email) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new AppError('Email is required', 400);
  }

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('User not found, please check the email', 400);
  }

  const otp = accountHelper.generateOtp();
  business.resetOtp = otp;
  business.resetOtpExpires = Date.now() + 10 * 60 * 1000; // 10 min
  await business.save();
  await forgotPasswordOtp(normalizedEmail, otp);

  return { message: 'Forgot password OTP sent to email' };
};

const resendForgotBusinessPasswordOtp = async (email) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new AppError('Email is required', 400);
  }

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('User not found, please check the email', 400);
  }

  // Rate-limit: 1 OTP per 60 seconds
  const now = new Date();
  const lastSent = business.lastResetOtpSentAt
    ? new Date(business.lastResetOtpSentAt)
    : null;
  if (lastSent && now.getTime() - lastSent.getTime() < 60 * 1000) {
    throw new AppError('Please wait before requesting another OTP', 429);
  }

  const otp = accountHelper.generateOtp();
  business.resetOtp = otp;
  business.resetOtpExpires = Date.now() + 10 * 60 * 1000; // 10 min
  business.lastResetOtpSentAt = now;
  await business.save();
  await forgotPasswordOtp(normalizedEmail, otp);

  return { message: 'Forgot password OTP resent to email' };
};

const verifyBusinessResetOtp = async (email, otp) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !otp) {
    throw new AppError('Email and OTP are required', 400);
  }

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('User not found, please check the email', 400);
  }

  if (
    !otp ||
    business.resetOtp !== otp ||
    business.resetOtpExpires < Date.now()
  ) {
    throw new AppError('Invalid or expired OTP', 400);
  }

  return { message: 'OTP verified successfully' };
};

const resetBusinessPassword = async (email, otp, newPassword) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !otp || !newPassword) {
    throw new AppError('Email, OTP, and new password are required', 400);
  }

  passwordHelper.validateStrength(newPassword);

  const business = await findBusinessByEmail(normalizedEmail);
  if (!business) {
    throw new AppError('User not found, please check the email', 400);
  }

  if (business.resetOtp !== otp || business.resetOtpExpires < Date.now()) {
    throw new AppError('Invalid or expired OTP', 400);
  }

  business.password = await passwordHelper.hash(newPassword);
  business.resetOtp = undefined;
  business.resetOtpExpires = undefined;
  accountHelper.addAuthMethod(business, 'email');
  await business.save();

  // Non-blocking notification
  const changedAt = accountHelper.formatChangedAt();
  await emailHelper.sendPasswordChangedSafe(
    passwordChangedEmail,
    business.email,
    {
      changedAt,
    },
  );

  return { message: 'Password reset successful' };
};

const changeBusinessPassword = async (userId, oldPassword, newPassword) => {
  if (!newPassword) {
    throw new AppError('New password is required', 400);
  }

  passwordHelper.validateStrength(newPassword);

  const business = await Business.findById(userId);
  if (!business) {
    throw new AppError('Business not found', 404);
  }

  // Social sign-in users setting their first password
  const isSettingFirstPassword =
    (business.isGoogleUser || business.isAppleUser) && !business.password;

  if (isSettingFirstPassword) {
    if (oldPassword) {
      throw new AppError(
        'You are setting your first password. Do not send oldPassword.',
        400,
      );
    }
  } else {
    if (!oldPassword) {
      throw new AppError('Old password is required', 400);
    }
    const isMatch = await passwordHelper.compare(
      oldPassword,
      business.password,
    );
    if (!isMatch) {
      throw new AppError('Old password is incorrect', 401);
    }
  }

  business.password = await passwordHelper.hash(newPassword);
  accountHelper.addAuthMethod(business, 'email');
  await business.save();

  // Non-blocking notification
  const changedAt = accountHelper.formatChangedAt();
  await emailHelper.sendPasswordChangedSafe(
    passwordChangedEmail,
    business.email,
    {
      changedAt,
    },
  );

  return {
    message: isSettingFirstPassword
      ? 'Password set successfully. You can now log in with email and password.'
      : 'Password changed successfully',
  };
};

const confirmBusinessPassword = async (userId, password) => {
  if (!password) {
    throw new AppError('Password is required', 400);
  }

  const business = await Business.findById(userId).select('+password');
  if (!business) {
    throw new AppError('Business not found', 404);
  }

  if (!business.password) {
    throw new AppError('No password is set for this account', 400);
  }

  const isMatch = await passwordHelper.compare(password, business.password);
  if (!isMatch) {
    throw new AppError('Password is incorrect', 401);
  }

  return { message: 'Password confirmed successfully' };
};

// ─── Refresh Token ───────────────────────────────────────────────────────────

const refreshAuthToken = async (refreshToken) => {
  if (!refreshToken) {
    throw new AppError('refreshToken is required', 400);
  }
  let decoded;
  try {
    decoded = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);
  } catch (error) {
    throw new AppError('Refresh token expired or invalid', 401);
  }
  const business = await Business.findById(decoded.id);
  if (
    !business ||
    business.refreshToken !== refreshToken ||
    business.isDeleted ||
    business.isActive === false
  ) {
    throw new AppError('Invalid refresh token', 401);
  }
  if (
    business.refreshTokenExpiresAt &&
    new Date(business.refreshTokenExpiresAt).getTime() < Date.now()
  ) {
    throw new AppError('Refresh token expired', 401);
  }
  const token = authService.generateAccessToken(business);
  return { token };
};

module.exports = {
  registerBusiness,
  verifyBusinessEmail,
  getBusinessProfileById,
  resendBusinessOtp,
  loginBusiness,
  googleSignUpBusiness,
  googleLogInBusiness,
  appleAuthBusiness,
  refreshAuthToken,
  forgotBusinessPassword,
  resendForgotBusinessPasswordOtp,
  verifyBusinessResetOtp,
  resetBusinessPassword,
  changeBusinessPassword,
  confirmBusinessPassword,
};
