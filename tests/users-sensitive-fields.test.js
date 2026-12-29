const test = require('node:test');
const assert = require('node:assert/strict');

const Buyer = require('../models/ServiceUser');
const Provider = require('../models/ServiceProvider');
const Business = require('../src/modules/business/business.model');
const usersService = require('../src/modules/users/users.service');

const EXCLUDED_FIELDS = [
  'password',
  'otp',
  'otpExpiresAt',
  'resetOtp',
  'resetOtpExpires',
  'accountDeletionOtp',
  'accountDeletionOtpExpiresAt',
  'accountDeletionOtpVerified',
  'lastVerificationOtpSentAt',
  'lastResetOtpSentAt',
  'emailVerificationExpires',
  'refreshToken',
  'refreshTokenExpiresAt',
  'fcmToken',
  'nin',
  'ninSlip',
  'ninImage',
  'ninDetails',
  'ninVerificationAttempted',
  'ninVerificationInProgress',
  'ninVerificationStartedAt',
  'ninReverificationAttempts',
  'ninReverificationLocked',
  'ninVerified',
  'ninVerifiedAt',
  'bankName',
  'bankCode',
  'accountNumber',
  'accountName',
  'verifyOnly',
  'paystackRecipientCode',
  'payoutAccount',
  'payoutSchedule',
];

const normalProfile = {
  _id: '000000000000000000000001',
  email: 'ada@example.com',
  fullName: 'Ada Okafor',
  role: 'buyer',
};

const request = { query: {} };

const findProjectStages = (value, stages = []) => {
  if (Array.isArray(value)) {
    value.forEach((item) => findProjectStages(item, stages));
  } else if (value && typeof value === 'object') {
    if (value.$project) stages.push(value.$project);
    Object.values(value).forEach((item) => findProjectStages(item, stages));
  }
  return stages;
};

const assertExcludedFromProject = (project) => {
  for (const field of EXCLUDED_FIELDS) {
    assert.equal(project[field], 0, `${field} must be excluded`);
  }
  assert.notEqual(project.email, 0, 'email should remain available');
  assert.notEqual(project.fullName, 0, 'fullName should remain available');
};

const assertExcludedFromSelect = (selection) => {
  const selectedFields = String(selection).split(/\s+/);
  for (const field of EXCLUDED_FIELDS) {
    assert.ok(selectedFields.includes(`-${field}`), `${field} must be excluded`);
  }
  assert.ok(!selectedFields.some((field) => !field.startsWith('-')), 'selection should not become an allowlist');
};

const aggregateResult = async (Model, callback) => {
  const originalAggregate = Model.aggregate;
  let pipeline;
  Model.aggregate = async (nextPipeline) => {
    pipeline = nextPipeline;
    return [{ data: [normalProfile], total: [{ count: 1 }] }];
  };
  try {
    const result = await callback();
    return { result, pipeline };
  } finally {
    Model.aggregate = originalAggregate;
  }
};

test('getAllBuyers excludes sensitive fields while retaining profile fields', async () => {
  const { result, pipeline } = await aggregateResult(Buyer, () => usersService.getAllBuyers(request));
  const projects = findProjectStages(pipeline);

  assert.equal(result.data[0].email, normalProfile.email);
  assert.equal(result.data[0].fullName, normalProfile.fullName);
  assert.equal(projects.length, 1);
  assertExcludedFromProject(projects[0]);
});

test('getAllProviders excludes sensitive fields while retaining profile fields', async () => {
  const { result, pipeline } = await aggregateResult(Provider, () => usersService.getAllProviders(request));
  const projects = findProjectStages(pipeline);

  assert.equal(result.data[0].email, normalProfile.email);
  assert.equal(result.data[0].fullName, normalProfile.fullName);
  assert.equal(projects.length, 1);
  assertExcludedFromProject(projects[0]);
});

test('getAllUsers excludes sensitive fields for buyers and providers', async () => {
  const { result, pipeline } = await aggregateResult(Buyer, () => usersService.getAllUsers(request));
  const projects = findProjectStages(pipeline);

  assert.equal(result.data[0].email, normalProfile.email);
  assert.equal(result.data[0].fullName, normalProfile.fullName);
  assert.equal(projects.length, 2);
  projects.forEach(assertExcludedFromProject);
});

const queryWithSelection = (result, selections, useLean) => ({
  select(selection) {
    selections.push(selection);
    return this;
  },
  ...(useLean
    ? { lean: async () => result }
    : { then: (resolve, reject) => Promise.resolve(result).then(resolve, reject) }),
});

test('getUserByEmail excludes sensitive fields while retaining profile fields', async () => {
  const models = [Buyer, Provider, Business];
  const originals = models.map((Model) => Model.findOne);
  const selections = [];
  models.forEach((Model, index) => {
    Model.findOne = () => queryWithSelection(index === 0 ? normalProfile : null, selections, true);
  });

  try {
    const user = await usersService.getUserByEmail(normalProfile.email);
    assert.equal(user.email, normalProfile.email);
    assert.equal(user.fullName, normalProfile.fullName);
    assert.equal(selections.length, 3);
    selections.forEach(assertExcludedFromSelect);
  } finally {
    models.forEach((Model, index) => {
      Model.findOne = originals[index];
    });
  }
});

test('getUserById excludes sensitive fields while retaining profile fields', async () => {
  const models = [Buyer, Provider, Business];
  const originals = models.map((Model) => Model.findById);
  const selections = [];
  models.forEach((Model, index) => {
    Model.findById = () => queryWithSelection(index === 0 ? normalProfile : null, selections, false);
  });

  try {
    const user = await usersService.getUserById(normalProfile._id);
    assert.equal(user.email, normalProfile.email);
    assert.equal(user.fullName, normalProfile.fullName);
    assert.equal(selections.length, 3);
    selections.forEach(assertExcludedFromSelect);
  } finally {
    models.forEach((Model, index) => {
      Model.findById = originals[index];
    });
  }
});
