const mongoose = require('mongoose');

const whatsappAuthSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    data: { type: String, required: true }
}, {
    timestamps: true,
    versionKey: false
});

module.exports = mongoose.model('WhatsappAuth', whatsappAuthSchema);
