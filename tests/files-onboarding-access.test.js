const test = require("node:test");
const assert = require("node:assert/strict");

const cloudinary = require("../src/cloudinary");
const filesRepository = require("../src/modules/files/files.repository");
const filesService = require("../src/modules/files/files.service");

test("file uploads are resolved by authenticated role and account ID", async () => {
  const originals = {
    findBusinessByEmail: filesRepository.findBusinessByEmail,
    findProviderByEmail: filesRepository.findProviderByEmail,
    createFile: filesRepository.createFile,
    pushFileToProvider: filesRepository.pushFileToProvider,
    cloudinaryUploadStream: cloudinary.uploader.upload_stream,
  };
  let uploadedFolder;
  let uploadedBuffer;

  filesRepository.findBusinessByEmail = async () => {
    assert.fail("provider upload must not resolve a same-email business first");
  };
  filesRepository.findProviderByEmail = async () => ({ _id: "provider-id" });
  filesRepository.createFile = async (payload) => ({
    _id: "file-id",
    ...payload,
  });
  filesRepository.pushFileToProvider = async () => {};
  cloudinary.uploader.upload_stream = (options, callback) => ({
    end(buffer) {
      uploadedFolder = options.folder;
      uploadedBuffer = buffer;
      callback(null, {
        secure_url: "https://cdn.example/identity.png",
        resource_type: "image",
      });
    },
  });

  try {
    const savedFile = await filesService.uploadFile({
      email: "provider@example.com",
      rawCategory: "identity_docs",
      file: {
        buffer: Buffer.from("image-data"),
        originalname: "identity.png",
      },
      userId: "provider-id",
      userRole: "provider",
    });

    assert.equal(uploadedFolder, "SabiGuy/provider/identity_docs");
    assert.deepEqual(uploadedBuffer, Buffer.from("image-data"));
    assert.equal(savedFile.provider, "provider-id");
  } finally {
    filesRepository.findBusinessByEmail = originals.findBusinessByEmail;
    filesRepository.findProviderByEmail = originals.findProviderByEmail;
    filesRepository.createFile = originals.createFile;
    filesRepository.pushFileToProvider = originals.pushFileToProvider;
    cloudinary.uploader.upload_stream = originals.cloudinaryUploadStream;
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
        file: {
          buffer: Buffer.from("image-data"),
          originalname: "identity.png",
        },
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
