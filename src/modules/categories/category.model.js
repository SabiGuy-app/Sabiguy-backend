const mongoose = require("mongoose");

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, unique: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    services: [{
      id: { type: String, required: true, trim: true },
      name: { type: String, required: true, trim: true },
      subServices: [{
        id: { type: String, required: true, trim: true },
        name: { type: String, required: true, trim: true },
      }],
    }],
  },
  { timestamps: true }
);

module.exports = mongoose.model("Category", categorySchema);
