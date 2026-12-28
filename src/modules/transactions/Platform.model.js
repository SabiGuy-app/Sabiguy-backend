const mongoose = require("mongoose");

const platformSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      default: "SabiGuy",
    },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.Platform || mongoose.model("Platform", platformSchema);
