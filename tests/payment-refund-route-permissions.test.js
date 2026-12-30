const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const Buyer = require('../models/ServiceUser');
const Provider = require('../models/ServiceProvider');
const Business = require('../src/modules/business/business.model');
const Admin = require('../src/modules/admin/Admin.model');
const paymentService = require('../src/modules/payment/payment.service');
const { createApp } = require('../src/app');

const JWT_SECRET = 'refund-route-permissions-test-secret';
const BOOKING_ID = '000000000000000000000001';

const postRefund = (server, token) =>
  new Promise((resolve, reject) => {
    const { port } = server.address();
    const request = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/payment/refund',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () =>
          resolve({ statusCode: response.statusCode, body: JSON.parse(body) }),
        );
      },
    );

    request.on('error', reject);
    request.end(JSON.stringify({ bookingId: BOOKING_ID }));
  });

test('refund route requires an admin and rejects callers before the refund service', async () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalFindById = {
    buyer: Buyer.findById,
    provider: Provider.findById,
    business: Business.findById,
    admin: Admin.findById,
  };
  const originalRefundPayment = paymentService.refundPayment;
  const adminRolesById = new Map();
  const serviceCalls = [];
  let nextTestId = 1;

  const issueToken = (role, adminRole) => {
    const id = nextTestId.toString(16).padStart(24, '0');
    nextTestId += 1;
    if (adminRole) adminRolesById.set(id, adminRole);
    return jwt.sign({ id, role, email: `${role}@example.test` }, JWT_SECRET);
  };

  process.env.JWT_SECRET = JWT_SECRET;
  const authenticatedUser = async (id) => ({
    _id: id,
    isDeleted: false,
    isActive: true,
  });
  Buyer.findById = authenticatedUser;
  Provider.findById = authenticatedUser;
  Business.findById = authenticatedUser;
  Admin.findById = async (id) => ({
    ...(await authenticatedUser(id)),
    adminRole: adminRolesById.get(id),
  });
  paymentService.refundPayment = async (...args) => {
    serviceCalls.push(args);
    return { success: true };
  };

  const server = createApp().listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');

    const noTokenResponse = await postRefund(server);
    assert.equal(noTokenResponse.statusCode, 401);
    assert.equal(serviceCalls.length, 0);

    for (const role of ['buyer', 'provider', 'businessOwner']) {
      const response = await postRefund(server, issueToken(role));
      assert.equal(response.statusCode, 403, `${role} must be denied`);
      assert.equal(serviceCalls.length, 0);
    }

    const financeAdminResponse = await postRefund(
      server,
      issueToken('admin', 'finance_admin'),
    );
    assert.equal(financeAdminResponse.statusCode, 403);
    assert.equal(serviceCalls.length, 0);

    const superAdminResponse = await postRefund(
      server,
      issueToken('admin', 'super_admin'),
    );
    assert.equal(superAdminResponse.statusCode, 200);
    assert.deepEqual(serviceCalls, [[BOOKING_ID, undefined]]);
  } finally {
    server.close();
    await once(server, 'close');
    Buyer.findById = originalFindById.buyer;
    Provider.findById = originalFindById.provider;
    Business.findById = originalFindById.business;
    Admin.findById = originalFindById.admin;
    paymentService.refundPayment = originalRefundPayment;
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
  }
});
