const express = require('express');
const router = express.Router();
const multer = require('multer');
const {
  providerOnboardingAuth,
} = require('../../../middleware/providerOnboardingAuth');
const { uploadFile } = require('./files.controller');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const handleUpload = (req, res, next) => {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        success: false,
        message:
          error.code === 'LIMIT_FILE_SIZE'
            ? 'Uploaded file must be 25 MiB or smaller'
            : error.message,
      });
    }
    return next(error);
  });
};

/**
 * @swagger
 * tags:
 *   name: Files
 *   description: File upload endpoints
 */

/**
 * @swagger
 * /api/v1/file/{email}/{category}:
 *   post:
 *     summary: Upload a file for a user
 *     description: Requires the account's bearer token. Provider onboarding tokens may upload only onboarding file categories to their own provider email.
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *         description: Email for the authenticated account
 *         example: user@example.com
 *       - in: path
 *         name: category
 *         required: true
 *         schema:
 *           type: string
 *         enum: [profile_pictures, work_visuals, identity_docs, certificates, facial_captures, automobiles, other_files]
 *         description: Onboarding tokens may upload these onboarding categories (others will be stored as other_files).
 *         example: profile_pictures
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       201:
 *         description: File uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 file:
 *                   $ref: '#/components/schemas/File'
 *       400:
 *         description: Missing email or file
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: No file uploaded
 *       401:
 *         description: Authentication token missing or invalid
 *       403:
 *         description: Token cannot upload this category or email does not match the authenticated account
 *       404:
 *         description: User not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: User not found
 *       413:
 *         description: Uploaded file exceeds the 25 MiB per-file limit
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Upload failed
 */
router.post(
  '/:email/:category',
  providerOnboardingAuth,
  handleUpload,
  uploadFile,
);

module.exports = router;
