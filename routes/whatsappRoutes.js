const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Poliza = require('../models/Poliza');
const Cliente = require('../models/Cliente');
const WhatsappMensaje = require('../models/WhatsappMensaje');
const whatsappService = require('../services/whatsappService');
const { applyTenantFilter } = require('../middleware/tenantFilter');

const router = express.Router();
const uploadArchivoWhatsApp = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
});

function variantesTelefono(telefono) {
    return [telefono, `52${telefono}`, `521${telefono}`];
}

function normalizarTelefonoConsulta(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (/^521\d{10}$/.test(digits)) return digits.slice(3);
    if (/^52\d{10}$/.test(digits)) return digits.slice(2);
    return /^\d{10}$/.test(digits) ? digits : '';
}

function cargarArchivoWhatsApp(req, res, next) {
    uploadArchivoWhatsApp.single('archivo')(req, res, error => {
        if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ success: false, error: 'El archivo no puede superar 10 MB.' });
        }
        if (error) return next(error);
        next();
    });
}

router.get('/estado', (req, res) => {
    res.json({ success: true, ...whatsappService.obtenerEstado() });
});

router.post('/reconectar', async (req, res, next) => {
    try {
        const estado = await whatsappService.reconectarWhatsApp(req.body?.regenerar === true);
        res.json({ success: true, ...estado });
    } catch (error) {
        next(error);
    }
});

router.post('/desvincular', async (req, res, next) => {
    try {
        await whatsappService.desvincularWhatsApp();
        res.json({ success: true, status: 'connecting', connected: false });
    } catch (error) {
        next(error);
    }
});

router.get('/conversaciones', applyTenantFilter, async (req, res, next) => {
    try {
        const conversaciones = await WhatsappMensaje.aggregate([
            { $sort: { createdAt: -1 } },
            {
                $group: {
                    _id: '$telefono',
                    ultimoMensaje: { $first: '$$ROOT' },
                    noLeidos: {
                        $sum: {
                            $cond: [
                                { $and: [{ $eq: ['$direccion', 'entrante'] }, { $eq: ['$leido', false] }] },
                                1,
                                0
                            ]
                        }
                    }
                }
            },
            {
                $project: {
                    _id: 0,
                    telefono: '$_id',
                    jid: '$ultimoMensaje.jid',
                    nombreContacto: '$ultimoMensaje.nombreContacto',
                    ultimoMensaje: '$ultimoMensaje.texto',
                    direccion: '$ultimoMensaje.direccion',
                    fecha: '$ultimoMensaje.createdAt',
                    noLeidos: 1
                }
            },
            { $sort: { fecha: -1 } },
            { $limit: 300 }
        ]);

        const telefonos = conversaciones
            .map(conversacion => normalizarTelefonoConsulta(conversacion.telefono))
            .filter(Boolean);
        if (telefonos.length) {
            const telefonosSet = [...new Set(telefonos)];
            const variantes = [...new Set(telefonosSet.flatMap(variantesTelefono))];
            const filtroTenant = req.tenantFilter || {};
            const polizas = await Poliza.collection.find({
                ...filtroTenant,
                deletedAt: null,
                $or: [
                    { clienteTelefono: { $in: variantes } },
                    { telefono: { $in: variantes } }
                ]
            }).project({
                cliente: 1,
                clienteTelefono: 1,
                telefono: 1,
                clienteId: 1,
                updatedAt: 1
            }).sort({ updatedAt: -1 }).toArray();
            const clienteIds = [...new Set(polizas
                .map(poliza => poliza.clienteId)
                .filter(Boolean)
                .map(id => String(id)))];
            const filtroClientes = {
                ...filtroTenant,
                deletedAt: null,
                $or: [
                    { telefono: { $in: variantes } },
                    { _id: { $in: clienteIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id)) } }
                ]
            };
            const clientes = await Cliente.find(filtroClientes).select('nombre telefono').lean();
            const nombresPorClienteId = new Map(
                clientes.map(cliente => [String(cliente._id), cliente.nombre])
            );
            const nombresPorTelefono = new Map();
            for (const cliente of clientes) {
                const telefono = normalizarTelefonoConsulta(cliente.telefono);
                if (telefono && cliente.nombre) nombresPorTelefono.set(telefono, cliente.nombre);
            }
            for (const poliza of polizas) {
                const telefono = normalizarTelefonoConsulta(poliza.clienteTelefono || poliza.telefono);
                const nombre = nombresPorClienteId.get(String(poliza.clienteId || '')) || poliza.cliente;
                if (telefono && nombre && !nombresPorTelefono.has(telefono)) {
                    nombresPorTelefono.set(telefono, nombre);
                }
            }
            for (const conversacion of conversaciones) {
                const telefono = normalizarTelefonoConsulta(conversacion.telefono);
                conversacion.nombreContacto = nombresPorTelefono.get(telefono)
                    || conversacion.nombreContacto
                    || telefono;
            }
        }
        res.json({ success: true, conversaciones });
    } catch (error) {
        next(error);
    }
});

router.get('/mensajes/:telefono', async (req, res, next) => {
    try {
        const telefono = whatsappService.normalizarTelefono(req.params.telefono);
        await WhatsappMensaje.updateMany(
            { telefono, direccion: 'entrante', leido: false },
            { $set: { leido: true } }
        );
        const mensajes = await WhatsappMensaje.find({ telefono }).sort({ createdAt: 1 }).lean();
        res.json({ success: true, mensajes });
    } catch (error) {
        if (/teléfono/.test(error.message)) {
            return res.status(400).json({ success: false, error: error.message });
        }
        next(error);
    }
});

router.post('/enviar', async (req, res) => {
    try {
        const { telefono, texto, nombreContacto, polizaId } = req.body || {};
        if (polizaId && !mongoose.Types.ObjectId.isValid(polizaId)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }
        const mensaje = await whatsappService.enviarMensaje({ telefono, texto, nombreContacto, polizaId });
        res.status(201).json({ success: true, mensaje });
    } catch (error) {
        const status = /WhatsApp no está conectado|teléfono|mensaje|registrado en WhatsApp/i.test(error.message) ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/enviar-archivo', cargarArchivoWhatsApp, async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: 'Selecciona un archivo para enviar.' });
        }
        const mimetype = String(req.file.mimetype || '').toLowerCase();
        if (!mimetype.startsWith('image/') && mimetype !== 'application/pdf') {
            return res.status(400).json({ success: false, error: 'Solo se permiten imágenes o documentos PDF.' });
        }
        const mensaje = await whatsappService.enviarArchivo({
            telefono: req.body?.telefono,
            buffer: req.file.buffer,
            mimetype,
            fileName: req.file.originalname,
            caption: req.body?.caption,
            nombreContacto: req.body?.nombreContacto
        });
        res.status(201).json({ success: true, mensaje });
    } catch (error) {
        const status = /WhatsApp no está conectado|teléfono|registrado en WhatsApp|archivo adjunto|permiten imágenes/i.test(error.message)
            ? 400
            : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/enviar-lote', async (req, res) => {
    try {
        const destinatarios = req.body?.listaDestinatarios;
        if (!Array.isArray(destinatarios) || destinatarios.length < 1 || destinatarios.length > 100) {
            return res.status(400).json({
                success: false,
                error: 'La lista debe incluir entre 1 y 100 destinatarios.'
            });
        }
        const resultados = await whatsappService.enviarLoteRecordatorios(destinatarios);
        res.json({ success: true, resultados });
    } catch (error) {
        const status = /lote|lista|WhatsApp no está conectado/i.test(error.message) ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

module.exports = router;
