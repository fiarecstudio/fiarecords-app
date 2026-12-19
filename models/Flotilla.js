const mongoose = require('mongoose');

const flotillaSchema = new mongoose.Schema({
    empresaId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Empresa',
        required: true,
        index: true
    },
    clienteId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Cliente',
        required: true,
        index: true
    },
    nombre: {
        type: String,
        required: true,
        trim: true,
        maxlength: 120
    },
    descripcion: {
        type: String,
        trim: true,
        default: '',
        maxlength: 500
    },
    driveFolderId: {
        type: String,
        trim: true,
        default: null
    },
    deletedAt: {
        type: Date,
        default: null
    }
}, { timestamps: true });

module.exports = mongoose.model('Flotilla', flotillaSchema);
