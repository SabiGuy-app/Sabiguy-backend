const Buyer = require("../../../models/ServiceUser");
const Provider = require("../../../models/ServiceProvider");
const Business = require("../business/business.model");
const dojahService = require("../../services/dojah.service");
const cloudinary = require("../../cloudinary");
const NIN_VERIFICATION_LOCK_TIMEOUT_MS = 2 * 60 * 1000;

const accountModelByRole = {
  buyer: Buyer,
  provider: Provider,
  businessOwner: Business,
  business: Business,
};

const normalizeName = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

function ninNameMatches(fullName, ninDetails) {
  const accountNameParts = normalizeName(fullName).split(" ").filter(Boolean);
  const dojahFirstNameParts = normalizeName(ninDetails?.first_name).split(" ").filter(Boolean);
  const dojahLastNameParts = normalizeName(ninDetails?.last_name).split(" ").filter(Boolean);
  if (!accountNameParts.length || !dojahFirstNameParts.length || !dojahLastNameParts.length) {
    return false;
  }
  const accountNameSet = new Set(accountNameParts);
  return [...dojahFirstNameParts, ...dojahLastNameParts].every((part) => accountNameSet.has(part));
}

function hasUsableNinDetails(details) {
  return (
    /^\d{11}$/.test(String(details?.nin || "").trim()) &&
    Boolean(normalizeName(details?.first_name)) &&
    Boolean(normalizeName(details?.last_name))
  );
}

function getDojahErrorMessage(data) {
  if (!data || typeof data !== "object") return undefined;
  const candidate = data.message || data.error_description || data.error;
  if (typeof candidate === "string") return candidate.slice(0, 500);
  if (candidate && typeof candidate === "object") {
    const message = candidate.message || candidate.description || candidate.code;
    if (typeof message === "string") return message.slice(0, 500);
  }
  return undefined;
}

function getImageDataUri(photo) {
  if (typeof photo !== "string" || !photo.trim()) return null;

  let base64 = photo.trim();
  const dataUriMatch = base64.match(/^data:image\/(jpeg|png|webp);base64,([\s\S]+)$/i);
  if (dataUriMatch) base64 = dataUriMatch[2];
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
    throw new Error("Dojah returned an invalid base64 image");
  }

  const imageBuffer = Buffer.from(base64, "base64");
  if (!imageBuffer.length || imageBuffer.length > 10 * 1024 * 1024) {
    throw new Error("Dojah returned an empty or oversized image");
  }

  let mimeType;
  if (imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff) {
    mimeType = "image/jpeg";
  } else if (
    imageBuffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    mimeType = "image/png";
  } else if (
    imageBuffer.toString("ascii", 0, 4) === "RIFF" &&
    imageBuffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    mimeType = "image/webp";
  } else {
    throw new Error("Dojah returned an unsupported image format");
  }

  return `data:${mimeType};base64,${imageBuffer.toString("base64")}`;
}

async function uploadNinImage(photo, role, accountId) {
  const dataUri = getImageDataUri(photo);
  if (!dataUri) return null;

  const result = await cloudinary.uploader.upload(dataUri, {
    folder: `SabiGuy/${role}/identity_docs/nin`,
    public_id: String(accountId),
    overwrite: true,
    invalidate: true,
    resource_type: "image",
  });
  return result.secure_url;
}

async function verifyNin(req, res) {
  const nin = String(req.body?.nin || "").trim();
  if (!/^\d{11}$/.test(nin)) {
    return res.status(400).json({ success: false, message: "NIN must be exactly 11 digits" });
  }

  let AccountForCleanup;
  let claimedAccountId;
  try {
    const Account = accountModelByRole[req.user.role];
    if (!Account) {
      return res.status(403).json({ success: false, message: "This account type cannot verify a NIN" });
    }
    AccountForCleanup = Account;

    // Claim the one allowed Dojah request atomically so duplicate requests cannot
    // trigger multiple paid verification calls.
    const now = new Date();
    const staleLockBefore = new Date(now.getTime() - NIN_VERIFICATION_LOCK_TIMEOUT_MS);
    const claimFilter = {
      _id: req.user.id,
      ninVerified: { $ne: true },
      $and: [
        {
          $or: [
            { ninVerificationInProgress: { $ne: true } },
            { ninVerificationStartedAt: { $exists: false } },
            { ninVerificationStartedAt: null },
            { ninVerificationStartedAt: { $lt: staleLockBefore } },
          ],
        },
        {
          $or: [
            { ninDetails: { $exists: false } },
            { ninDetails: { $size: 0 } },
            { "ninDetails.0.first_name": { $in: [null, ""] } },
            { "ninDetails.0.last_name": { $in: [null, ""] } },
          ],
        },
      ],
    };
    const claimVerification = () => Account.findOneAndUpdate(
      claimFilter,
      { $set: { ninVerificationInProgress: true, ninVerificationStartedAt: now } },
      { new: true },
    ).select("+ninDetails +ninVerificationAttempted +ninVerificationInProgress +ninVerificationStartedAt +ninReverificationAttempts +ninReverificationLocked");
    let account = await claimVerification();

    if (!account) {
      const existing = await Account.findById(req.user.id).select(
        "+ninDetails +ninVerificationAttempted +ninVerificationInProgress +ninVerificationStartedAt +ninReverificationAttempts +ninReverificationLocked",
      );
      if (!existing) {
        return res.status(404).json({ success: false, message: "Account not found" });
      }
      if (existing.ninVerified) {
        return res.status(200).json({
          success: true,
          message: "NIN is already verified",
          data: { ninVerified: true, ninVerifiedAt: existing.ninVerifiedAt },
        });
      }
      const existingDetails = existing.ninDetails?.[existing.ninDetails.length - 1];
      if (existing.ninDetails?.length && hasUsableNinDetails(existingDetails)) {
        return res.status(409).json({
          success: false,
          message: "NIN details are already saved. Use the reverify NIN endpoint.",
        });
      }
      if (existing.ninVerificationInProgress) {
        return res.status(409).json({
          success: false,
          message: "NIN verification is already in progress. Please try again shortly.",
        });
      }
      // Clear incomplete records created by older versions that accepted an
      // empty or malformed Dojah entity, then claim the lookup again.
      if (existing.ninDetails?.length) {
        await Account.updateOne(
          { _id: existing._id, ninVerified: { $ne: true }, ninVerificationInProgress: { $ne: true } },
          {
            $set: {
              ninDetails: [],
              nin: null,
              ninImage: null,
              ninVerificationAttempted: false,
              ninVerificationStartedAt: null,
              ninReverificationAttempts: 0,
              ninReverificationLocked: false,
            },
          },
        );
        account = await claimVerification();
      }
      if (!account) {
        return res.status(409).json({
          success: false,
          message: "NIN verification could not be started. Please try again.",
        });
      }
    }
    claimedAccountId = account._id;

    const result = await dojahService.verifyNin(nin);
    const entity = result?.entity || result?.data?.entity;
    const returnedNin = String(entity?.nin || "").trim();
    if (
      !entity ||
      typeof entity !== "object" ||
      (returnedNin &&
        (!/^\d{11}$/.test(returnedNin) || returnedNin !== nin)) ||
      !String(entity.first_name || "").trim() ||
      !String(entity.last_name || "").trim()
    ) {
      const invalidReason = !entity
        ? "missing_entity"
        : returnedNin && !/^\d{11}$/.test(returnedNin)
          ? "missing_or_invalid_returned_nin"
          : returnedNin && returnedNin !== nin
            ? "returned_nin_did_not_match_request"
            : !String(entity.first_name || "").trim()
              ? "missing_first_name"
              : "missing_last_name";
      console.warn("Dojah NIN response rejected", {
        reason: invalidReason,
        responseKeys: result && typeof result === "object" ? Object.keys(result) : [],
        entityKeys: entity && typeof entity === "object" ? Object.keys(entity) : [],
      });
      await Account.updateOne(
        { _id: account._id, ninVerificationInProgress: true },
        { $set: { ninVerificationInProgress: false, ninVerificationStartedAt: null } },
      );
      return res.status(422).json({
        success: false,
        message: "We could not verify the supplied NIN. Check the number and try again.",
      });
    }

    let ninImage = null;
    if (entity.photo) {
      try {
        ninImage = await uploadNinImage(entity.photo, req.user.role, account._id);
      } catch (imageError) {
        // Keep the returned photo in the private ninDetails field if the upload
        // service is temporarily unavailable; it can be uploaded on reverify.
        console.error("NIN photo upload failed:", imageError.message);
      }
    }

    const details = {
      first_name: entity.first_name || "",
      last_name: entity.last_name || "",
      middle_name: entity.middle_name || "",
      phone_number: entity.phone_number || "",
      date_of_birth: entity.date_of_birth || "",
      gender: entity.gender || "",
      photo: ninImage || entity.photo || "",
      nin: entity.nin || nin,
    };
    const namesMatch = ninNameMatches(account.fullName, details);
    const verificationTime = namesMatch ? new Date() : null;
    const savedFields = {
      ninDetails: [details],
      nin: details.nin,
      ninVerified: namesMatch,
      ninVerifiedAt: verificationTime,
      ninVerificationAttempted: true,
      ninVerificationInProgress: false,
      ninVerificationStartedAt: null,
      ninReverificationAttempts: 0,
      ninReverificationLocked: false,
    };
    if (ninImage) savedFields.ninImage = ninImage;
    const saveResult = await Account.updateOne(
      { _id: account._id, ninVerificationInProgress: true },
      { $set: savedFields },
      { runValidators: true },
    );
    if (saveResult.matchedCount !== 1) {
      throw new Error("Could not persist Dojah NIN details");
    }
    const persistedAccount = await Account.findById(account._id).select("+ninDetails");
    if (!persistedAccount?.ninDetails?.length) {
      throw new Error("Dojah NIN details were not persisted");
    }

    if (!namesMatch) {
      return res.status(422).json({
        success: false,
        message: account.fullName
          ? "NIN details were saved, but the name does not match. Use the reverify NIN endpoint after correcting your profile name."
          : "NIN details were saved. Add your full name to your profile, then use the reverify NIN endpoint.",
        data: { ninVerified: false, reverifyAttemptsRemaining: 2 },
      });
    }

    return res.status(200).json({
      success: true,
      message: "NIN verified successfully",
      data: { ninVerified: true, ninVerifiedAt: verificationTime },
    });
  } catch (error) {
    const upstreamStatus = error.response?.status;
    const invalidNin = [400, 404, 422].includes(upstreamStatus);
    const status = error.statusCode || (invalidNin ? 422 : error.response ? 502 : 500);
    if (AccountForCleanup && claimedAccountId) {
      await AccountForCleanup.updateOne(
        { _id: claimedAccountId, ninVerificationInProgress: true },
        { $set: { ninVerificationInProgress: false, ninVerificationStartedAt: null } },
      ).catch((cleanupError) => {
        console.error("Failed to clear NIN verification lock:", cleanupError.message);
      });
    }
    console.error("Dojah NIN verification failed", {
      message: error.message,
      status: upstreamStatus || error.statusCode || null,
      dojahMessage: getDojahErrorMessage(error.response?.data),
      dojahCode: error.response?.data?.code || error.code || null,
      requestId:
        error.response?.headers?.["x-request-id"] ||
        error.response?.headers?.["x-correlation-id"] ||
        null,
    });
    return res.status(status).json({
      success: false,
      message: status === 503
        ? error.message
        : invalidNin
          ? "We could not verify the supplied NIN. Check the number and try again."
          : "NIN verification is temporarily unavailable",
    });
  }
}

async function reverifyNin(req, res) {
  try {
    const Account = accountModelByRole[req.user.role];
    if (!Account) {
      return res.status(403).json({ success: false, message: "This account type cannot verify a NIN" });
    }

    const account = await Account.findOneAndUpdate(
      {
        _id: req.user.id,
        ninVerified: { $ne: true },
        ninReverificationLocked: { $ne: true },
        ninReverificationAttempts: { $lt: 2 },
        "ninDetails.0": { $exists: true },
      },
      { $inc: { ninReverificationAttempts: 1 } },
      { new: true },
    ).select(
      "+ninDetails +ninReverificationAttempts +ninReverificationLocked",
    );
    if (!account) {
      const existing = await Account.findById(req.user.id).select(
        "+ninDetails +ninReverificationAttempts +ninReverificationLocked",
      );
      if (!existing) {
        return res.status(404).json({ success: false, message: "Account not found" });
      }
      if (existing.ninVerified) {
        return res.status(200).json({
          success: true,
          message: "NIN is already verified",
          data: { ninVerified: true, ninVerifiedAt: existing.ninVerifiedAt },
        });
      }
      if (!existing.ninDetails?.length) {
        return res.status(409).json({ success: false, message: "Verify your NIN first" });
      }
      return res.status(423).json({
        success: false,
        message: "NIN reverification limit reached. Please contact customer support.",
      });
    }
    if (account.ninVerified) {
      return res.status(200).json({
        success: true,
        message: "NIN is already verified",
        data: { ninVerified: true, ninVerifiedAt: verificationTime },
      });
    }
    if (account.ninReverificationLocked || account.ninReverificationAttempts >= 2) {
      return res.status(423).json({
        success: false,
        message: "NIN reverification limit reached. Please contact customer support.",
      });
    }
    const details = account.ninDetails?.[account.ninDetails.length - 1];
    if (!details) {
      return res.status(409).json({ success: false, message: "Verify your NIN first" });
    }

    const namesMatch = ninNameMatches(account.fullName, details);
    if (namesMatch) {
      account.ninVerified = true;
      account.ninVerifiedAt = new Date();
      account.ninReverificationLocked = false;
      await account.save();
      return res.status(200).json({
        success: true,
        message: "NIN verified successfully",
        data: { ninVerified: true, ninVerifiedAt: account.ninVerifiedAt },
      });
    }

    if (account.ninReverificationAttempts >= 2) {
      account.ninReverificationLocked = true;
      await account.save();
      return res.status(423).json({
        success: false,
        message: "NIN details still do not match. Please contact customer support.",
        data: { ninVerified: false, reverifyAttemptsRemaining: 0 },
      });
    }

    return res.status(422).json({
      success: false,
      message: "NIN details do not match your profile. You have one reverify attempt remaining.",
      data: { ninVerified: false, reverifyAttemptsRemaining: 1 },
    });
  } catch (error) {
    console.error("NIN reverification failed:", error.message);
    return res.status(500).json({ success: false, message: "NIN reverification failed" });
  }
}

module.exports = { verifyNin, reverifyNin };
