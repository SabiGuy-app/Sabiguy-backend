const DeletedAccount = require("./deletedAccount.model");

const archiveDeletedAccount = async ({ user, userType, deletedBy = null, mode }) => {
  const snapshot = user.toObject ? user.toObject() : user;

  return DeletedAccount.create({
    originalId: user._id,
    userType,
    email: snapshot.email || user.email || null,
    fullName: snapshot.fullName || user.fullName || snapshot.BusinessName || null,
    phoneNumber: snapshot.phoneNumber || user.phoneNumber || null,
    data: snapshot,
    deletedBy,
    mode,
    deletedAt: new Date(),
  });
};

module.exports = { archiveDeletedAccount };
