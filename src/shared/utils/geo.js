const METERS_PER_KILOMETER = 1000;

/**
 * Read numeric latitude/longitude from a request body and enforce GPS bounds.
 * Returns null when either value is missing, non-numeric, or out of range.
 */
const parseCoordinates = (body) => {
  const { latitude, longitude } = body || {};
  if (
    typeof latitude !== 'number' ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    typeof longitude !== 'number' ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }
  return { latitude, longitude };
};

/** Convert a MongoDB meter distance to the API's two-decimal kilometer value. */
const metersToKilometers = (meters) =>
  Number((meters / METERS_PER_KILOMETER).toFixed(2));

/**
 * Build a `$geoNear` stage over the shared `currentLocation` GeoJSON field.
 * Documents without a valid point are excluded by MongoDB.
 */
const buildGeoNearStage = ({
  latitude,
  longitude,
  maxDistanceMeters,
  query,
  distanceField = 'distanceMeters',
}) => ({
  $geoNear: {
    // Select the 2dsphere index on currentLocation explicitly.
    key: 'currentLocation',
    near: {
      // GeoJSON coordinates are ordered [longitude, latitude].
      type: 'Point',
      coordinates: [longitude, latitude],
    },
    distanceField,
    maxDistance: maxDistanceMeters,
    spherical: true,
    query,
  },
});

/**
 * Build the aggregation pipeline for nearby provider or business accounts.
 * The supplied query filters eligible accounts, while the projection returns
 * shared profile fields plus fields specific to the requested account type.
 */
const buildNearbyAccountsPipeline = ({
  latitude,
  longitude,
  query,
  accountType,
  maxDistanceMeters,
  resultLimit,
}) => {
  const projection = {
    _id: 0,
    id: { $toString: '$_id' },
    accountType: { $literal: accountType },
    fullName: { $ifNull: ['$fullName', '$BusinessName'] },
    BusinessName: 1,
    profilePicture: 1,
    rating: 1,
    services: '$service',
    lastLocationUpdate: 1,
    distanceMeters: 1,
  };

  if (accountType === 'provider') {
    projection.providerAccountType = '$accountType';
    projection.jobs = '$job';
    projection.isAvailable = '$availability.isAvailable';
  } else {
    projection.businessCategory = 1;
  }

  return [
    buildGeoNearStage({
      latitude,
      longitude,
      maxDistanceMeters,
      query,
    }),
    {
      $facet: {
        metadata: [{ $count: 'total' }],
        results: [
          { $sort: { distanceMeters: 1, _id: 1 } },
          { $limit: resultLimit },
          { $project: projection },
        ],
      },
    },
  ];
};

module.exports = {
  parseCoordinates,
  metersToKilometers,
  buildGeoNearStage,
  buildNearbyAccountsPipeline,
};
