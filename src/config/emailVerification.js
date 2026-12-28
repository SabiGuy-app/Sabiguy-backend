const path = require('path');
const brevo = require('@getbrevo/brevo');
const nunjucks = require('nunjucks');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const templatesPath = path.join(__dirname, '..', 'templates', 'emails');
const templateEnv = nunjucks.configure(templatesPath, {
  autoescape: true,
  noCache: process.env.NODE_ENV !== 'production',
});
templateEnv.addFilter('formatNumber', (value) => Number(value || 0).toLocaleString('en-NG'));

const apiInstance = new brevo.TransactionalEmailsApi();
apiInstance.setApiKey(
  brevo.TransactionalEmailsApiApiKeys.apiKey,
  process.env.BREVO_API_KEY,
);

const senderEmail = (process.env.BREVO_SENDER_EMAIL || '').trim();
const campaignSenderEmail = (process.env.ADMIN_CAMPAIGN_SENDER_EMAIL || '').trim();
const sender = {
  name: 'SabiGuy',
  email: senderEmail,
};

const renderEmailTemplate = (templateName, data = {}) => {
  const baseData = {
    brandName: 'SabiGuy',
    logoUrl: process.env.SABIGUY_LOGO_URL || '',
    senderEmail,
    ...data,
  };

  return templateEnv.render(templateName, baseData);
};

const sendEmailOtp = async (email, otp) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Welcome to SabiGuy - Verify Your Email';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('verification-otp.njk', {
    otp,
    expiryMinutes: 10,
    year: new Date().getFullYear(),
    supportMessage:
      'If you did not request this OTP, please ignore this email or contact support if you have concerns about your account security.',
  });
  sendSmtpEmail.sender = sender;

  try {
    const data = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('Email sent successfully. Message ID:', data.body.messageId);
    return { success: true, messageId: data.body.messageId };
  } catch (error) {
    console.error('Brevo error:', error);
    throw new Error(error.message || 'Email send failed');
  }
};

const sendCancellationRequestAdminEmail = async (
  booking,
  reason,
  buyer = {},
) => {
  const recipient = (process.env.ADMIN_EMAIL || '').trim();
  if (!recipient) throw new Error('ADMIN_EMAIL is not configured');
  const email = new brevo.SendSmtpEmail();
  email.subject = `Paid booking cancellation request: ${booking._id}`;
  email.to = [{ email: recipient }];
  email.sender = sender;
  const bookingDetails = booking.toObject ? booking.toObject() : booking;
  email.htmlContent = renderEmailTemplate('booking-cancellation-request.njk', {
    booking: bookingDetails,
    buyer: {
      ...buyer,
      name:
        buyer.name ||
        buyer.fullName ||
        [buyer.firstName, buyer.lastName].filter(Boolean).join(' ') ||
        'Not available',
    },
    reason: reason || 'Not provided',
    year: new Date().getFullYear(),
  });
  await apiInstance.sendTransacEmail(email);
};

const sendAccountDeletionOtp = async (email, otp) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'SabiGuy Account Deletion Confirmation';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('account-deletion-otp.njk', {
    otp,
    expiryMinutes: 10,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;

  try {
    const data = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('Account deletion OTP sent. Message ID:', data.body.messageId);
    return { success: true, messageId: data.body.messageId };
  } catch (error) {
    console.error('Brevo error:', error);
    throw new Error(error.message || 'Account deletion email failed');
  }
};

const forgotPasswordOtp = async (email, otp) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'SabiGuy Password Reset';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('forgot-password-otp.njk', {
    otp,
    expiryMinutes: 10,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;

  try {
    const data = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('Password reset OTP sent. Message ID:', data.body.messageId);
    return { success: true, messageId: data.body.messageId };
  } catch (error) {
    console.error('Brevo error:', error);
    throw new Error(error.message || 'Password reset email failed');
  }
};

const passwordChangedEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Your SabiGuy Password Was Changed';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('password-changed.njk', {
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const data = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('Password change email sent. Message ID:', data.body.messageId);
    return { success: true, messageId: data.body.messageId };
  } catch (error) {
    console.error('Password change email error:', error);
    throw new Error(error.message || 'Password change email failed');
  }
};

const sendWelcomeEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Welcome to SabiGuy';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('welcome-onboard.njk', data);
  sendSmtpEmail.sender = sender;

  try {
    const dataResp = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('Welcome email sent. Message ID:', dataResp.body.messageId);
    return { success: true, messageId: dataResp.body.messageId };
  } catch (error) {
    console.error('Welcome email error:', error);
    throw new Error(error.message || 'Welcome email failed');
  }
};

const sendNinSubmittedEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Your SabiGuy NIN is Under Review';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('nin-submitted.njk', {
    firstName: data.firstName || 'there',
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('NIN submitted email sent. Message ID:', result.body.messageId);
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('NIN submitted email error:', error);
    throw new Error(error.message || 'NIN submitted email failed');
  }
};

const sendKycVerificationEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Your KYC Verification is Approved! 🎉';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('kyc-verified.njk', {
    providerName: data.providerName || 'Service Provider',
    note: data.note || '',
    platformUrl:
      data.platformUrl || process.env.PLATFORM_URL || 'https://sabiguy.com',
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'KYC verification email sent. Message ID:',
      result.body.messageId,
    );
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('KYC verification email error:', error);
    throw new Error(error.message || 'KYC verification email failed');
  }
};

const sendKycDisputeEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'KYC Verification Update - Action Required';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('kyc-disputed.njk', {
    providerName: data.providerName || 'Service Provider',
    reason:
      data.reason ||
      'The information provided does not meet our verification requirements.',
    note: data.note || '',
    platformUrl:
      data.platformUrl || process.env.PLATFORM_URL || 'https://sabiguy.com',
    supportEmail:
      data.supportEmail || process.env.SUPPORT_EMAIL || 'support@sabiguy.com',
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log('KYC dispute email sent. Message ID:', result.body.messageId);
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('KYC dispute email error:', error);
    throw new Error(error.message || 'KYC dispute email failed');
  }
};

const sendBusinessKycVerificationEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Your Business KYC Verification is Approved!';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('business-kyc-verified.njk', {
    businessName: data.businessName || 'your business',
    note: data.note || '',
    platformUrl:
      data.platformUrl || process.env.PLATFORM_URL || 'https://sabiguy.com',
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'Business KYC verification email sent. Message ID:',
      result.body.messageId,
    );
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('Business KYC verification email error:', error);
    throw new Error(error.message || 'Business KYC verification email failed');
  }
};

const sendBusinessKycDisputeEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Business KYC Verification Update - Action Required';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('business-kyc-disputed.njk', {
    businessName: data.businessName || 'your business',
    reason:
      data.reason ||
      'The information provided does not meet our verification requirements.',
    note: data.note || '',
    platformUrl:
      data.platformUrl || process.env.PLATFORM_URL || 'https://sabiguy.com',
    supportEmail:
      data.supportEmail || process.env.SUPPORT_EMAIL || 'support@sabiguy.com',
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'Business KYC dispute email sent. Message ID:',
      result.body.messageId,
    );
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('Business KYC dispute email error:', error);
    throw new Error(error.message || 'Business KYC dispute email failed');
  }
};

const sendDriverInvitationEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  const businessName = data.businessName || 'a business';

  sendSmtpEmail.subject = `You've been invited to join ${businessName} as a driver`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('driver-invitation.njk', {
    driverName: data.driverName || 'there',
    businessName,
    inviteLink: data.inviteLink,
    expiryDays: data.expiryDays || 7,
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'Driver invitation email sent. Message ID:',
      result.body.messageId,
    );
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('Driver invitation email error:', error);
    throw new Error(error.message || 'Driver invitation email failed');
  }
};

const sendAdminInvitationEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  sendSmtpEmail.subject = 'You have been invited to the SabiGuy admin team';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('admin-invitation.njk', {
    adminName: data.adminName || 'there',
    adminRole: data.adminRole,
    invitedBy: data.invitedBy,
    inviteLink: data.inviteLink,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendAdminEventEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  const isKycCompleted = data.event === 'kyc_completed';
  sendSmtpEmail.subject = isKycCompleted
    ? `SabiGuy ${data.accountType} completed KYC`
    : `New ${data.accountType} account on SabiGuy`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate(
    'admin-account-notification.njk',
    {
      ...data,
      year: new Date().getFullYear(),
    },
  );
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendProductSubmittedEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  sendSmtpEmail.subject = `Product pending approval: ${data.productName || 'New product'}`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('product-submitted.njk', {
    ...data,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendProductReviewEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  const approved = data.status === 'approved';
  sendSmtpEmail.subject = approved
    ? `Your product was approved: ${data.productName}`
    : `An update on your product: ${data.productName}`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('product-review-result.njk', {
    ...data,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendProductOrderSellerEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  sendSmtpEmail.subject = `New product order ${data.orderNumber || ''}`.trim();
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('product-order-seller.njk', {
    ...data,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendProductDeliveryDisputeEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  sendSmtpEmail.subject = `Product delivery dispute: ${data.orderNumber || 'Order'}`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('product-delivery-dispute-admin.njk', {
    ...data,
    year: new Date().getFullYear(),
  });
  sendSmtpEmail.sender = sender;
  const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
  return { success: true, messageId: result.body.messageId };
};

const sendStaffInvitationEmail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  const businessName = data.businessName || 'a business';

  sendSmtpEmail.subject = `You've been invited to join ${businessName} as ${data.role || 'staff'}`;
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate('staff-invitation.njk', {
    businessName,
    role: data.role,
    services: data.services || [],
    inviteLink: data.inviteLink,
    expiryDays: data.expiryDays || 7,
    year: new Date().getFullYear(),
    ...data,
  });
  sendSmtpEmail.sender = sender;

  try {
    const result = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'Staff invitation email sent. Message ID:',
      result.body.messageId,
    );
    return { success: true, messageId: result.body.messageId };
  } catch (error) {
    console.error('Staff invitation email error:', error);
    throw new Error(error.message || 'Staff invitation email failed');
  }
};

const sendBusinessWelcomeMail = async (email, data = {}) => {
  const sendSmtpEmail = new brevo.SendSmtpEmail();

  sendSmtpEmail.subject = 'Welcome to SabiGuy';
  sendSmtpEmail.to = [{ email }];
  sendSmtpEmail.htmlContent = renderEmailTemplate(
    'welcome-business-onboard.njk',
    data,
  );
  sendSmtpEmail.sender = sender;

  try {
    const dataResp = await apiInstance.sendTransacEmail(sendSmtpEmail);
    console.log(
      'Business Welcome email sent. Message ID:',
      dataResp.body.messageId,
    );
    return { success: true, messageId: dataResp.body.messageId };
  } catch (error) {
    console.error('Welcome email error:', error);
    throw new Error(error.message || 'Welcome email failed');
  }
};

const ADMIN_CAMPAIGN_EMAILS = Object.freeze({
  NinVerificationMail: {
    subject: 'A reminder to complete your NIN verification',
    template: 'nin-verification-reminder.njk',
  },
  CompleteKycMail: {
    subject: 'Complete your SabiGuy onboarding',
    template: 'complete-kyc-reminder.njk',
  },
  AddServicesAndProductsMail: {
    subject: 'Add your services and pricing on SabiGuy',
    template: 'add-services-products-reminder.njk',
  },
  CustomReminderMail: {
    subject: 'A message from SabiGuy',
    template: 'admin-custom-reminder.njk',
  },
});

const sendAdminCampaignEmail = async (email, templateName, data = {}) => {
  const template = ADMIN_CAMPAIGN_EMAILS[templateName];
  if (!template) throw new Error('Unsupported admin email template');
  if (!campaignSenderEmail) {
    throw new Error('ADMIN_CAMPAIGN_SENDER_EMAIL is not configured');
  }

  const message = new brevo.SendSmtpEmail();
  message.subject = template.subject;
  message.to = [{ email }];
  message.htmlContent = renderEmailTemplate(template.template, {
    year: new Date().getFullYear(),
    ...data,
  });
  const senderDisplayName =
    typeof data.senderName === 'string' && data.senderName.trim()
      ? data.senderName.trim()
      : 'Queen';
  message.sender = {
    name: /\s+from\s+sabiguy$/i.test(senderDisplayName)
      ? senderDisplayName
      : `${senderDisplayName} from SabiGuy`,
    email: campaignSenderEmail,
  };
  const result = await apiInstance.sendTransacEmail(message);
  return { success: true, messageId: result.body.messageId };
};

module.exports = {
  sendEmailOtp,
  sendCancellationRequestAdminEmail,
  forgotPasswordOtp,
  passwordChangedEmail,
  sendWelcomeEmail,
  sendAccountDeletionOtp,
  sendNinSubmittedEmail,
  sendKycVerificationEmail,
  sendKycDisputeEmail,
  sendBusinessKycVerificationEmail,
  sendBusinessKycDisputeEmail,
  sendDriverInvitationEmail,
  sendAdminInvitationEmail,
  sendAdminEventEmail,
  sendProductSubmittedEmail,
  sendProductReviewEmail,
  sendProductOrderSellerEmail,
  sendProductDeliveryDisputeEmail,
  sendStaffInvitationEmail,
  sendBusinessWelcomeMail,
  sendAdminCampaignEmail,
  ADMIN_CAMPAIGN_EMAILS,
};
