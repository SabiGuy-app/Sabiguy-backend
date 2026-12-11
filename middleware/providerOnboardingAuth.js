const jwt = require("jsonwebtoken");
const Provider = require("../models/ServiceProvider");
const authMiddleware = require("./authMiddleware");

const TOKEN_USE = "provider-onboarding";
const AUDIENCE = "provider-onboarding";
const TOKEN_TTL = "30m";
const SCOPES = [
  "provider:profile-details",
  "provider:profile-info",
  "provider:job-service",
  "provider:service-details",
  "provider:work-visuals",
  "provider:facial-capture",
  "kyc:nin",
  "kyc:nin-reverify",
  "file:upload",
];
const FILE_UPLOAD_CATEGORIES = new Set([
  "profile_pictures",
  "facial_captures",
  "work_visuals",
  "automobiles",
  "identity_docs",
  "certificates",
  "other_files",
]);
const ROUTE_SCOPES = {
  "PATCH:/profile-details": "provider:profile-details",
  "POST:/": "provider:profile-info",
  "POST:/job-service": "provider:job-service",
  "POST:/service-details": "provider:service-details",
  "PATCH:/service-details": "provider:service-details",
  "PUT:/work-visuals": "provider:work-visuals",
  "POST:/facial-capture": "provider:facial-capture",
  "POST:/nin": "kyc:nin",
  "POST:/nin/reverify": "kyc:nin-reverify",
};

const normalizeEmail = (email) =>
  String(email || "")
    .trim()
    .toLowerCase();

const createProviderOnboardingToken = (provider) =>
  jwt.sign(
    {
      id: String(provider._id),
      role: "provider",
      email: normalizeEmail(provider.email),
      tokenUse: TOKEN_USE,
      scope: SCOPES,
    },
    process.env.JWT_SECRET,
    { expiresIn: TOKEN_TTL, audience: AUDIENCE },
  );

const sendUnauthorized = (res, status, message) =>
  res.status(status).json({ success: false, message });

async function providerOnboardingAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return sendUnauthorized(res, 401, "No token provided");
  }

  const token = authHeader.slice("Bearer ".length);
  let decoded;

  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return sendUnauthorized(res, 401, "Invalid token");
  }

  if (decoded.tokenUse !== TOKEN_USE) {
    return authMiddleware(req, res, () => {
      if (
        req.baseUrl.endsWith("/provider") &&
        req.user.role !== "provider"
      ) {
        return sendUnauthorized(res, 403, "Provider access only");
      }

      if (
        req.baseUrl.endsWith("/file") &&
        normalizeEmail(req.params.email) !== normalizeEmail(req.user.email)
      ) {
        return sendUnauthorized(
          res,
          403,
          "You can only upload files to your own account",
        );
      }
      return next();
    });
  }

  if (
    decoded.aud !== AUDIENCE ||
    decoded.role !== "provider" ||
    !Array.isArray(decoded.scope)
  ) {
    return sendUnauthorized(res, 401, "Invalid onboarding token");
  }

  let requiredScope;
  if (req.baseUrl.endsWith("/provider")) {
    requiredScope = ROUTE_SCOPES[`${req.method}:${req.path}`];
  } else if (req.baseUrl.endsWith("/kyc")) {
    requiredScope = ROUTE_SCOPES[`${req.method}:${req.path}`];
  } else if (req.baseUrl.endsWith("/file") && req.method === "POST") {
    requiredScope = "file:upload";
  }

  if (!requiredScope || !decoded.scope.includes(requiredScope)) {
    return sendUnauthorized(
      res,
      403,
      "Onboarding token is not authorized for this endpoint",
    );
  }

  if (requiredScope === "file:upload") {
    if (!FILE_UPLOAD_CATEGORIES.has(req.params.category)) {
      return sendUnauthorized(
        res,
        403,
        "Onboarding token cannot upload files in this category",
      );
    }
    if (normalizeEmail(req.params.email) !== normalizeEmail(decoded.email)) {
      return sendUnauthorized(
        res,
        403,
        "You can only upload files to your own account",
      );
    }
  }

  try {
    const provider = await Provider.findById(decoded.id);
    if (
      !provider ||
      provider.isDeleted ||
      provider.isActive === false ||
      normalizeEmail(provider.email) !== normalizeEmail(decoded.email)
    ) {
      return sendUnauthorized(res, 403, "Provider account is not available");
    }

    req.user = {
      id: provider._id,
      role: "provider",
      email: provider.email,
    };
    return next();
  } catch (error) {
    console.error("Provider onboarding authentication error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to authenticate onboarding token",
    });
  }
}

module.exports = {
  providerOnboardingAuth,
  createProviderOnboardingToken,
};
