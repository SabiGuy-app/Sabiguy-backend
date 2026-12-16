const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');

const Provider = require('../models/ServiceProvider');
const Business = require('../src/modules/business/business.model');
const { createApp } = require('../src/app');
const ProviderController = require('../src/modules/provider/provider.controller');
const {
  getNearbyProducts,
} = require('../src/modules/products/product.controller');
const { swaggerSpec } = require('../src/config/swagger');

const response = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test('nearby providers combines providers and businesses, excluding Transport & Logistics', async () => {
  const originalProviderAggregate = Provider.aggregate;
  const originalBusinessAggregate = Business.aggregate;
  let providerPipeline;
  let businessPipeline;

  Provider.aggregate = async (pipeline) => {
    providerPipeline = pipeline;
    return [
      {
        metadata: [{ total: 2 }],
        results: [
          {
            id: 'provider-1',
            distanceMeters: 2000,
            accountType: 'provider',
            isAvailable: true,
            lastLocationUpdate: new Date(),
          },
          {
            id: 'provider-2',
            distanceMeters: 3000,
            accountType: 'provider',
            isAvailable: false,
            lastLocationUpdate: new Date(),
          },
        ],
      },
    ];
  };
  Business.aggregate = async (pipeline) => {
    businessPipeline = pipeline;
    return [
      {
        metadata: [{ total: 1 }],
        results: [
          {
            id: 'business-1',
            distanceMeters: 1000,
            accountType: 'business',
            lastLocationUpdate: new Date(Date.now() - 60 * 60 * 1000),
          },
        ],
      },
    ];
  };

  try {
    const res = response();
    await ProviderController.getNearbyProviders(
      {
        body: { latitude: 6.5244, longitude: 3.3792 },
        query: { page: '1', limit: '3' },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.count, 3);
    assert.deepEqual(
      res.body.data.map(({ id, accountType, distanceKm, online }) => ({
        id,
        accountType,
        distanceKm,
        online,
      })),
      [
        {
          id: 'business-1',
          accountType: 'business',
          distanceKm: 1,
          online: false,
        },
        {
          id: 'provider-1',
          accountType: 'provider',
          distanceKm: 2,
          online: true,
        },
        {
          id: 'provider-2',
          accountType: 'provider',
          distanceKm: 3,
          online: false,
        },
      ],
    );
    assert.deepEqual(res.body.pagination, {
      page: 1,
      limit: 3,
      total: 3,
      totalPages: 1,
    });

    assert.equal(
      providerPipeline.some((stage) => stage.$lookup),
      false,
    );

    const geoNear = providerPipeline[0].$geoNear;
    assert.equal(geoNear.maxDistance, 50_000);
    assert.deepEqual(geoNear.near.coordinates, [3.3792, 6.5244]);
    assert.equal(geoNear.query.isActive, true);
    assert.deepEqual(geoNear.query.isDeleted, { $ne: true });
    assert.deepEqual(geoNear.query['currentLocation.coordinates'], {
      $exists: true,
      $ne: [],
    });
    assert.deepEqual(geoNear.query.job, {
      $not: { $elemMatch: { service: 'transport' } },
    });

    const businessGeoNear = businessPipeline[0].$geoNear;
    assert.equal(businessGeoNear.maxDistance, 50_000);
    assert.deepEqual(businessGeoNear.near.coordinates, [3.3792, 6.5244]);
    assert.equal(businessGeoNear.query.isActive, true);
    assert.deepEqual(businessGeoNear.query.isDeleted, { $ne: true });
    assert.deepEqual(businessGeoNear.query['currentLocation.coordinates'], {
      $exists: true,
      $ne: [],
    });
    assert.deepEqual(businessGeoNear.query.$nor, [
      {
        businessCategory: {
          $regex:
            '^\\s*(?:transport\\s*&\\s*logistics|transport\\s+and\\s+logistics|transport-logistics)\\s*$',
          $options: 'i',
        },
      },
    ]);
    assert.deepEqual(
      businessPipeline[1].$facet.results[2].$project.accountType,
      { $literal: 'business' },
    );

    // Browse discovery must not depend on real-time availability or freshness.
    assert.equal(geoNear.query['availability.isAvailable'], undefined);
    assert.equal(geoNear.query.isOnline, undefined);
    assert.equal(geoNear.query.lastLocationUpdate, undefined);
    assert.equal(geoNear.query.lastSeenAt, undefined);
  } finally {
    Provider.aggregate = originalProviderAggregate;
    Business.aggregate = originalBusinessAggregate;
  }
});

test('nearby endpoints reject invalid coordinates before querying', async () => {
  const originalProviderAggregate = Provider.aggregate;
  const originalBusinessAggregate = Business.aggregate;
  let queryCalled = false;
  Provider.aggregate = Business.aggregate = async () => {
    queryCalled = true;
    return [];
  };

  try {
    const invalidCoordinates = response();
    await ProviderController.getNearbyProviders(
      {
        body: { latitude: '6.5', longitude: 3.4 },
        query: {},
      },
      invalidCoordinates,
    );
    assert.equal(invalidCoordinates.statusCode, 400);
    assert.equal(queryCalled, false);

    const missingCoordinates = response();
    await getNearbyProducts({ body: {}, query: {} }, missingCoordinates);
    assert.equal(missingCoordinates.statusCode, 400);
    assert.equal(queryCalled, false);
  } finally {
    Provider.aggregate = originalProviderAggregate;
    Business.aggregate = originalBusinessAggregate;
  }
});

test('nearby pagination reuses the shared lenient getPagination helper', async () => {
  const originalProviderAggregate = Provider.aggregate;
  const originalBusinessAggregate = Business.aggregate;
  Provider.aggregate = Business.aggregate = async () => [];

  try {
    const res = response();
    await getNearbyProducts(
      {
        body: { latitude: 6.5, longitude: 3.4 },
        // Over-limit is clamped to 100 instead of returning 400.
        query: { page: 'abc', limit: '101' },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.pagination.page, 1);
    assert.equal(res.body.pagination.limit, 100);
  } finally {
    Provider.aggregate = originalProviderAggregate;
    Business.aggregate = originalBusinessAggregate;
  }
});

test('nearby products require approved in-stock products and return seller distance', async () => {
  const originalProviderAggregate = Provider.aggregate;
  const originalBusinessAggregate = Business.aggregate;
  let providerPipeline;
  let businessPipeline;

  Provider.aggregate = async (pipeline) => {
    providerPipeline = pipeline;
    return [
      {
        metadata: [{ total: 2 }],
        results: [
          {
            id: 'product-near',
            name: 'Nearby item',
            distanceMeters: 1250,
            seller: { id: 'seller-near', accountType: 'provider' },
          },
        ],
      },
    ];
  };
  Business.aggregate = async (pipeline) => {
    businessPipeline = pipeline;
    return [
      {
        metadata: [{ total: 1 }],
        results: [
          {
            id: 'product-far',
            name: 'Farther item',
            distanceMeters: 2400,
            seller: { id: 'seller-far', accountType: 'business' },
          },
        ],
      },
    ];
  };

  try {
    const res = response();
    await getNearbyProducts(
      {
        body: { latitude: 6.5, longitude: 3.4 },
        query: { limit: '1' },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].id, 'product-near');
    assert.equal(res.body.data[0].distanceKm, 1.25);
    assert.equal(res.body.data[0].seller.accountType, 'provider');
    assert.equal(res.body.pagination.total, 3);

    for (const [pipeline, ownerType, ownerModel] of [
      [providerPipeline, 'provider', 'Provider'],
      [businessPipeline, 'business', 'Business'],
    ]) {
      const geoNear = pipeline[0].$geoNear;
      assert.equal(geoNear.maxDistance, 50_000);
      assert.equal(geoNear.query.isActive, true);
      assert.deepEqual(geoNear.query.isDeleted, { $ne: true });
      assert.deepEqual(geoNear.query['currentLocation.coordinates'], {
        $exists: true,
        $ne: [],
      });
      // Static inventory must not be hidden by real-time seller state.
      assert.equal(geoNear.query['availability.isAvailable'], undefined);
      assert.equal(geoNear.query.isOnline, undefined);
      assert.equal(geoNear.query.lastLocationUpdate, undefined);
      assert.equal(geoNear.query.lastSeenAt, undefined);
      const productMatch = pipeline[1].$lookup.pipeline[0].$match;
      assert.equal(productMatch.ownerType, ownerType);
      assert.equal(productMatch.ownerModel, ownerModel);
      assert.equal(productMatch.status, 'approved');
      assert.deepEqual(productMatch.quantity, { $gt: 0 });
    }
  } finally {
    Provider.aggregate = originalProviderAggregate;
    Business.aggregate = originalBusinessAggregate;
  }
});

test('nearby Swagger operations are public and document the coordinate body', () => {
  for (const path of ['/api/v1/provider/nearby', '/api/v1/products/nearby']) {
    const operation = swaggerSpec.paths[path].post;
    assert.deepEqual(operation.security, []);
    assert.deepEqual(
      operation.requestBody.content['application/json'].schema.required,
      ['latitude', 'longitude'],
    );
    assert.ok(
      operation.parameters.some((parameter) => parameter.name === 'limit'),
    );
  }
  assert.deepEqual(
    swaggerSpec.paths['/api/v1/provider/nearby'].post.responses['200']
      .content['application/json'].schema.properties.data.items.properties
      .accountType.enum,
    ['provider', 'business'],
  );
  assert.equal(
    swaggerSpec.paths['/api/v1/provider/nearby'].post.responses['200']
      .content['application/json'].schema.properties.data.items.required.includes(
        'online',
      ),
    true,
  );
});

test('nearby POST routes are public and reject missing coordinates', async () => {
  const server = createApp().listen(0);
  await once(server, 'listening');

  const post = (path, body = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () =>
            resolve({ statusCode: res.statusCode, body: JSON.parse(body) }),
          );
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });

  const originalProviderAggregate = Provider.aggregate;
  const originalBusinessAggregate = Business.aggregate;
  try {
    for (const path of ['/api/v1/provider/nearby', '/api/v1/products/nearby']) {
      const result = await post(path);
      assert.equal(result.statusCode, 400);
      assert.equal(result.body.success, false);
    }

    Provider.aggregate = async (pipeline) => [
      {
        metadata: [{ total: 1 }],
        results: pipeline.some((stage) => stage.$lookup)
          ? [
              {
                id: 'product-1',
                name: 'Nearby product',
                price: 100,
                quantity: 1,
                currency: 'NGN',
                distanceMeters: 500,
                seller: { id: 'provider-1', accountType: 'provider' },
              },
            ]
          : [
              {
                id: 'provider-1',
                accountType: 'provider',
                distanceMeters: 500,
              },
            ],
      },
    ];
    Business.aggregate = async () => [
      { metadata: [{ total: 0 }], results: [] },
    ];

    for (const path of ['/api/v1/provider/nearby', '/api/v1/products/nearby']) {
      const result = await post(path, { latitude: 6.5, longitude: 3.4 });
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.success, true);
      assert.equal(result.body.data.length, 1);
      assert.equal(result.body.radiusKm, 50);
    }
  } finally {
    Provider.aggregate = originalProviderAggregate;
    Business.aggregate = originalBusinessAggregate;
    server.close();
    await once(server, 'close');
  }
});
