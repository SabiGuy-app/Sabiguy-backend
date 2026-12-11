const test = require('node:test');
const assert = require('node:assert/strict');

const DeletedAccount = require('../src/modules/admin/deletedAccount.model');
const AdminController = require('../src/modules/admin/admin.controller');
const AuthController = require('../src/modules/auth/auth.controller');
const modelsByType = {
  buyer: require('../models/ServiceUser'),
  provider: require('../models/ServiceProvider'),
  businessOwner: require('../src/modules/business/business.model'),
  admin: require('../src/modules/admin/Admin.model'),
};

const withRes = () => {
  const res = {};
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

test('admin can delete all account types and list every archived account', async () => {
  const originals = {
    create: DeletedAccount.create,
    find: DeletedAccount.find,
    countDocuments: DeletedAccount.countDocuments,
    modelFindById: Object.fromEntries(
      Object.entries(modelsByType).map(([type, Model]) => [type, Model.findById]),
    ),
  };
  const archived = [];

  DeletedAccount.create = async (account) => {
    archived.push(account);
    return account;
  };
  DeletedAccount.find = (filter) => {
    assert.deepEqual(filter, {});
    return {
      sort: () => ({
        skip: () => ({
          limit: () => ({
            lean: async () => archived,
          }),
        }),
      }),
    };
  };
  DeletedAccount.countDocuments = async () => archived.length;

  try {
    for (const [index, [userType, Model]] of Object.entries(modelsByType).entries()) {
      const id = `64b00000000000000000000${index + 1}`;
      const snapshot = {
        _id: id,
        email: `${userType}@test.com`,
        fullName: `${userType} account`,
        role: userType,
      };
      const user = {
        _id: id,
        email: snapshot.email,
        fullName: snapshot.fullName,
        isActive: true,
        async save() {
          assert.ok(archived.some((account) => account.originalId === id));
        },
        toObject: () => snapshot,
      };
      Model.findById = async () => user;

      const deleteResponse = withRes();
      await AdminController.deleteUser(
        {
          user: { id: '64b000000000000000000099', role: 'admin' },
          params: { userType, userId: id },
          query: {},
        },
        deleteResponse,
      );

      assert.equal(deleteResponse.statusCode, 200, `expected ${userType} deletion to succeed`);
      assert.equal(archived[index].userType, userType);
      assert.equal(archived[index].originalId, id);
      assert.equal(archived[index].data, snapshot);
    }

    const listResponse = withRes();
    await AdminController.getDeletedAccounts(
      { user: { role: 'admin' }, query: {} },
      listResponse,
    );

    assert.equal(listResponse.statusCode, 200);
    assert.equal(listResponse.body.total, Object.keys(modelsByType).length);
    assert.deepEqual(
      listResponse.body.data.map(({ userType }) => userType).sort(),
      Object.keys(modelsByType).sort(),
    );
  } finally {
    DeletedAccount.create = originals.create;
    DeletedAccount.find = originals.find;
    DeletedAccount.countDocuments = originals.countDocuments;
    for (const [userType, Model] of Object.entries(modelsByType)) {
      Model.findById = originals.modelFindById[userType];
    }
  }
});

test('deleted-account listing rejects non-admin users', async () => {
  const response = withRes();

  await AdminController.getDeletedAccounts(
    { user: { role: 'provider' }, query: {} },
    response,
  );

  assert.equal(response.statusCode, 403);
  assert.equal(response.body.message, 'Admin access required');
});

test('account deletion is not confirmed when archiving fails', async () => {
  const originalFindById = modelsByType.businessOwner.findById;
  const originalCreate = DeletedAccount.create;
  const originalConsoleError = console.error;
  let saved = false;
  modelsByType.businessOwner.findById = async () => ({
    _id: '64b000000000000000000021',
    async save() {
      saved = true;
    },
    toObject: () => ({ _id: '64b000000000000000000021' }),
  });
  DeletedAccount.create = async () => {
    throw new Error('archive unavailable');
  };
  console.error = () => {};

  try {
    const response = withRes();
    await AdminController.deleteUser(
      {
        user: { id: '64b000000000000000000099', role: 'admin' },
        params: {
          userType: 'businessOwner',
          userId: '64b000000000000000000021',
        },
        query: {},
      },
      response,
    );

    assert.equal(response.statusCode, 500);
    assert.equal(saved, false);
  } finally {
    modelsByType.businessOwner.findById = originalFindById;
    DeletedAccount.create = originalCreate;
    console.error = originalConsoleError;
  }
});

test('self-service deletion is not confirmed when archiving fails', async () => {
  const Model = modelsByType.buyer;
  const originalFindById = Model.findById;
  const originalCreate = DeletedAccount.create;
  const originalConsoleError = console.error;
  let deleted = false;
  Model.findById = async () => ({
    _id: '64b000000000000000000041',
    accountDeletionOtp: '123456',
    accountDeletionOtpExpiresAt: new Date(Date.now() + 60_000),
    accountDeletionOtpVerified: true,
    toObject: () => ({ _id: '64b000000000000000000041' }),
    constructor: {
      async updateOne() {
        deleted = true;
      },
    },
  });
  DeletedAccount.create = async () => {
    throw new Error('archive unavailable');
  };
  console.error = () => {};

  try {
    const response = withRes();
    await AuthController.confirmAccountDeletion(
      {
        user: { id: '64b000000000000000000041', role: 'buyer' },
        body: { otp: '123456' },
      },
      response,
    );

    assert.equal(response.statusCode, 500);
    assert.equal(deleted, false);
  } finally {
    Model.findById = originalFindById;
    DeletedAccount.create = originalCreate;
    console.error = originalConsoleError;
  }
});

test('self-service confirmation archives each account type before deleting it', async () => {
  const originals = {
    create: DeletedAccount.create,
    modelFindById: Object.fromEntries(
      Object.entries(modelsByType).map(([type, Model]) => [type, Model.findById]),
    ),
  };
  const archived = [];

  DeletedAccount.create = async (account) => {
    archived.push(account);
    return account;
  };

  try {
    for (const [userType, Model] of Object.entries(modelsByType)) {
      const id = '64b000000000000000000031';
      const snapshot = {
        _id: id,
        email: `${userType}@test.com`,
        accountDeletionOtp: '123456',
      };
      const user = {
        _id: id,
        accountDeletionOtp: '123456',
        accountDeletionOtpExpiresAt: new Date(Date.now() + 60_000),
        accountDeletionOtpVerified: true,
        toObject: () => snapshot,
        constructor: {
          async updateOne() {
            assert.equal(archived.at(-1).userType, userType);
            return { modifiedCount: 1 };
          },
        },
      };
      Model.findById = async () => user;

      const response = withRes();
      await AuthController.confirmAccountDeletion(
        { user: { id, role: userType }, body: { otp: '123456' } },
        response,
      );

      assert.equal(response.statusCode, 200, `expected ${userType} deletion to succeed`);
      assert.equal(archived.at(-1).userType, userType);
      assert.equal(archived.at(-1).mode, 'soft');
    }
  } finally {
    DeletedAccount.create = originals.create;
    for (const [userType, Model] of Object.entries(modelsByType)) {
      Model.findById = originals.modelFindById[userType];
    }
  }
});

test('deleted-account schema accepts every account role', () => {
  for (const userType of Object.keys(modelsByType)) {
    const deletedAccount = new DeletedAccount({
      originalId: '64b000000000000000000051',
      userType,
      data: {},
      mode: 'soft',
    });

    assert.equal(deletedAccount.validateSync(), undefined, `${userType} should be a valid userType`);
  }
});
