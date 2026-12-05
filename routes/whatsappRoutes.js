const express = require('express');
const mongoose = require('mongoose');
const WhatsappMensaje = require('../models/WhatsappMensaje');
const whatsappService = require('../services/whatsappService');

const router = express.Router();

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

router.get('/conversaciones', async (req, res, next) => {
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
