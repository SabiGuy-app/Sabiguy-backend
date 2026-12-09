const mongoose = require('mongoose');
const Product = require('./product.model');
const Provider = require('../../../models/ServiceProvider');
const Business = require('../business/business.model');
const Admin = require('../admin/Admin.model');
const {
  sendProductSubmittedEmail,
  sendProductReviewEmail,
} = require('../../config/emailVerification');
const { getPagination } = require('../../shared/utils/pagination');
const {
  parseCoordinates,
  metersToKilometers,
  buildGeoNearStage,
} = require('../../shared/utils/geo');

const ADMIN_ROLES = ['super_admin', 'verification_admin'];
const NEARBY_RADIUS_METERS = 50 * 1000;

const createProduct = async (req, res) => {
  try {
    const { name, price, quantity, description, currency, productImage } =
      req.body || {};
    if (typeof name !== 'string' || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: 'Product name is required' });
    }
    const numericPrice = Number(price);
    if (
      price === undefined ||
      !Number.isFinite(numericPrice) ||
      numericPrice < 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'Price must be a non-negative number',
      });
    }
    const stockQuantity = Number(quantity);
    if (
      quantity === undefined ||
      !Number.isInteger(stockQuantity) ||
      stockQuantity < 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'Quantity must be a non-negative integer',
      });
    }

    const ownerType = req.user.role === 'provider' ? 'provider' : 'business';
    const ownerModel = ownerType === 'provider' ? 'Provider' : 'Business';
    const Owner = ownerType === 'provider' ? Provider : Business;
    const owner = await Owner.findById(req.user.id).select(
      'fullName BusinessName email',
    );
    if (!owner)
      return res
        .status(404)
        .json({ success: false, message: 'Account not found' });

    const product = await Product.create({
      ownerType,
      owner: owner._id,
      ownerModel,
      name: name.trim(),
      description:
        typeof description === 'string' ? description.trim() : undefined,
      productImage:
        typeof productImage === 'string' ? productImage.trim() : undefined,
      price: numericPrice,
      quantity: stockQuantity,
      currency: currency || 'NGN',
      status: 'pending',
    });

    const admins = await Admin.find({
      adminRole: { $in: ADMIN_ROLES },
      emailVerified: true,
      isActive: { $ne: false },
    })
      .select('email')
      .lean();
    const submissions = await Promise.allSettled(
      admins.map((admin) =>
        sendProductSubmittedEmail(admin.email, {
          productName: product.name,
          price: product.price,
          currency: product.currency,
          accountType: ownerType,
          accountName: owner.fullName || owner.BusinessName || 'Not provided',
          accountEmail: owner.email,
          description: product.description || 'Not provided',
        }),
      ),
    );
    submissions.forEach((result, index) => {
      if (result.status === 'rejected')
        console.error(
          `Product review email failed for ${admins[index].email}:`,
          result.reason,
        );
    });

    return res.status(201).json({
      success: true,
      message: 'Product submitted for approval',
      data: product,
    });
  } catch (error) {
    console.error('Create product error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to submit product' });
  }
};

const getProducts = async (req, res) => {
  try {
    const allowedStatuses = ['pending', 'approved', 'rejected'];
    const status =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim()
        : undefined;
    if (status && !allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'status must be pending, approved, or rejected',
      });
    }
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100,
    );
    const filter = status ? { status } : {};

    if (req.user.role === 'admin') {
      filter.ownerType = { $in: ['provider', 'business'] };
      const [products, total] = await Promise.all([
        Product.find(filter)
          .populate('owner', 'fullName BusinessName email')
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        Product.countDocuments(filter),
      ]);
      return res.status(200).json({
        success: true,
        count: products.length,
        data: products,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
      });
    }

    if (!['provider', 'businessOwner', 'business'].includes(req.user.role)) {
      return res
        .status(403)
        .json({ success: false, message: 'Provider or business access only' });
    }

    const ownerType = req.user.role === 'provider' ? 'provider' : 'business';
    const ownerModel = ownerType === 'provider' ? 'Provider' : 'Business';
    filter.owner = req.user.id;
    filter.ownerModel = ownerModel;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    return res.status(200).json({
      success: true,
      count: products.length,
      data: products,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error('Get products error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to fetch products' });
  }
};

const getProductById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid product ID' });
    }
    const product = await Product.findOne({ _id: id, status: 'approved' })
      .populate('owner', 'fullName BusinessName profilePicture')
      .lean();
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: 'Approved product not found' });
    }
    return res.status(200).json({ success: true, data: product });
  } catch (error) {
    console.error('Get product by ID error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to fetch product' });
  }
};

const getAllProducts = async (req, res) => {
  try {
    const { status, ownerType } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100,
    );
    const filter = {};

    if (status !== undefined) {
      if (!['pending', 'approved', 'rejected'].includes(status)) {
        return res.status(400).json({
          success: false,
          message: 'status must be pending, approved, or rejected',
        });
      }
      filter.status = status;
    }
    if (ownerType !== undefined) {
      if (!['provider', 'business'].includes(ownerType)) {
        return res.status(400).json({
          success: false,
          message: 'ownerType must be provider or business',
        });
      }
      filter.ownerType = ownerType;
    }

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate('owner', 'fullName BusinessName email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      count: products.length,
      data: products,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error('Get all products error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to fetch products' });
  }
};

const updateProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid product ID' });
    }

    const ownerType = req.user.role === 'provider' ? 'provider' : 'business';
    const ownerModel = ownerType === 'provider' ? 'Provider' : 'Business';
    const body = req.body || {};
    const updates = {};

    if (Object.hasOwn(body, 'name')) {
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return res
          .status(400)
          .json({ success: false, message: 'Product name is required' });
      }
      updates.name = body.name.trim();
    }
    if (Object.hasOwn(body, 'price')) {
      const price = Number(body.price);
      if (body.price === '' || !Number.isFinite(price) || price < 0) {
        return res.status(400).json({
          success: false,
          message: 'Price must be a non-negative number',
        });
      }
      updates.price = price;
    }
    if (Object.hasOwn(body, 'quantity')) {
      const quantity = Number(body.quantity);
      if (body.quantity === '' || !Number.isInteger(quantity) || quantity < 0) {
        return res.status(400).json({
          success: false,
          message: 'Quantity must be a non-negative integer',
        });
      }
      updates.quantity = quantity;
    }
    if (Object.hasOwn(body, 'description')) {
      if (typeof body.description !== 'string') {
        return res
          .status(400)
          .json({ success: false, message: 'Description must be a string' });
      }
      updates.description = body.description.trim();
    }
    if (Object.hasOwn(body, 'currency')) {
      if (typeof body.currency !== 'string' || !body.currency.trim()) {
        return res.status(400).json({
          success: false,
          message: 'Currency must be a non-empty string',
        });
      }
      updates.currency = body.currency.trim();
    }
    if (Object.hasOwn(body, 'productImage')) {
      if (typeof body.productImage !== 'string') {
        return res
          .status(400)
          .json({ success: false, message: 'Product image must be a string' });
      }
      updates.productImage = body.productImage.trim();
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({
        success: false,
        message: 'Provide at least one field to update',
      });
    }

    // Any content change must be reviewed again before it is treated as approved.
    updates.status = 'pending';
    updates.reviewedAt = null;
    updates.reviewedBy = null;
    updates.reviewNote = null;

    const product = await Product.findOneAndUpdate(
      { _id: id, owner: req.user.id, ownerModel },
      { $set: updates },
      { new: true, runValidators: true },
    ).lean();

    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: 'Product not found' });
    }
    return res.status(200).json({
      success: true,
      message: 'Product updated and submitted for approval',
      data: product,
    });
  } catch (error) {
    console.error('Update product error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to update product' });
  }
};

const reviewProduct = async (req, res) => {
  try {
    if (!ADMIN_ROLES.includes(req.user.adminRole)) {
      return res
        .status(403)
        .json({ success: false, message: 'Verification admin access only' });
    }
    const { id } = req.params;
    const { status, note } = req.body || {};
    if (!mongoose.isValidObjectId(id))
      return res
        .status(400)
        .json({ success: false, message: 'Invalid product ID' });
    if (!['approved', 'rejected'].includes(status))
      return res.status(400).json({
        success: false,
        message: 'status must be approved or rejected',
      });
    const product = await Product.findOneAndUpdate(
      { _id: id, status: 'pending' },
      {
        $set: {
          status,
          reviewNote: typeof note === 'string' ? note.trim() : null,
          reviewedAt: new Date(),
          reviewedBy: req.user.id,
        },
      },
      { new: true, runValidators: true },
    ).populate('owner', 'email fullName BusinessName');
    if (!product)
      return res
        .status(404)
        .json({ success: false, message: 'Pending product not found' });
    if (product.owner?.email) {
      try {
        await sendProductReviewEmail(product.owner.email, {
          status: product.status,
          productName: product.name,
          price: product.price,
          currency: product.currency,
          accountName:
            product.owner.fullName || product.owner.BusinessName || 'there',
          reviewNote: product.reviewNote,
        });
      } catch (emailError) {
        console.error('Product review result email failed:', emailError);
      }
    }
    return res
      .status(200)
      .json({ success: true, message: `Product ${status}`, data: product });
  } catch (error) {
    console.error('Review product error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to review product' });
  }
};

const buildNearbyProductsPipeline = ({
  latitude,
  longitude,
  ownerType,
  ownerModel,
  resultLimit,
}) => [
  buildGeoNearStage({
    latitude,
    longitude,
    maxDistanceMeters: NEARBY_RADIUS_METERS,
    query: {
      isActive: true,
      isDeleted: { $ne: true },
      'currentLocation.coordinates': { $exists: true, $ne: [] },
    },
  }),
  {
    $lookup: {
      from: Product.collection.name,
      let: { sellerId: '$_id' },
      pipeline: [
        {
          $match: {
            ownerType,
            ownerModel,
            status: 'approved',
            quantity: { $gt: 0 },
            $expr: { $eq: ['$owner', '$$sellerId'] },
          },
        },
        {
          $project: {
            _id: 1,
            name: 1,
            description: 1,
            productImage: 1,
            price: 1,
            quantity: 1,
            currency: 1,
          },
        },
      ],
      as: 'product',
    },
  },
  { $unwind: '$product' },
  {
    $facet: {
      metadata: [{ $count: 'total' }],
      results: [
        // $geoNear yields nearest seller first. Products from the same seller
        // share the distance, so break those ties deterministically.
        { $sort: { distanceMeters: 1, _id: 1, 'product._id': 1 } },
        { $limit: resultLimit },
        {
          $project: {
            _id: 0,
            id: { $toString: '$product._id' },
            name: '$product.name',
            description: '$product.description',
            productImage: '$product.productImage',
            price: '$product.price',
            quantity: '$product.quantity',
            currency: '$product.currency',
            distanceMeters: 1,
            seller: {
              id: { $toString: '$_id' },
              accountType: ownerType,
              fullName: { $ifNull: ['$fullName', '$BusinessName'] },
              BusinessName: 1,
              profilePicture: 1,
            },
          },
        },
      ],
    },
  },
];

/**
 * Find nearby products
 * POST /api/v1/products/nearby
 *
 * Returns approved, in-stock products from active providers and businesses
 * with a saved location within 50 km, ordered by seller distance. Sellers do
 * not need to be available or online.
 */
const getNearbyProducts = async (req, res) => {
  const coordinates = parseCoordinates(req.body);
  if (!coordinates) {
    return res.status(400).json({
      success: false,
      message: 'Valid numeric latitude and longitude are required',
    });
  }

  const { page, limit, skip } = getPagination(req);

  try {
    const resultLimit = skip + limit;
    // Products can be owned by either a provider or a business.
    const [providerResult, businessResult] = await Promise.all([
      Provider.aggregate(
        buildNearbyProductsPipeline({
          ...coordinates,
          ownerType: 'provider',
          ownerModel: 'Provider',
          resultLimit,
        }),
      ),
      Business.aggregate(
        buildNearbyProductsPipeline({
          ...coordinates,
          ownerType: 'business',
          ownerModel: 'Business',
          resultLimit,
        }),
      ),
    ]);

    const providerFacet = providerResult?.[0] || { metadata: [], results: [] };
    const businessFacet = businessResult?.[0] || { metadata: [], results: [] };
    const total =
      (providerFacet.metadata?.[0]?.total || 0) +
      (businessFacet.metadata?.[0]?.total || 0);

    // Each collection is already nearest-first; merge and take the global page.
    const data = [...providerFacet.results, ...businessFacet.results]
      .sort(
        (a, b) =>
          a.distanceMeters - b.distanceMeters ||
          a.seller.id.localeCompare(b.seller.id) ||
          a.id.localeCompare(b.id),
      )
      .slice(skip, resultLimit)
      .map(({ distanceMeters, ...product }) => ({
        ...product,
        distanceKm: metersToKilometers(distanceMeters),
      }));

    return res.status(200).json({
      success: true,
      count: data.length,
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      radiusKm: NEARBY_RADIUS_METERS / 1000,
    });
  } catch (error) {
    console.error('Nearby products search error:', error);
    return res
      .status(500)
      .json({ success: false, message: 'Failed to find nearby products' });
  }
};

module.exports = {
  createProduct,
  getProducts,
  getProductById,
  getAllProducts,
  updateProduct,
  reviewProduct,
  getNearbyProducts,
};
