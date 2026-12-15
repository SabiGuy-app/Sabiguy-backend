const express = require("express");
const authMiddleware = require("../../../middleware/authMiddleware");
const {
  createCategory,
  getCategories,
  updateCategory,
  deleteCategory,
} = require("./category.controller");

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Categories
 *   description: Service categories and their services
 */

/**
 * @swagger
 * /api/v1/categories:
 *   post:
 *     summary: Create or seed service categories
 *     description: Admin only. Send no body to seed all categories from the shared constants, or send a categories array to create or update categories.
 *     tags: [Categories]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [categories]
 *             properties:
 *               categories:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [name, slug, services]
 *                   properties:
 *                     name: { type: string, example: Beauty & Personal Care }
 *                     slug: { type: string, example: beauty-personal-care }
 *                     services:
 *                       type: array
 *                       items:
 *                         type: object
 *                         required: [id, name]
 *                         properties:
 *                           id: { type: string, example: barbing }
 *                           name: { type: string, example: Barbing }
 *                           subServices:
 *                             type: array
 *                             items:
 *                               type: object
 *                               required: [id, name]
 *                               properties:
 *                                 id: { type: string, example: shaving }
 *                                 name: { type: string, example: Shaving }
 *             example:
 *               categories:
 *                 - name: Beauty & Personal Care
 *                   slug: beauty-personal-care
 *                   services:
 *                     - id: barbing
 *                       name: Barbing
 *                       subServices:
 *                         - id: shaving
 *                           name: Shaving
 *                         - id: fading
 *                           name: Fading
 *     responses:
 *       200: { description: Shared constants seeded }
 *       201: { description: Category created or updated }
 *       400: { description: Invalid payload }
 *       409: { description: Duplicate category }
 */
const adminOnly = (req, res, next) => {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ success: false, message: "Admin access only" });
  }
  return next();
};

router.post("/", authMiddleware, adminOnly, createCategory);

/**
 * @swagger
 * /api/v1/categories:
 *   get:
 *     summary: Get all service categories
 *     description: Returns each category with its services and any nested subServices.
 *     tags: [Categories]
 *     responses:
 *       200:
 *         description: List of categories and services
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 count: { type: integer, example: 1 }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       _id: { type: string, example: 6ae1cfe88a154105c2875976 }
 *                       name: { type: string, example: Beauty & Personal Care }
 *                       slug: { type: string, example: beauty-personal-care }
 *                       services:
 *                         type: array
 *                         items:
 *                           type: object
 *                           properties:
 *                             _id: { type: string, example: 6ae1cfe88a154105c2875977 }
 *                             id: { type: string, example: barbing }
 *                             name: { type: string, example: Barbing }
 *                             subServices:
 *                               type: array
 *                               items:
 *                                 type: object
 *                                 properties:
 *                                   _id: { type: string, example: 6ae1cfe88a154105c2875978 }
 *                                   id: { type: string, example: shaving }
 *                                   name: { type: string, example: Shaving }
 *             example:
 *               success: true
 *               count: 1
 *               data:
 *                 - _id: 6ae1cfe88a154105c2875976
 *                   name: Beauty & Personal Care
 *                   slug: beauty-personal-care
 *                   services:
 *                     - _id: 6ae1cfe88a154105c2875977
 *                       id: barbing
 *                       name: Barbing
 *                       subServices:
 *                         - _id: 6ae1cfe88a154105c2875978
 *                           id: shaving
 *                           name: Shaving
 *                         - _id: 6ae1cfe88a154105c2875979
 *                           id: fading
 *                           name: Fading
 */
/**
 * @swagger
 * /api/v1/categories/{id}:
 *   patch:
 *     summary: Update a category by MongoDB ID (admin only)
 *     tags: [Categories]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               slug: { type: string }
 *               services:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [id, name]
 *                   properties:
 *                     id: { type: string }
 *                     name: { type: string }
 *                     subServices:
 *                       type: array
 *                       items:
 *                         type: object
 *                         required: [id, name]
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *     responses:
 *       200: { description: Category updated }
 *       404: { description: Category not found }
 *       403: { description: Admin access only }
 */
router.patch("/:id", authMiddleware, adminOnly, updateCategory);

/**
 * @swagger
 * /api/v1/categories/{id}:
 *   delete:
 *     summary: Delete a category by MongoDB ID (admin only)
 *     tags: [Categories]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Category deleted }
 *       404: { description: Category not found }
 *       403: { description: Admin access only }
 */
router.delete("/:id", authMiddleware, adminOnly, deleteCategory);

router.get("/", getCategories);

module.exports = router;
