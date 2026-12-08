const mongoose = require('mongoose');

const whatsappMensajeSchema = new mongoose.Schema({
    telefono: { type: String, required: true, match: /^(?:\d{10,15}|lid_[A-Za-z0-9._:-]+)$/, index: true },
    jid: { type: String, required: true },
    rawKey: { type: mongoose.Schema.Types.Mixed, default: null },
    rawMediaMessage: { type: mongoose.Schema.Types.Mixed, default: null },
    nombreContacto: { type: String, trim: true, default: '' },
    direccion: { type: String, enum: ['entrante', 'saliente'], required: true },
    origen: { type: String, enum: ['app', 'celular'], default: 'app' },
    texto: { type: String, required: true },
    messageId: { type: String, default: '' },
    fecha: { type: Date, default: Date.now, index: true },
    estadoEnvio: { type: String, default: 'recibido' },
    leido: { type: Boolean, default: false },
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsappMedia', default: null },
    mediaTipo: { type: String, enum: ['imagen', 'documento', 'audio', 'video', 'sticker'], default: null },
    mediaNombre: { type: String, trim: true, default: '' },
    mimetype: { type: String, trim: true, default: '' },
    citado: {
        messageId: { type: String, default: '' },
        remitente: { type: String, default: '' },
        texto: { type: String, default: '' }
    },
    reacciones: [{ emoji: { type: String }, de: { type: String } }],
    eliminado: { type: Boolean, default: false },
    eliminadoTexto: { type: String, default: '' },
    editado: { type: Boolean, default: false },
    destacado: { type: Boolean, default: false },
    ack: { type: Number, default: 1 },
    polizaId: { type: mongoose.Schema.Types.ObjectId, ref: 'Poliza', default: null }
}, { timestamps: true });

module.exports = mongoose.model('WhatsappMensaje', whatsappMensajeSchema);
