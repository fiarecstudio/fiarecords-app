const mongoose = require('mongoose');

const whatsappMensajeSchema = new mongoose.Schema({
    telefono: { type: String, required: true, match: /^\d{10}$/, index: true },
    jid: { type: String, required: true },
    nombreContacto: { type: String, trim: true, default: '' },
    direccion: { type: String, enum: ['entrante', 'saliente'], required: true },
    texto: { type: String, required: true },
    messageId: { type: String, default: '' },
    estadoEnvio: { type: String, default: 'recibido' },
    leido: { type: Boolean, default: false },
    polizaId: { type: mongoose.Schema.Types.ObjectId, ref: 'Poliza', default: null }
}, { timestamps: true });

module.exports = mongoose.model('WhatsappMensaje', whatsappMensajeSchema);
