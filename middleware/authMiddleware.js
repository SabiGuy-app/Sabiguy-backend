const jwt = require("jsonwebtoken");
const Buyer = require("../models/ServiceUser");
const Provider = require("../models/ServiceProvider");
const Admin = require("../src/modules/admin/Admin.model");
const Business = require("../src/modules/business/business.model");

const roleModelMap = {
  buyer: Buyer,
  provider: Provider,
  admin: Admin,
  business: Business,
  businessOwner: Business,
};

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ message: "No token provided" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.tokenUse) {
      return res.status(403).json({
        success: false,
        message: "This token cannot be used for general API access",
      });
    }

    const { id, role, email } = decoded;

    const Model = roleModelMap[role];
    if (!Model) {
      return res.status(403).json({ message: "Invalid role" });
    }

    const user = await Model.findById(id);
    if (!user) {
      return res.status(404).json({ message: `${role} not found` });
    }
    if (user.isDeleted) {
      return res.status(403).json({ message: "Account deleted" });
    }
    if (user.isActive === false) {
      return res.status(403).json({ message: "Account deactivated" });
    }

    req.user = { id: user._id, role, adminRole: user.adminRole, email };
    next();
  } catch (err) {
    return res.status(401).json({ message: "Invalid token" });
  }
};

module.exports = authMiddleware;
