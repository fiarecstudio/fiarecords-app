const mongoose = require('mongoose');

const whatsappMediaSchema = new mongoose.Schema({
    fileName: { type: String, required: true, trim: true, maxlength: 255 },
    mimetype: { type: String, required: true, trim: true, maxlength: 150 },
    size: { type: Number, required: true, min: 0, max: 10 * 1024 * 1024 },
    data: {
        type: Buffer,
        required: true,
        validate: {
            validator: value => Buffer.isBuffer(value) && value.length <= 10 * 1024 * 1024,
            message: 'El archivo no puede superar 10 MB.'
        }
    },
    createdAt: { type: Date, default: Date.now }
});

whatsappMediaSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = mongoose.model('WhatsappMedia', whatsappMediaSchema);
