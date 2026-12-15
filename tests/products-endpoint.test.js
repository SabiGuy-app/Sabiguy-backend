const test = require('node:test');
const assert = require('node:assert/strict');

const { getProducts } = require('../src/modules/products/product.controller');
const Product = require('../src/modules/products/product.model');

const productQuery = (products) => ({
  populate() {
    return this;
  },
  sort() {
    return this;
  },
  skip() {
    return this;
  },
  limit() {
    return this;
  },
  lean: async () => products,
});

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

test('GET /products returns all statuses by default for owner', async () => {
  const origFind = Product.find;
  const origCountDocuments = Product.countDocuments;
  let filterUsed;
  Product.find = (filter) => {
    filterUsed = filter;
    return productQuery([{ name: 'Test', status: 'pending' }]);
  };
  Product.countDocuments = async () => 1;

  try {
    const req = { user: { id: 'u1', role: 'provider' }, query: {} };
    const res = withRes();
    await getProducts(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(filterUsed.status, undefined);
    assert.equal(filterUsed.owner, 'u1');
    assert.equal(filterUsed.ownerModel, 'Provider');
  } finally {
    Product.find = origFind;
    Product.countDocuments = origCountDocuments;
  }
});

test('GET /products accepts status filter for owner', async () => {
  const origFind = Product.find;
  const origCountDocuments = Product.countDocuments;
  let filterUsed;
  Product.find = (filter) => {
    filterUsed = filter;
    return productQuery([]);
  };
  Product.countDocuments = async () => 0;

  try {
    const req = { user: { id: 'b1', role: 'businessOwner' }, query: { status: 'approved' } };
    const res = withRes();
    await getProducts(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(filterUsed.status, 'approved');
    assert.equal(filterUsed.ownerModel, 'Business');
  } finally {
    Product.find = origFind;
    Product.countDocuments = origCountDocuments;
  }
});

test('GET /products allows admin and uses status filter', async () => {
  const origFind = Product.find;
  const origCountDocuments = Product.countDocuments;
  let filterUsed;
  Product.find = (filter) => {
    filterUsed = filter;
    return productQuery([]);
  };
  Product.countDocuments = async () => 0;

  try {
    const req = { user: { role: 'admin' }, query: { status: 'rejected' } };
    const res = withRes();
    await getProducts(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(filterUsed.status, 'rejected');
  } finally {
    Product.find = origFind;
    Product.countDocuments = origCountDocuments;
  }
});
