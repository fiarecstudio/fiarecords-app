const mongoose = require('mongoose');

const whatsappContactoSchema = new mongoose.Schema({
    telefono: {
        type: String,
        required: true,
        match: /^(?:\d{10,15}|lid_[A-Za-z0-9._:-]+)$/,
        unique: true,
        index: true
    },
    jid: { type: String, required: true, trim: true },
    nombreWhatsapp: { type: String, trim: true, default: '' },
    pushName: { type: String, trim: true, default: '' },
    fotoUrl: { type: String, trim: true, default: '' },
    fotoActualizadaEn: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('WhatsappContacto', whatsappContactoSchema);
