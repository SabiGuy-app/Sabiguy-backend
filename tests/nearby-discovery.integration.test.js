/**
 * Real-database integration coverage for the nearby discovery endpoints.
 *
 * This test connects to an isolated, uniquely named MongoDB database derived
 * from DATABASE_URL, seeds accounts/products at known coordinates, and runs the
 * actual aggregation pipelines. It is skipped automatically when no database is
 * configured or reachable, so the default suite stays green in environments
 * without MongoDB.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const Provider = require('../models/ServiceProvider');
const Business = require('../src/modules/business/business.model');
const Product = require('../src/modules/products/product.model');
const ProviderController = require('../src/modules/provider/provider.controller');
const {
  getNearbyProducts,
} = require('../src/modules/products/product.controller');

const buildTestUri = () => {
  if (!process.env.DATABASE_URL) return null;
  try {
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/sabiGuy_nearby_it_${process.pid}_${Date.now()}`;
    return url.toString();
  } catch {
    return null;
  }
};

const makeRes = () => ({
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

const CENTER = { latitude: 6.5244, longitude: 3.3792 };
const now = Date.now();
const recent = new Date(now - 60 * 1000);
const stale = new Date(now - 30 * 60 * 1000);

test(
  'nearby discovery returns only eligible sellers/products within 50 km (real MongoDB)',
  { timeout: 90_000 },
  async (t) => {
    const uri = buildTestUri();
    if (!uri) return t.skip('DATABASE_URL is not configured');

    try {
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 3_000 });
    } catch (error) {
      return t.skip(`MongoDB is not reachable: ${error.message}`);
    }

    try {
      await mongoose.connection.dropDatabase();
      await Promise.all([
        Provider.createIndexes(),
        Business.createIndexes(),
        Product.createIndexes(),
      ]);

      const pNear = await Provider.create({
        fullName: 'Near Provider',
        email: `near-${now}@test.local`,
        accountType: 'personal',
        isActive: true,
        availability: { isAvailable: true },
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
        service: [{ serviceName: 'Cleaning', fixedPrice: 5000 }],
        rating: { average: 4.5, count: 3 },
      });
      const pMid = await Provider.create({
        fullName: 'Mid Provider',
        email: `mid-${now}@test.local`,
        isActive: true,
        availability: { isAvailable: true },
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude + 0.4047],
        },
      });
      const pFar = await Provider.create({
        fullName: 'Far Provider',
        email: `far-${now}@test.local`,
        isActive: true,
        availability: { isAvailable: true },
        lastLocationUpdate: recent,
        currentLocation: { type: 'Point', coordinates: [3.9, 7.1] },
      });
      const pUnavailable = await Provider.create({
        fullName: 'Unavailable Provider',
        email: `unavailable-${now}@test.local`,
        isActive: true,
        availability: { isAvailable: false },
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const pStale = await Provider.create({
        fullName: 'Stale Provider',
        email: `stale-${now}@test.local`,
        isActive: true,
        availability: { isAvailable: true },
        lastLocationUpdate: stale,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const pTransport = await Provider.create({
        fullName: 'Transport Provider',
        email: `transport-${now}@test.local`,
        isActive: true,
        job: [{ service: 'Transport & Logistics', title: 'Car Driver' }],
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const pMixedCategory = await Provider.create({
        fullName: 'Mixed Category Provider',
        email: `mixed-${now}@test.local`,
        isActive: true,
        job: [
          { service: 'Beauty & Personal Care', title: 'Hair Dresser' },
          { service: 'Transport & Logistics', title: 'Car Driver' },
        ],
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const pDeleted = await Provider.create({
        fullName: 'Deleted Provider',
        email: `deleted-${now}@test.local`,
        isDeleted: true,
        isActive: true,
        availability: { isAvailable: true },
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });

      const bNear = await Business.create({
        fullName: 'Near Biz Owner',
        BusinessName: 'Near Business',
        email: `near-biz-${now}@test.local`,
        accountType: 'business',
        isActive: true,
        availability: { isAvailable: true },
        isOnline: true,
        lastSeenAt: recent,
        lastLocationUpdate: recent,
        currentLocation: { type: 'Point', coordinates: [3.4, 6.55] },
      });
      const bTransport = await Business.create({
        fullName: 'Transport Business Owner',
        BusinessName: 'Transport Business',
        email: `transport-business-${now}@test.local`,
        accountType: 'business',
        businessCategory: 'Transport & Logistics',
        isActive: true,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const bOffline = await Business.create({
        fullName: 'Offline Biz Owner',
        BusinessName: 'Offline Business',
        email: `offline-biz-${now}@test.local`,
        accountType: 'business',
        isActive: true,
        availability: { isAvailable: true },
        isOnline: false,
        lastSeenAt: recent,
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const bStaleSeen = await Business.create({
        fullName: 'Stale Biz Owner',
        BusinessName: 'Stale Business',
        email: `stale-biz-${now}@test.local`,
        accountType: 'business',
        isActive: true,
        availability: { isAvailable: true },
        isOnline: true,
        lastSeenAt: stale,
        lastLocationUpdate: recent,
        currentLocation: {
          type: 'Point',
          coordinates: [CENTER.longitude, CENTER.latitude],
        },
      });
      const bFar = await Business.create({
        fullName: 'Far Biz Owner',
        BusinessName: 'Far Business',
        email: `far-biz-${now}@test.local`,
        accountType: 'business',
        isActive: true,
        availability: { isAvailable: true },
        isOnline: true,
        lastSeenAt: recent,
        lastLocationUpdate: recent,
        currentLocation: { type: 'Point', coordinates: [3.9, 7.1] },
      });

      const product = (
        owner,
        ownerType,
        ownerModel,
        name,
        quantity,
        status = 'approved',
      ) => ({
        ownerType,
        owner: owner._id,
        ownerModel,
        name,
        price: 1000,
        quantity,
        status,
        currency: 'NGN',
      });

      await Product.create([
        product(pNear, 'provider', 'Provider', 'P1-A', 5),
        product(pNear, 'provider', 'Provider', 'P1-B', 5),
        product(pNear, 'provider', 'Provider', 'P1-C', 5),
        product(pNear, 'provider', 'Provider', 'P1-PENDING', 5, 'pending'),
        product(pNear, 'provider', 'Provider', 'P1-ZERO', 0),
        product(bNear, 'business', 'Business', 'B1-A', 2),
        product(pMid, 'provider', 'Provider', 'P2-A', 4),
        product(pFar, 'provider', 'Provider', 'P3-A', 4),
        // These sellers have no fresh availability/online signal but must still
        // surface because static inventory only depends on active + located.
        product(pUnavailable, 'provider', 'Provider', 'PU-A', 1),
        product(pStale, 'provider', 'Provider', 'PS-A', 1),
        product(bOffline, 'business', 'Business', 'BOFF-A', 1),
        product(bStaleSeen, 'business', 'Business', 'BSTALE-A', 1),
      ]);

      // ---- Nearby providers and non-transport businesses ----
      const providerRes = makeRes();
      await ProviderController.getNearbyProviders(
        { body: CENTER, query: { limit: '20' } },
        providerRes,
      );

      assert.equal(providerRes.statusCode, 200);
      assert.equal(providerRes.body.radiusKm, 50);
      assert.equal(providerRes.body.pagination.total, 7);
      assert.equal(providerRes.body.count, 7);

      const providersById = new Map(
        providerRes.body.data.map((row) => [row.id, row]),
      );
      // Active + located providers appear regardless of availability/freshness,
      // except transport providers. Nearby non-transport businesses are included.
      assert.deepEqual(
        [...providersById.keys()].sort(),
        [
          String(bNear._id),
          String(bOffline._id),
          String(bStaleSeen._id),
          String(pNear._id),
          String(pMid._id),
          String(pUnavailable._id),
          String(pStale._id),
        ].sort(),
      );
      for (const excluded of [
        pFar,
        pTransport,
        pMixedCategory,
        pDeleted,
        bTransport,
        bFar,
      ]) {
        assert.equal(providersById.has(String(excluded._id)), false);
      }

      const providerIds = providerRes.body.data.map((row) => row.id);
      assert.equal(providerIds[providerIds.length - 1], String(pMid._id));
      assert.ok(providersById.get(String(pMid._id)).distanceKm > 44);
      assert.ok(providersById.get(String(pMid._id)).distanceKm < 46);
      assert.equal(providersById.get(String(bNear._id)).accountType, 'business');
      for (const closeId of [pNear._id, pUnavailable._id, pStale._id]) {
        assert.ok(providersById.get(String(closeId)).distanceKm < 0.01);
        assert.equal(
          providersById.get(String(closeId)).accountType,
          'provider',
        );
      }
      assert.equal(
        providersById.get(String(pNear._id)).accountType,
        'provider',
      );

      // ---- Nearby products (both seller types, ordered by seller distance) ----
      const allRes = makeRes();
      await getNearbyProducts({ body: CENTER, query: { limit: '20' } }, allRes);
      assert.equal(allRes.statusCode, 200);

      const expectedProductNames = [
        'P1-A',
        'P1-B',
        'P1-C',
        'B1-A',
        'P2-A',
        'PU-A',
        'PS-A',
        'BOFF-A',
        'BSTALE-A',
      ];
      assert.equal(allRes.body.pagination.total, expectedProductNames.length);
      assert.equal(allRes.body.count, expectedProductNames.length);

      const allNames = allRes.body.data.map((row) => row.name);
      assert.deepEqual(
        allNames.slice().sort(),
        expectedProductNames.slice().sort(),
      );
      for (const excluded of ['P1-PENDING', 'P1-ZERO', 'P3-A']) {
        assert.equal(allNames.includes(excluded), false);
      }

      // Results are globally nearest-first across both seller collections.
      for (let index = 1; index < allRes.body.data.length; index += 1) {
        assert.ok(
          allRes.body.data[index].distanceKm >=
            allRes.body.data[index - 1].distanceKm,
        );
      }
      const lastProduct = allRes.body.data[allRes.body.data.length - 1];
      const secondToLast = allRes.body.data[allRes.body.data.length - 2];
      assert.equal(lastProduct.name, 'P2-A');
      assert.equal(lastProduct.seller.id, String(pMid._id));
      assert.ok(lastProduct.distanceKm > 44 && lastProduct.distanceKm < 46);
      assert.equal(secondToLast.name, 'B1-A');
      assert.equal(secondToLast.seller.id, String(bNear._id));
      assert.ok(secondToLast.distanceKm > 3.5 && secondToLast.distanceKm < 3.8);

      // Sellers missing a fresh availability/online signal still surface.
      for (const name of ['PU-A', 'PS-A', 'BOFF-A', 'BSTALE-A']) {
        assert.equal(allNames.includes(name), true);
      }

      // ---- Cross-collection pagination remains globally sorted ----
      const page = async (pageNumber) => {
        const res = makeRes();
        await getNearbyProducts(
          { body: CENTER, query: { page: String(pageNumber), limit: '2' } },
          res,
        );
        assert.equal(res.statusCode, 200);
        return res.body;
      };

      const pages = [];
      for (let pageNumber = 1; pageNumber <= 5; pageNumber += 1) {
        pages.push(await page(pageNumber));
      }
      assert.equal(pages[0].pagination.total, expectedProductNames.length);
      assert.equal(pages[0].pagination.totalPages, 5);
      assert.equal(pages[0].count, 2);

      const paginated = pages.flatMap((body) => body.data);
      assert.equal(paginated.length, expectedProductNames.length);
      assert.deepEqual(
        paginated.map((row) => row.name).sort(),
        expectedProductNames.slice().sort(),
      );
      for (let index = 1; index < paginated.length; index += 1) {
        assert.ok(
          paginated[index].distanceKm >= paginated[index - 1].distanceKm,
        );
      }
    } finally {
      try {
        await mongoose.connection.dropDatabase();
      } catch {
        /* best effort */
      }
      try {
        await mongoose.disconnect();
      } catch {
        /* best effort */
      }
    }
  },
);
