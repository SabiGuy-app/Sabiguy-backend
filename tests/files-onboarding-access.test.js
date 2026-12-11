const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");

const cloudinary = require("../src/cloudinary");
const filesRepository = require("../src/modules/files/files.repository");
const filesService = require("../src/modules/files/files.service");

test("file uploads are resolved by authenticated role and account ID", async () => {
  const originals = {
    findBusinessByEmail: filesRepository.findBusinessByEmail,
    findProviderByEmail: filesRepository.findProviderByEmail,
    createFile: filesRepository.createFile,
    pushFileToProvider: filesRepository.pushFileToProvider,
    cloudinaryUpload: cloudinary.uploader.upload,
    unlinkSync: fs.unlinkSync,
  };
  let uploadedFolder;

  filesRepository.findBusinessByEmail = async () => {
    assert.fail("provider upload must not resolve a same-email business first");
  };
  filesRepository.findProviderByEmail = async () => ({ _id: "provider-id" });
  filesRepository.createFile = async (payload) => ({
    _id: "file-id",
    ...payload,
  });
  filesRepository.pushFileToProvider = async () => {};
  cloudinary.uploader.upload = async (filePath, options) => {
    uploadedFolder = options.folder;
    return { secure_url: "https://cdn.example/identity.png", resource_type: "image" };
  };
  fs.unlinkSync = () => {};

  try {
    const savedFile = await filesService.uploadFile({
      email: "provider@example.com",
      rawCategory: "identity_docs",
      file: { path: "temporary-upload", originalname: "identity.png" },
      userId: "provider-id",
      userRole: "provider",
    });

    assert.equal(uploadedFolder, "SabiGuy/provider/identity_docs");
    assert.equal(savedFile.provider, "provider-id");
  } finally {
    filesRepository.findBusinessByEmail = originals.findBusinessByEmail;
    filesRepository.findProviderByEmail = originals.findProviderByEmail;
    filesRepository.createFile = originals.createFile;
    filesRepository.pushFileToProvider = originals.pushFileToProvider;
    cloudinary.uploader.upload = originals.cloudinaryUpload;
    fs.unlinkSync = originals.unlinkSync;
  }
});

test("file uploads reject an email that resolves to a different authenticated account", async () => {
  const originalFindProviderByEmail = filesRepository.findProviderByEmail;
  filesRepository.findProviderByEmail = async () => ({ _id: "another-provider-id" });

  try {
    await assert.rejects(
      filesService.uploadFile({
        email: "provider@example.com",
        rawCategory: "identity_docs",
        file: { path: "temporary-upload", originalname: "identity.png" },
        userId: "provider-id",
        userRole: "provider",
      }),
      (error) =>
        error instanceof filesService.ForbiddenError &&
        /Email does not match/.test(error.message),
    );
  } finally {
    filesRepository.findProviderByEmail = originalFindProviderByEmail;
  }
});
