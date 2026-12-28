const mongoose = require('mongoose');

const adminEmailLogSchema = new mongoose.Schema(
  {
    recipientEmail: { type: String, required: true, lowercase: true, trim: true, index: true },
    template: { type: String, required: true, index: true },
    subject: { type: String, required: true },
    senderName: { type: String, required: true },
    firstName: { type: String, default: 'there' },
    body: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending', index: true },
    messageId: { type: String, default: null },
    error: { type: String, default: null },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  },
  { timestamps: true },
);

adminEmailLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AdminEmailLog', adminEmailLogSchema);
