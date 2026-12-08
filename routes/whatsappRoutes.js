const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Cliente = require('../models/Cliente');
const Poliza = require('../models/Poliza');
const WhatsappContacto = require('../models/WhatsappContacto');
const WhatsappMedia = require('../models/WhatsappMedia');
const WhatsappMensaje = require('../models/WhatsappMensaje');
const whatsappService = require('../services/whatsappService');
const { applyTenantFilter } = require('../middleware/tenantFilter');

const router = express.Router();
const uploadArchivoWhatsApp = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
});

function variantesTelefono(telefono) {
    if (!/^\d{10}$/.test(telefono)) return [telefono];
    return [telefono, `52${telefono}`, `521${telefono}`];
}

function normalizarTelefonoConsulta(value) {
    const raw = String(value || '').trim();
    if (/^lid_[A-Za-z0-9._:-]+$/.test(raw)) return raw;
    const digits = raw.replace(/\D/g, '');
    if (/^521\d{10}$/.test(digits)) return digits.slice(3);
    if (/^52\d{10}$/.test(digits)) return digits.slice(2);
    return /^\d{10,15}$/.test(digits) ? digits : '';
}

function decodificarNombreWA(nombre) {
    const texto = String(nombre || '').trim();
    if (!/^(?:[0-9A-Fa-f]{2}\s+)+[0-9A-Fa-f]{2}$/.test(texto)) return texto;
    return Buffer.from(texto.replace(/\s+/g, ''), 'hex').toString('utf8');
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

async function iniciarWhatsAppYEsperarQr(regenerar) {
    let inicioError = null;
    let respuestaEnviada = false;
    const inicio = whatsappService.reconectarWhatsApp(regenerar);
    inicio.catch(error => {
        inicioError = error;
        if (respuestaEnviada) {
            console.error('[WhatsApp] No se pudo iniciar la conexión:', error.message);
        }
    });

    const limite = Date.now() + 3000;
    let estadoActual = whatsappService.obtenerEstado();
    while (!estadoActual.qr && !estadoActual.conectado && Date.now() < limite) {
        if (inicioError) throw inicioError;
        await new Promise(resolve => setTimeout(resolve, 100));
        estadoActual = whatsappService.obtenerEstado();
    }
    if (inicioError) throw inicioError;
    respuestaEnviada = true;
    return estadoActual;
}

router.get('/estado', (req, res) => {
    const estado = whatsappService.obtenerEstado();
    res.json({
        success: true,
        ...estado,
        estado: estado.estado,
        qr: estado.qr,
        conectado: estado.conectado
    });
});

router.get('/foto/:telefono', async (req, res, next) => {
    try {
        const fotoUrl = await whatsappService.obtenerFotoPerfil(req.params.telefono);
        if (!fotoUrl) return res.status(404).json({ ok: false });
        return res.json({ ok: true, fotoUrl });
    } catch (error) {
        if (/teléfono/.test(error.message)) {
            return res.status(400).json({ ok: false, error: error.message });
        }
        return next(error);
    }
});

router.post('/conectar', async (req, res, next) => {
    try {
        const estado = await iniciarWhatsAppYEsperarQr(false);
        res.json({
            success: true,
            ok: true,
            estado: estado.estado,
            qr: estado.qr,
            conectado: estado.conectado,
            status: estado.status,
            connected: estado.connected
        });
    } catch (error) {
        next(error);
    }
});

router.post('/regenerar-qr', async (req, res, next) => {
    try {
        const estado = await iniciarWhatsAppYEsperarQr(true);
        res.json({
            success: true,
            ok: true,
            estado: estado.estado,
            qr: estado.qr,
            conectado: estado.conectado,
            status: estado.status,
            connected: estado.connected
        });
    } catch (error) {
        next(error);
    }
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
            { $sort: { fecha: -1 } },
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
                    ultimoMensaje: {
                        $cond: [
                            '$ultimoMensaje.eliminado',
                            '$ultimoMensaje.eliminadoTexto',
                            '$ultimoMensaje.texto'
                        ]
                    },
                    direccion: '$ultimoMensaje.direccion',
                    fecha: '$ultimoMensaje.fecha',
                    noLeidos: 1
                }
            },
            { $sort: { fecha: -1 } },
            { $limit: 300 }
        ]);

        const telefonosConversacion = conversaciones
            .map(conversacion => normalizarTelefonoConsulta(conversacion.telefono))
            .filter(telefono => telefono && !telefono.startsWith('lid_'));
        const telefonosSet = [...new Set(telefonosConversacion.map(telefono => telefono.slice(-10)))];
        const contactosPorTelefono = new Map();
        const nombresPorTelefono = new Map();
        const contactos = conversaciones.map(conversacion => normalizarTelefonoConsulta(conversacion.telefono)).filter(Boolean);
        const variantes = [...new Set(telefonosSet.flatMap(variantesTelefono))];
        if (contactos.length) {
            const filtroTenant = req.tenantFilter || {};
            const contactosWhatsapp = await WhatsappContacto.find({ telefono: { $in: contactos } })
                .select('telefono jid nombreWhatsapp pushName fotoUrl')
                .lean();
            for (const contacto of contactosWhatsapp) {
                contactosPorTelefono.set(contacto.telefono, contacto);
            }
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
                updatedAt: 1
            }).sort({ updatedAt: -1 }).toArray();
            for (const poliza of polizas) {
                const telefonoNormalizado = normalizarTelefonoConsulta(poliza.clienteTelefono || poliza.telefono);
                const telefono = telefonoNormalizado && !telefonoNormalizado.startsWith('lid_')
                    ? telefonoNormalizado.slice(-10)
                    : '';
                const nombre = decodificarNombreWA(poliza.cliente);
                if (telefono && nombre && !nombresPorTelefono.has(telefono)) {
                    nombresPorTelefono.set(telefono, nombre);
                }
            }
            for (const conversacion of conversaciones) {
                const telefono = normalizarTelefonoConsulta(conversacion.telefono);
                const contacto = contactosPorTelefono.get(telefono);
                const telefonoContrato = telefono && !telefono.startsWith('lid_') ? telefono.slice(-10) : '';
                conversacion.nombreContacto = decodificarNombreWA(conversacion.nombreContacto);
                conversacion.nombreWhatsapp = decodificarNombreWA(contacto?.nombreWhatsapp);
                conversacion.pushName = decodificarNombreWA(contacto?.pushName);
                conversacion.fotoUrl = contacto?.fotoUrl || '';
                conversacion.nombreMostrar = [
                    conversacion.nombreWhatsapp,
                    conversacion.pushName,
                    nombresPorTelefono.get(telefonoContrato),
                    conversacion.nombreContacto,
                    telefono
                ].map(decodificarNombreWA).find(Boolean) || '';
            }
        }
        for (const conversacion of conversaciones) {
            if (!conversacion.nombreMostrar) {
                const contacto = contactosPorTelefono.get(conversacion.telefono);
                conversacion.nombreContacto = decodificarNombreWA(conversacion.nombreContacto);
                conversacion.nombreWhatsapp = decodificarNombreWA(contacto?.nombreWhatsapp);
                conversacion.pushName = decodificarNombreWA(contacto?.pushName);
                conversacion.nombreMostrar = conversacion.nombreWhatsapp
                    || conversacion.pushName
                    || conversacion.nombreContacto
                    || conversacion.telefono;
                conversacion.fotoUrl = contacto?.fotoUrl || '';
            }
        }
        res.json({ success: true, conversaciones });
    } catch (error) {
        next(error);
    }
});

router.get('/contacto-info/:telefono', applyTenantFilter, async (req, res, next) => {
    try {
        const telefono = whatsappService.normalizarTelefono(req.params.telefono);
        const telefonoBase = normalizarTelefonoConsulta(telefono);
        const telefono10 = telefonoBase && !telefonoBase.startsWith('lid_')
            ? telefonoBase.slice(-10)
            : '';
        const variantes = telefono10 ? variantesTelefono(telefono10) : [telefono];
        const filtroTenant = req.tenantFilter || {};
        const [contacto, clientePorTelefono, mensajes] = await Promise.all([
            WhatsappContacto.findOne({ telefono: { $in: [telefono, ...variantes] } })
                .select('telefono nombreWhatsapp pushName fotoUrl')
                .lean(),
            telefono10
                ? Cliente.findOne({ ...filtroTenant, deletedAt: null, telefono: { $in: variantes } })
                    .select('_id nombre telefono email')
                    .lean()
                : null,
            WhatsappMensaje.find({ telefono })
                .select('_id messageId texto fecha direccion mediaId mediaTipo mediaNombre mimetype destacado eliminado')
                .sort({ fecha: -1 })
                .lean()
        ]);
        let cliente = clientePorTelefono;
        const polizaQuery = {
            ...filtroTenant,
            deletedAt: null,
            estado: 'activa',
            $or: [
                ...(telefono10 ? [
                    { clienteTelefono: { $in: variantes } },
                    { telefono: { $in: variantes } }
                ] : []),
                ...(cliente ? [{ clienteId: cliente._id }] : [])
            ]
        };
        const polizas = polizaQuery.$or.length
            ? await Poliza.find(polizaQuery)
                .select('_id clienteId cliente numeroPoliza aseguradora tipoSeguro estado fechas.vencimiento')
                .sort({ updatedAt: -1 })
                .limit(50)
                .lean()
            : [];
        if (!cliente) {
            const clientesPolizas = [...new Set(polizas.map(poliza => String(poliza.clienteId || '')).filter(Boolean))];
            if (clientesPolizas.length) {
                cliente = await Cliente.findOne({
                    ...filtroTenant,
                    deletedAt: null,
                    _id: { $in: clientesPolizas }
                }).select('_id nombre telefono email').lean();
            }
        }
        const contactoNombre = decodificarNombreWA(
            cliente?.nombre || contacto?.nombreWhatsapp || contacto?.pushName || polizas[0]?.cliente
        );
        const imagenes = mensajes.filter(mensaje =>
            !mensaje.eliminado && mensaje.mediaTipo === 'imagen' && mensaje.mediaId
        ).map(mensaje => ({
            _id: mensaje._id,
            mediaId: mensaje.mediaId,
            mediaNombre: mensaje.mediaNombre,
            mimetype: mensaje.mimetype,
            fecha: mensaje.fecha,
            remitente: mensaje.direccion === 'saliente' ? 'Tú' : contactoNombre || telefono
        }));
        const documentos = mensajes.filter(mensaje =>
            !mensaje.eliminado && mensaje.mediaTipo === 'documento' && mensaje.mediaId
        ).map(mensaje => ({
            _id: mensaje._id,
            mediaId: mensaje.mediaId,
            mediaNombre: mensaje.mediaNombre,
            mimetype: mensaje.mimetype,
            fecha: mensaje.fecha,
            remitente: mensaje.direccion === 'saliente' ? 'Tú' : contactoNombre || telefono
        }));
        const enlaces = [];
        const patronUrl = /https?:\/\/[^\s<>"']+/gi;
        for (const mensaje of mensajes) {
            if (mensaje.eliminado || !mensaje.texto) continue;
            const texto = String(mensaje.texto);
            for (const match of texto.matchAll(patronUrl)) {
                const url = match[0].replace(/[),.!?;:]+$/, '');
                if (!url) continue;
                enlaces.push({
                    url,
                    fragmento: texto.slice(Math.max(0, match.index - 55), match.index + url.length + 55),
                    messageId: mensaje.messageId || String(mensaje._id),
                    fecha: mensaje.fecha
                });
            }
        }
        const destacados = mensajes.filter(mensaje => mensaje.destacado).map(mensaje => ({
            _id: mensaje._id,
            messageId: mensaje.messageId,
            texto: mensaje.texto,
            fecha: mensaje.fecha,
            mediaTipo: mensaje.mediaTipo
        }));
        res.json({
            success: true,
            contacto: {
                clienteId: cliente?._id || null,
                nombre: contactoNombre || telefono,
                telefono: cliente?.telefono || telefono,
                fotoUrl: contacto?.fotoUrl || '',
                email: cliente?.email || ''
            },
            polizas,
            imagenes,
            documentos,
            enlaces,
            destacados
        });
    } catch (error) {
        if (/teléfono/.test(error.message)) {
            return res.status(400).json({ success: false, error: error.message });
        }
        next(error);
    }
});

router.patch('/destacar/:mensajeId', async (req, res, next) => {
    try {
        const mensajeId = String(req.params.mensajeId || '').trim();
        if (!mensajeId) {
            return res.status(400).json({ success: false, error: 'El identificador del mensaje es obligatorio.' });
        }
        const criterios = [{ messageId: mensajeId }];
        if (mongoose.Types.ObjectId.isValid(mensajeId)) {
            criterios.unshift({ _id: new mongoose.Types.ObjectId(mensajeId) });
        }
        const mensaje = await WhatsappMensaje.findOne({ $or: criterios });
        if (!mensaje) return res.status(404).json({ success: false, error: 'No se encontró el mensaje.' });
        mensaje.destacado = !mensaje.destacado;
        await mensaje.save();
        res.json({ success: true, mensaje: mensaje.toObject() });
    } catch (error) {
        next(error);
    }
});

router.get('/media/:mediaId', async (req, res, next) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.mediaId)) {
            return res.status(400).json({ success: false, error: 'El identificador del archivo no es válido.' });
        }
        const media = await WhatsappMedia.findById(req.params.mediaId)
            .select('fileName mimetype data');
        if (!media) return res.status(404).json({ success: false, error: 'No se encontró el archivo.' });
        let bin = null;
        if (Buffer.isBuffer(media.data)) {
            bin = media.data;
        } else if (media.data?.buffer) {
            bin = Buffer.from(media.data.buffer);
        } else if (media.data) {
            bin = Buffer.from(media.data);
        }
        const esAudio = String(media.mimetype || '').startsWith('audio/');
        const errorAudioAntiguo = 'Este audio anterior no se guardó correctamente; pide que te lo reenvíen.';
        if (!bin || bin.length === 0) {
            if (esAudio) return res.status(422).json({ error: errorAudioAntiguo });
            return res.status(404).json({ error: 'El archivo multimedia está vacío o no existe.' });
        }
        const header = bin.subarray(0, 4).toString('ascii');
        const firmaAudioValida = header === 'OggS'
            || bin.subarray(4, 8).toString('ascii') === 'ftyp'
            || header === 'ID3'
            || header === 'RIFF';
        if (esAudio && (bin.length <= 100 || !firmaAudioValida)) {
            return res.status(422).json({ error: errorAudioAntiguo });
        }
        const safeName = String(media.fileName || 'archivo')
            .replace(/[\r\n"]/g, '_')
            .slice(0, 255);
        const asciiName = safeName.replace(/[^\x20-\x7E]/g, '_');
        const encodedName = encodeURIComponent(safeName).replace(/['()*]/g, character =>
            `%${character.charCodeAt(0).toString(16).toUpperCase()}`
        );
        let mimetype = String(media.mimetype || 'application/octet-stream');
        if (bin.subarray(0, 4).toString('ascii') === 'OggS') {
            mimetype = 'audio/ogg; codecs=opus';
        } else if (bin.subarray(4, 8).toString('ascii') === 'ftyp') {
            mimetype = 'audio/mp4';
        } else if (bin.subarray(0, 3).toString('ascii') === 'ID3') {
            mimetype = 'audio/mpeg';
        }
        if (/\.pdf$/i.test(safeName) && !mimetype.toLowerCase().includes('pdf')) {
            mimetype = 'application/pdf';
        }
        const esPdf = mimetype.split(';')[0].trim().toLowerCase() === 'application/pdf'
            || /\.pdf$/i.test(safeName);
        const isPreviewable = mimetype.startsWith('image/')
            || mimetype.startsWith('audio/')
            || esPdf;
        const disposition = req.query.download === '1' || !isPreviewable ? 'attachment' : 'inline';
        res.setHeader('Content-Type', mimetype);
        res.setHeader('Content-Length', bin.length);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader(
            'Content-Disposition',
            `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.end(bin);
    } catch (error) {
        next(error);
    }
});

router.get('/mensajes/:telefono', async (req, res, next) => {
    try {
        const telefono = whatsappService.normalizarTelefono(req.params.telefono);
        const query = String(req.query.q || '').trim();
        if (!query) {
            await WhatsappMensaje.updateMany(
                { telefono, direccion: 'entrante', leido: false },
                { $set: { leido: true } }
            );
        }
        const filtro = { telefono };
        if (query) {
            const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filtro.texto = { $regex: escapedQuery, $options: 'i' };
        }
        const mensajes = await WhatsappMensaje.find(filtro)
            .select('-rawKey -rawMediaMessage')
            .sort({ fecha: 1 })
            .lean();
        if (!query && mensajes.length < 10) {
            whatsappService.solicitarHistorialPrevioChat(telefono).catch(error => {
                console.error('[WhatsApp] No se pudo cargar el historial previo del chat:', error.message);
            });
        }
        res.json({ success: true, mensajes });
    } catch (error) {
        if (/teléfono/.test(error.message)) {
            return res.status(400).json({ success: false, error: error.message });
        }
        next(error);
    }
});

router.get('/ultimo-enviado/:telefono', async (req, res, next) => {
    try {
        const telefono = whatsappService.normalizarTelefono(req.params.telefono);
        const mensaje = await WhatsappMensaje.findOne({
            telefono,
            direccion: 'saliente',
            estadoEnvio: 'enviado',
            fecha: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
        })
            .select('fecha')
            .sort({ fecha: -1 })
            .lean();
        res.json({ success: true, mensaje: mensaje ? { fecha: mensaje.fecha } : null });
    } catch (error) {
        if (/teléfono/.test(error.message)) {
            return res.status(400).json({ success: false, error: error.message });
        }
        next(error);
    }
});

router.post('/reaccionar', async (req, res) => {
    try {
        const mensaje = await whatsappService.reaccionarMensajeWA({
            mensajeId: req.body?.mensajeId,
            emoji: req.body?.emoji
        });
        res.json({ success: true, mensaje });
    } catch (error) {
        const status = /WhatsApp no está conectado|mensaje|reacción|conversación/i.test(error.message) ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/eliminar-mensaje', async (req, res) => {
    try {
        const mensaje = await whatsappService.eliminarMensajeWA({
            mensajeId: req.body?.mensajeId,
            paraTodos: req.body?.paraTodos === true
        });
        res.json({ success: true, mensaje });
    } catch (error) {
        const status = /WhatsApp no está conectado|mensaje|conversación/i.test(error.message) ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/descargar-media/:mensajeId', async (req, res) => {
    try {
        const mensaje = await whatsappService.descargarMediaPendienteWA(req.params.mensajeId);
        res.json({ success: true, mensaje });
    } catch (error) {
        const status = /mensaje|archivo|WhatsApp no está conectado/i.test(error.message) ? 400 : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/reenviar', async (req, res) => {
    try {
        const mensaje = await whatsappService.reenviarMensajeWA({
            mensajeId: req.body?.mensajeId,
            telefono: req.body?.telefono
        });
        res.status(201).json({ success: true, mensaje });
    } catch (error) {
        const status = /WhatsApp no está conectado|mensaje|archivo|teléfono|registrado en WhatsApp/i.test(error.message)
            ? 400
            : 500;
        res.status(status).json({ success: false, error: error.message });
    }
});

router.post('/enviar', async (req, res) => {
    try {
        const { telefono, texto, nombreContacto, polizaId, citadoMessageId } = req.body || {};
        if (polizaId && !mongoose.Types.ObjectId.isValid(polizaId)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }
        const mensaje = await whatsappService.enviarMensaje({
            telefono,
            texto,
            nombreContacto,
            polizaId,
            citadoMessageId
        });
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
            nombreContacto: req.body?.nombreContacto,
            citadoMessageId: req.body?.citadoMessageId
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
