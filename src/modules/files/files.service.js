const cloudinary = require("../../cloudinary.js");
const filesRepository = require("./files.repository");

const uploadBufferToCloudinary = (buffer, options) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error) return reject(error);
      if (!result) {
        return reject(new Error("Cloudinary returned no upload result"));
      }
      return resolve(result);
    });
    stream.end(buffer);
  });

class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = "ForbiddenError";
  }
}

exports.NotFoundError = NotFoundError;
exports.ValidationError = ValidationError;
exports.ForbiddenError = ForbiddenError;

const allowedCategories = [
  "profile_pictures",
  "facial_captures",
  "work_visuals",
  "automobiles",
  "identity_docs",
  "certificates",
  "productImages",
];

exports.uploadFile = async ({ email, rawCategory, file, userId, userRole }) => {
  const category = allowedCategories.includes(rawCategory)
    ? rawCategory
    : "other_files";

  if (!email) {
    throw new ValidationError("Email is compulsory");
  }

  let user;
  let role;
  if (userRole === "provider") {
    user = await filesRepository.findProviderByEmail(email);
    role = "provider";
  } else if (userRole === "buyer") {
    user = await filesRepository.findBuyerByEmail(email);
    role = "buyer";
  } else if (userRole === "businessOwner" || userRole === "business") {
    user = await filesRepository.findBusinessByEmail(email);
    role = "businessOwner";
  } else {
    throw new ForbiddenError("This account type cannot upload files");
  }

  if (!user) {
    throw new NotFoundError("User not found");
  }
  if (String(user._id) !== String(userId)) {
    throw new ForbiddenError("Email does not match the authenticated account");
  }

  if (!file) {
    throw new ValidationError("No file uploaded");
  }

  const result = await uploadBufferToCloudinary(file.buffer, {
    folder: `SabiGuy/${role}/${category}`,
    resource_type: "auto",
  });

  const filePayload = {
    filename: file.originalname,
    url: result.secure_url,
    resource_type: result.resource_type,
    email,
    category,
  };

  if (role === "provider") {
    filePayload.provider = user._id;
  } else if (role === "buyer") {
    filePayload.buyer = user._id;
  } else if (role === "businessOwner") {
    filePayload.business = user._id;
  }

  const savedFile = await filesRepository.createFile(filePayload);

  if (role === "provider") {
    await filesRepository.pushFileToProvider(user._id, savedFile._id);
  } else if (role === "buyer") {
    await filesRepository.pushFileToBuyer(user._id, savedFile._id);
  } else if (role === "businessOwner") {
    await filesRepository.pushFileToBusiness(user._id, savedFile._id);
  }

  return savedFile;
};
