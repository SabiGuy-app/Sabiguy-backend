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

module.exports = {
  parseCoordinates,
  metersToKilometers,
  buildGeoNearStage,
};
